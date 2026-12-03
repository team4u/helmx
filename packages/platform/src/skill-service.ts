/**
 * SkillService (`@helmx/platform`): manages `<dataDir>/skills/<id>/` bundles and read-only machine-level shared
 * skill roots (`~/.agents/skills`), enforcing traversal/symlink escape defense, host-governed custom skill
 * authoring, and managed built-in plugin skill asset synchronization. Satisfies the kernel's `SkillStorePort`
 * contract structurally (the port lives on the kernel consumer side; the kernel never instantiates this class).
 *
 * Storage contract:
 * - Reads are strict at the dataDir root (broken frontmatter throws) and skip malformed third-party entries in
 *   external shared roots, which are never written to (read-only source);
 * - Every write entry (custom save/delete, managed bootstrap, owner reconcile) passes the host writability guard at
 *   entry, re-checks it after its await (file lock) and commits through one `WriteGuard.runSync()` block of
 *   synchronous `fs` primitives: the live check and every final mutation (atomic temp+fsync+rename, prune, removal)
 *   share one JS turn with no `await` in between, so a closing or fatal host never lands bytes on disk;
 * - A custom skill save never exposes a half-updated bundle. A SKILL.md-only update is one atomic file replacement;
 *   a bundle with references (or a new skill) is built completely in a hidden staging copy on the same filesystem
 *   and published by a directory-rename swap inside the caller's synchronous turn, so an in-process reader only ever
 *   sees the previous or the complete new bundle. An external filesystem reader may observe the instant between the
 *   two renames as a missing directory (never a mixed one); a process killed in that instant leaves the previous
 *   copy beside the missing bundle, swept by the next save/delete of the same id;
 * - Path and byte validation (id, in-bundle path, frontmatter, per-file byte budget, every directory segment
 *   between the skills root and each target being a real directory) completes before the commit block; the atomic
 *   primitives would otherwise follow an intermediate symlinked directory, so the verified chain and the write
 *   must stay in the same synchronous turn;
 * - Existence probes go through `lstatOrNull` / `realpathOrNull`: only ENOENT means "missing"; every other I/O
 *   error (EACCES, EIO, ELOOP, ...) propagates, so a protection check never degrades into "nothing there".
 * - Skill id / in-bundle path / frontmatter validity rules and the size limits are the cross-package contract
 *   in `@helmx/protocol` skill-contract.ts (single source of truth, shared with the kernel's node skills and
 *   `@helmx/plugins`).
 */
import fs, {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  type Stats,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import {
  HelmxError,
  MAX_CUSTOM_SKILL_REFERENCES,
  MAX_SKILL_FILE_BYTES,
  assertSkillId,
  assertSafeSkillRelativePath,
  isJsonObject,
  parseSkillFrontmatter,
  type CustomSkillSaveInput,
  type EnsureSkillOptions,
  type SkillBundleAsset,
  type SkillSummary,
} from '@helmx/protocol'
import { FileNotFoundError, atomicWriteFileSync, withFileLock } from '@helmx/env-io'
import { WriteGuard, type PlatformWriteOptions } from './write-guard.js'

export type { CustomSkillSaveInput, EnsureSkillOptions, SkillBundleAsset, SkillSummary }

/** Real-path containment check: child === parent or child sits underneath parent (both must already be realpathed). */
function isWithin(child: string, parent: string): boolean {
  if (child === parent) return true
  return child.startsWith(parent + sep)
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Existence probes shared by every path check: only ENOENT means "missing" (undefined). Any other I/O error
 * (EACCES, EIO, ELOOP, ...) propagates, so a protection or ownership check never degrades into "nothing there".
 * Both go through the `node:fs` default export so the fail-closed behaviour is failure-injectable in tests.
 */
function lstatOrNull(path: string): Stats | undefined {
  try {
    return fs.lstatSync(path)
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return undefined
    throw err
  }
}

function realpathOrNull(path: string): string | undefined {
  try {
    return fs.realpathSync(path)
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return undefined
    throw err
  }
}

/** Return the realpath of `dir`, creating it when missing (ENOENT only; a dangling symlink fails honestly on mkdir). */
function ensureRealDir(dir: string): string {
  const real = realpathOrNull(dir)
  if (real !== undefined) return real
  mkdirSync(dir, { recursive: true })
  return fs.realpathSync(dir)
}

function isErrno(err: unknown, code: string): boolean {
  return (err as { code?: unknown } | undefined)?.code === code
}

interface CachedDirStamp {
  path: string
  mtimeNs: bigint
  ctimeNs: bigint
  ino: bigint
}

interface CachedSkillSummary {
  source: 'agents' | undefined
  dirMtimeNs: bigint
  dirCtimeNs: bigint
  dirIno: bigint
  mdMtimeNs: bigint
  mdCtimeNs: bigint
  mdSize: bigint
  mdIno: bigint
  subDirs: readonly CachedDirStamp[]
  summary: SkillSummary
}

const IGNORED_TOP_LEVEL_NOISE_RE = /^(?:license|notice)(?:\.(?:txt|md))?$/i
const IGNORED_BINARY_DERIVATIVE_RE = /\.gz$/i

/** Recursively collect relative paths of regular files in a skill bundle. Skips hidden files/dirs starting with `.`
 * (.git/.gitignore, etc.), dependency/build artifact dirs (node_modules/__pycache__/dist, which would bloat the catalog
 * on engineering-style skill bundles), top-level LICENSE/NOTICE boilerplate, pre-compressed `*.gz` binary derivatives,
 * and symlinks (closing escape vectors). Keeps readable source/text trees such as `helmx/plugins/**` intact.
 * Only collects paths passing assertSafeSkillRelativePath—sharing the exact same validity contract with load_skill
 * so every listed reference is guaranteed readable (paths with spaces/?/# are omitted for consistency). */
function collectFiles(root: string, rel = '', subDirs?: CachedDirStamp[]): string[] {
  const dir = rel === '' ? root : join(root, rel)
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return []
    throw err
  }
  const out: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__pycache__' || entry.name === 'dist') continue
      if (subDirs !== undefined) {
        const subDirPath = join(root, relPath)
        const st = lstatSync(subDirPath, { bigint: true })
        if (!st.isSymbolicLink() && st.isDirectory()) {
          subDirs.push({ path: subDirPath, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino })
        }
      }
      out.push(...collectFiles(root, relPath, subDirs))
    } else if (entry.isFile() && entry.name !== 'SKILL.md') {
      if (rel === '' && IGNORED_TOP_LEVEL_NOISE_RE.test(entry.name)) continue
      if (IGNORED_BINARY_DERIVATIVE_RE.test(entry.name)) continue
      try {
        out.push(assertSafeSkillRelativePath(relPath))
      } catch {
        // Invalid relative paths (spaces / special chars) cannot be read via load_skill; exclude from catalog.
      }
    }
  }
  return out.sort()
}

/**
 * Machine-level shared skills root (pi ecosystem skill library, `~/.agents/skills`): the skill store scans and loads
 * it read-only as an external source: every write entry (custom save/delete, managed bootstrap, owner reconcile)
 * touches `<dataDir>/skills` only.
 * This is not a filesystem permission or tool sandbox; bash/read/write/edit still follow OS permissions.
 * Independent of HELMX_DATA_DIR; a Hub-level product policy handed to `createPlatform` by the composition root
 * (`KernelRuntimeOptions.externalSkillRoots`), so the kernel and the store stay test-isolated by default.
 */
export function defaultExternalSkillRoots(): string[] {
  return [join(homedir(), '.agents', 'skills')]
}

/** Determine whether a single-entry error under an external root should be skipped: schema/validation errors (plain Error without Node
 * errno code) and ENOENT (missing SKILL.md or directory) skip the entry; real IO errors (EACCES/EIO, etc.)
 * are rethrown rather than silently ignored. */
function isSkippableExternalEntryError(err: unknown): boolean {
  if (err instanceof FileNotFoundError) return true
  const code = (err as { code?: unknown }).code
  if (code === undefined) return true
  return code === 'ENOENT'
}

export class SkillService {
  /** Managed skill IDs bootstrapped via ensureSkill (in-process; normal write endpoints return 403). */
  private readonly managedSkillIds = new Set<string>()

  /** Owner-indexed skill IDs ensured this process: the in-memory declared set used to sweep retired same-owner skill
   * dirs (rename/retire residue). Accumulates across ensureSkill calls, so a rename performed only via live plugin
   * reload keeps the retired id until the next process start reconciles it; plugins with multiple services that
   * ensure skills sequentially see delete+recreate churn at most (source content is rewritten identically). */
  private readonly managedIdsByOwner = new Map<string, Set<string>>()

  private readonly dataDir: string

  /** External sources scanned and loaded read-only (ordered after dataDir); `[]` isolates the store fully. */
  private readonly externalRoots: readonly string[]

  /** Host writability guard (kernel closing / fatal storage state): every write entry is gated fail-closed. */
  private readonly guard: WriteGuard

  /** Stat-validated summary cache keyed by realpathed skill directory. */
  private readonly summaryCache = new Map<string, CachedSkillSummary>()

  /** External roots are omitted by default so the service deterministically scans the given directories only;
   * the composition root injects the machine-level shared roots (`defaultExternalSkillRoots()`). */
  constructor(dataDir: string, externalRoots: readonly string[] = [], options: PlatformWriteOptions = {}) {
    this.dataDir = dataDir
    this.externalRoots = externalRoots
    this.guard = new WriteGuard(options)
  }

  /** All skill summaries (merged from dataDir root + external shared roots, injected into load_skill catalog).
   * dataDir root keeps strict semantics: invalid IDs are skipped, broken frontmatter throws. Missing external root
   * ENOENT is treated as empty; malformed external entries (third-party content Helmx does not own) are skipped rather than
   * breaking the entire catalog. Deduplicated by id: dataDir always wins (managed skills can never be shadowed by external ones,
   * while placing a same-named skill in dataDir creates a local override); otherwise first declared root wins. Sorted stably by id. */
  async list(): Promise<SkillSummary[]> {
    const byId = new Map<string, SkillSummary>()
    const dataRoot = join(this.dataDir, 'skills')
    let dataEntries: string[]
    try {
      dataEntries = readdirSync(dataRoot)
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') dataEntries = []
      else throw err
    }
    if (dataEntries.length > 0) {
      // readdir succeeded so the root exists; normalize via realpath (for macOS /var symlink prefixes) before containment checks.
      const dataRootReal = fs.realpathSync(dataRoot)
      for (const entry of dataEntries) {
        try {
          assertSkillId(entry)
        } catch {
          continue
        }
        const summary = this.summarizeInRoot(dataRootReal, entry)
        if (summary !== undefined) byId.set(entry, summary)
      }
    }
    for (const extRoot of this.externalRoots) {
      let extEntries: string[]
      try {
        extEntries = readdirSync(extRoot)
      } catch (err) {
        // Missing shared root is treated as empty (pi skill library not installed), not an error.
        if ((err as { code?: string }).code === 'ENOENT') continue
        throw err
      }
      if (extEntries.length === 0) continue
      const extRootReal = fs.realpathSync(extRoot)
      for (const entry of extEntries) {
        if (byId.has(entry)) continue // dataDir (or earlier external root) entry takes precedence
        try {
          assertSkillId(entry)
          const summary = this.summarizeInRoot(extRootReal, entry, 'agents')
          if (summary !== undefined) byId.set(entry, summary)
        } catch (err) {
          if (isSkippableExternalEntryError(err)) continue
          throw err
        }
      }
    }
    const skills = [...byId.values()]
    skills.sort((a, b) => a.id.localeCompare(b.id))
    return skills
  }

  /** Point lookup for a single skill summary (dataDir first, then external shared roots), matching `list()` semantics. */
  async get(skillId: string): Promise<SkillSummary | undefined> {
    try {
      assertSkillId(skillId)
    } catch {
      return undefined
    }
    const dataRootReal = realpathOrNull(join(this.dataDir, 'skills'))
    if (dataRootReal !== undefined) {
      const summary = this.summarizeInRoot(dataRootReal, skillId)
      if (summary !== undefined) return summary
    }
    for (const extRoot of this.externalRoots) {
      const extRootReal = realpathOrNull(extRoot)
      if (extRootReal === undefined) continue
      try {
        const summary = this.summarizeInRoot(extRootReal, skillId, 'agents')
        if (summary !== undefined) return summary
      } catch (err) {
        if (isSkippableExternalEntryError(err)) continue
        throw err
      }
    }
    return undefined
  }

  /** Safely read a file inside a skill bundle (defaults to SKILL.md); strictly blocks absolute paths, `..`, and symlink escapes.
   * Resolution order: dataDir -> each external shared root. If the skill dir is absent in one root, tries the next;
   * if missing across all roots, preserves FileNotFoundError (HTTP 404). Security check rejections
   * (symlink/escape/non-regular file) throw immediately from the matching root without falling back across roots.
   * Every root enforces identical three-layer defense: (1) reject symlinked skill dir itself;
   * (2) two-layer realpath containment check (skillDir realpath must stay inside its skills root);
   * (3) per-segment lstat rejecting symlinks and verifying target realpath stays inside skillDir. */
  async readFile(skillId: string, path = 'SKILL.md'): Promise<string> {
    assertSkillId(skillId)
    const rel = assertSafeSkillRelativePath(path)
    for (const skillsRoot of this.resolveReadableRoots()) {
      const content = this.readFileInRoot(skillsRoot, skillId, rel)
      if (content !== undefined) return content
    }
    throw new FileNotFoundError(join(this.dataDir, 'skills', skillId))
  }

  /** Resolve and read within a single root: returns file contents, or undefined if the skill directory does not exist in this root
   * (so lookup continues to the next root); if the skill exists here but the target file is missing, throws FileNotFoundError
   * (this root owns the skill and never falls back to another root). */
  private readFileInRoot(skillsRoot: string, skillId: string, rel: string): string | undefined {
    const root = join(skillsRoot, skillId)
    // Reject if the skill directory itself is a symlink (even if its target resolves inside skillsRoot).
    const rootStat = lstatOrNull(root)
    if (rootStat === undefined) return undefined
    if (rootStat.isSymbolicLink()) {
      throw new Error(`skill directory is a symlink; refusing to read: ${skillId}`)
    }
    // Two-layer realpath containment check: skillDir realpath must stay within skillsRoot (prevents intermediate symlink escapes).
    const rootReal = fs.realpathSync(root)
    if (!isWithin(rootReal, skillsRoot)) {
      throw new Error(`skill directory out of bounds (symlink points outside skills root): ${skillId}`)
    }
    const target = join(root, rel)
    // Per-segment lstat: reject any symlink along the path (symlinks could escape the skill directory).
    let current = root
    let finalStat: Stats | undefined
    for (const seg of rel.split('/')) {
      current = join(current, seg)
      const segmentStat = lstatOrNull(current)
      if (segmentStat === undefined) throw new FileNotFoundError(target)
      finalStat = segmentStat
      if (finalStat.isSymbolicLink()) {
        throw new Error(`refusing to read symlink (out-of-bounds protection): ${rel}`)
      }
    }
    if (finalStat === undefined || !finalStat.isFile()) {
      throw new Error(`not a regular file: ${rel}`)
    }
    // Final target realpath must remain inside skillDir (protects against TOCTOU directory-to-symlink swaps mid-read).
    const targetReal = fs.realpathSync(target)
    if (!isWithin(targetReal, rootReal)) {
      throw new Error(`target escapes skill directory (realpath outside skillDir): ${rel}`)
    }
    if (finalStat.size > MAX_SKILL_FILE_BYTES) {
      throw skillFileTooLarge(skillId, rel, finalStat.size)
    }
    try {
      const buf = readFileSync(target)
      if (buf.byteLength > MAX_SKILL_FILE_BYTES) {
        throw skillFileTooLarge(skillId, rel, buf.byteLength)
      }
      return buf.toString('utf8')
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') {
        throw new FileNotFoundError(target)
      }
      throw err
    }
  }

  /** Resolve readable roots (normalized with realpath): dataDir skills root first, followed by external shared roots;
   * ENOENT is skipped (missing dataDir skills root no longer throws globally, so readFile uniformly surfaces FileNotFoundError);
   * dangling symlinks and other realpath errors are rethrown. */
  private resolveReadableRoots(): string[] {
    const roots: string[] = []
    for (const raw of [join(this.dataDir, 'skills'), ...this.externalRoots]) {
      const real = realpathOrNull(raw)
      if (real !== undefined) roots.push(real)
    }
    return roots
  }

  /**
   * Create or update a user-authored custom skill bundle in `<dataDir>/skills/<id>/`:
   * - Validates `skillId`, `SKILL.md` frontmatter (forbidding `managedByPlugin` spoofing),
   *   all relative reference paths, and per-file byte limits up front before touching disk;
   * - Rejects overwriting any managed skill (both in-memory active `managedSkillIds` and
   *   disabled plugins' on-disk `managedByPlugin` directories) with `403 managed_skill_readonly`;
   * - Enforces lstat/realpath symlink escape protection on every directory and target file;
   * - Never exposes a half-updated bundle: the new bundle is published under a per-skill lock as one guarded
   *   synchronous commit (no `await` between the live guard check and the last rename/unlink), so in-process readers
   *   see either the previous or the complete new bundle (see `commitCustomSkillBundle` for the external-reader
   *   caveat). When `references` is omitted, existing reference files are preserved; when provided (including `{}`),
   *   undeclared non-`SKILL.md` files in the bundle are pruned cleanly.
   */
  async saveCustomSkill(skillId: string, input: CustomSkillSaveInput): Promise<SkillSummary> {
    this.guard.check()
    assertValidSkillIdOrThrow(skillId)
    if (!isJsonObject(input)) {
      throw new HelmxError('validation_error', 'skill save input must be a plain object', 400)
    }
    const { skillMd, references } = input
    if (typeof skillMd !== 'string' || skillMd.trim() === '') {
      throw new HelmxError('validation_error', 'skillMd must be a non-empty string', 400)
    }
    const skillMdBytes = Buffer.byteLength(skillMd, 'utf8')
    if (skillMdBytes > MAX_SKILL_FILE_BYTES) {
      throw skillFileTooLarge(skillId, 'SKILL.md', skillMdBytes)
    }
    let parsedFrontmatter: ReturnType<typeof parseSkillFrontmatter>
    try {
      parsedFrontmatter = parseSkillFrontmatter(skillMd)
    } catch (err) {
      throw new HelmxError(
        'validation_error',
        `invalid SKILL.md frontmatter: ${err instanceof Error ? err.message : String(err)}`,
        400,
        { skillId },
      )
    }
    if (parsedFrontmatter.managedByPlugin !== undefined) {
      throw new HelmxError(
        'managed_skill_readonly',
        `custom skill '${skillId}' cannot declare 'managedByPlugin' in SKILL.md frontmatter`,
        403,
        { skillId, managedByPlugin: parsedFrontmatter.managedByPlugin },
      )
    }

    let validatedRefs: Array<{ rel: string; content: string }> | undefined
    if (references !== undefined) {
      if (!isJsonObject(references)) {
        throw new HelmxError('validation_error', 'references must be a plain object mapping relative paths to strings', 400)
      }
      const entries = Object.entries(references)
      if (entries.length > MAX_CUSTOM_SKILL_REFERENCES) {
        throw new HelmxError(
          'validation_error',
          `references may contain at most ${MAX_CUSTOM_SKILL_REFERENCES} files (got ${entries.length})`,
          400,
          { skillId, count: entries.length, maxCount: MAX_CUSTOM_SKILL_REFERENCES },
        )
      }
      validatedRefs = []
      const seenPaths = new Set<string>()
      for (const [rawRel, content] of entries) {
        if (typeof content !== 'string') {
          throw new HelmxError(
            'validation_error',
            `reference '${rawRel}' content must be a string`,
            400,
            { skillId, path: rawRel },
          )
        }
        const rel = assertValidCustomSkillReferencePath(skillId, rawRel)
        if (seenPaths.has(rel)) {
          throw new HelmxError('validation_error', `duplicate reference path '${rel}'`, 400, { skillId, path: rel })
        }
        seenPaths.add(rel)
        const refBytes = Buffer.byteLength(content, 'utf8')
        if (refBytes > MAX_SKILL_FILE_BYTES) {
          throw skillFileTooLarge(skillId, rel, refBytes)
        }
        validatedRefs.push({ rel, content })
      }
      const sortedPaths = [...seenPaths].sort()
      for (let idx = 1; idx < sortedPaths.length; idx += 1) {
        const prev = sortedPaths[idx - 1]!
        const curr = sortedPaths[idx]!
        if (curr.startsWith(`${prev}/`)) {
          throw new HelmxError(
            'validation_error',
            `conflicting reference paths '${prev}' and '${curr}' (file path cannot also be a parent directory)`,
            400,
            { skillId, path: curr, conflict: prev },
          )
        }
      }
    }

    this.assertSkillMutable(skillId)
    // Root creation is the first mutation of the save: the live guard wraps it (same synchronous turn as the entry check).
    const rootReal = this.guard.runSync(() => this.ensureSkillsRootReal())
    const dir = join(rootReal, skillId)

    return withFileLock(dir, async () => {
      // Lock-turn checkpoint: a host that turned closed/fatal while waiting for the lock writes nothing.
      this.guard.check()
      this.assertSkillMutable(skillId)

      // Path validation after the lock and before the commit: every directory segment between the skills root and
      // each target must be a real directory (never a symlink) and every existing target a regular file. The atomic
      // primitive would follow an intermediate symlinked directory, so these checks are only meaningful because the
      // commit below is one synchronous turn: nothing can swap a verified directory for a symlink in between.
      assertRealDirsAsHelmxError(rootReal, dir, skillId)
      if (validatedRefs !== undefined) {
        for (const { rel } of validatedRefs) {
          assertRealDirsAsHelmxError(rootReal, dirname(join(dir, rel)), skillId)
        }
      }
      assertTargetWritableRegularFileOrMissing(join(dir, 'SKILL.md'), skillId, 'SKILL.md')
      if (validatedRefs !== undefined) {
        for (const { rel } of validatedRefs) {
          assertTargetWritableRegularFileOrMissing(join(dir, rel), skillId, rel)
        }
      }

      // One guarded synchronous commit that never exposes a half-updated bundle: a SKILL.md-only update of an
      // existing bundle is a single atomic file replacement; otherwise (new skill, or references declared) the
      // complete new bundle is built in a hidden staging copy and published by a directory-rename swap. Staging,
      // swap and the live guard check share this JS turn, so a host that closes or turns fatal after the check can
      // no longer interleave — a closed host before the check changes nothing, and a failure inside the block
      // leaves the previous bundle in place.
      this.guard.runSync(() => {
        if (validatedRefs === undefined && lstatOrNull(dir) !== undefined) {
          atomicWriteFileSync(join(dir, 'SKILL.md'), skillMd)
        } else {
          commitCustomSkillBundle(rootReal, dir, skillId, skillMd, validatedRefs ?? [])
        }
        // Hidden copies an earlier crash left beside the bundle never accumulate; a failed sweep is reported after
        // the commit, never swallowed.
        try {
          sweepCustomSkillResidue(rootReal, skillId)
        } catch (cleanupError) {
          throw customSkillCleanupError(undefined, [`removing hidden copies of '${skillId}' failed: ${describeError(cleanupError)}`])
        }
        this.summaryCache.delete(dir)
      })

      const summary = this.summarizeInRoot(rootReal, skillId)
      if (summary === undefined) {
        throw new HelmxError(
          'skill_save_failed',
          `failed to read saved custom skill '${skillId}' after write`,
          500,
          { skillId },
        )
      }
      return summary
    })
  }

  /**
   * Delete a user-authored custom skill directory from `<dataDir>/skills/<id>`:
   * - Strictly rejects managed skills (both in-memory active and on-disk `managedByPlugin`) with `403 managed_skill_readonly`;
   * - Refuses symlinked or escaping directories (`403 skill_path_escape`);
   * - Never touches read-only external roots (`~/.agents/skills`) or remote node workspace skills:
   *   if the skill exists only in an external root, throws `403 external_skill_readonly`;
   *   if missing everywhere in Hub roots, throws `404 not_found`;
   * - Honors the commit-recovery contract: when the live directory is missing but this id's own hidden commit copies
   *   (`.<id>.<uuid>.previous` / `.staging`, see `commitCustomSkillBundle`) are there, deleting removes exactly
   *   those and counts as deleted; a skill that owns nothing under the skills root is `404 not_found`.
   */
  async deleteCustomSkill(skillId: string): Promise<void> {
    this.guard.check()
    assertValidSkillIdOrThrow(skillId)
    this.assertSkillMutable(skillId)

    const rootReal = realpathOrNull(join(this.dataDir, 'skills'))

    if (rootReal === undefined) {
      if (this.existsInExternalRoots(skillId)) {
        throw externalSkillReadonly(skillId)
      }
      throw customSkillNotFound(skillId)
    }

    const dir = join(rootReal, skillId)
    await withFileLock(dir, async () => {
      // Lock-turn checkpoint: a host that turned closed/fatal while waiting for the lock removes nothing.
      this.guard.check()
      this.assertSkillMutable(skillId)
      const st = lstatOrNull(dir)
      if (st === undefined) {
        // A process killed between the two commit renames leaves the previous bundle (and maybe the staged copy)
        // beside a missing live directory; identifying and removing exactly that residue is the recovery this
        // delete owes. Listing propagates I/O errors, so residue is never misreported as absent.
        const residue = listOwnResidueDirs(rootReal, skillId)
        if (residue.length === 0) {
          if (this.existsInExternalRoots(skillId)) {
            throw externalSkillReadonly(skillId)
          }
          throw customSkillNotFound(skillId)
        }
        this.guard.runSync(() => {
          removeResidueDirs(residue)
          this.summaryCache.delete(dir)
        })
        return
      }
      if (st.isSymbolicLink()) {
        throw new HelmxError(
          'skill_path_escape',
          `skill directory '${skillId}' is a symlink and cannot be deleted via Helmx`,
          403,
          { skillId },
        )
      }
      if (!st.isDirectory()) {
        throw new HelmxError(
          'validation_error',
          `skill target '${skillId}' is not a directory`,
          400,
          { skillId },
        )
      }
      const dirReal = fs.realpathSync(dir)
      if (!isWithin(dirReal, rootReal!)) {
        throw new HelmxError(
          'skill_path_escape',
          `skill directory '${skillId}' escapes skills root`,
          403,
          { skillId },
        )
      }
      // Final removal through the guard after the lstat/realpath checks; hidden commit copies of the same id go too.
      this.guard.runSync(() => {
        rmSync(dir, { recursive: true, force: true })
        sweepCustomSkillResidue(rootReal!, skillId)
        this.summaryCache.delete(dir)
      })
    })
  }

  /**
   * Managed skill bootstrapper (used by kernel `core:*` skills and plugins): `skills/<id>/SKILL.md` and
   * `references/*` are managed system assets; on every startup they are overwritten file-by-file from the source
   * declarations (reverting stale files and manual disk edits back to source) and missing files are added. Files
   * whose byte contents already match are skipped (by byte comparison, not mtime, avoiding atomic rename churn in
   * AssetWatcher hot reload).
   *
   * Source-of-authority reconciliation (no phantom residue): reference files no longer declared by the asset are
   * pruned from the references tree, and skill dirs whose SKILL.md still claims this asset's managedByPlugin owner
   * but whose id the owner no longer declares this session (rename/retire residue, e.g. swarm-collab -> swarm) are
   * removed—otherwise retired content keeps serving stale manuals via load_skill forever. Active owners that now
   * declare zero skills are reconciled explicitly via `reconcileManagedOwners(activeOwners)`; disabled plugins are
   * excluded from `activeOwners` so their on-disk skill directories remain intact while hidden from the active catalog.
   *
   * Security boundary unchanged: validate skill ID, frontmatter, all reference paths and the per-file byte budget
   * (`MAX_SKILL_FILE_BYTES`, 413 `skill_file_too_large`) up front — an invalid or oversized asset writes nothing,
   * not even the skills root; verify every directory segment along skills/<id>, references, and nested reference dirs
   * is not a symlink, resolving the skills root via realpath just like readFile; existing targets must be regular
   * files (rejecting symlinks/directories); errors other than ENOENT are rethrown. Deletions walk with lstat semantics
   * only (symlinks are unlinked, never followed) and are confined to the verified skill dir / skills root by
   * construction. The whole mutation block (directory creation, atomic writes, prune, owner sweep) runs in one live
   * `runSync` turn, so nothing lands after a close; once added to managedSkillIds, normal write endpoints reject
   * with 403.
   */
  async ensureSkill(asset: SkillBundleAsset, options?: EnsureSkillOptions): Promise<void> {
    this.guard.check()
    assertSkillId(asset.id)
    // Validate frontmatter, reference paths and byte budgets up front, before creating directories or writing files.
    const owner = parseSkillFrontmatter(asset.skillMd).managedByPlugin
    const skillMdBytes = Buffer.byteLength(asset.skillMd, 'utf8')
    if (skillMdBytes > MAX_SKILL_FILE_BYTES) {
      throw skillFileTooLarge(asset.id, 'SKILL.md', skillMdBytes)
    }
    const references = Object.entries(asset.references).map(([name, content]) => {
      const rel = assertSafeSkillRelativePath(`references/${name}`)
      const size = Buffer.byteLength(content, 'utf8')
      if (size > MAX_SKILL_FILE_BYTES) {
        throw skillFileTooLarge(asset.id, rel, size)
      }
      return { rel, content }
    })
    this.guard.runSync(() => {
      const skillsRoot = join(this.dataDir, 'skills')
      // Create skills root if missing (initial bootstrap); if it is a dangling symlink, realpath throws ENOENT
      // and mkdir fails with EEXIST, which propagates honestly without silently bypassing.
      const rootReal = ensureRealDir(skillsRoot)
      const dir = join(rootReal, asset.id)
      // Verify before mkdir that skills/<id>, references, and nested subdirectories contain no symlinks (prevents
      // writing outside skills root; the atomic primitive would follow an intermediate symlinked directory). The
      // check and the writes below share this synchronous turn, so the verified chain cannot be swapped meanwhile.
      assertRealDirs(rootReal, join(dir, 'references'))
      for (const { rel } of references) {
        assertRealDirs(rootReal, dirname(join(dir, rel)))
      }
      mkdirSync(join(dir, 'references'), { recursive: true })
      for (const { rel } of references) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true })
      }
      writeManagedFile(join(dir, 'SKILL.md'), asset.skillMd)
      for (const { rel, content } of references) {
        writeManagedFile(join(dir, rel), content)
      }
      // Reconcile to the declared asset (see method JSDoc): prune retired references, sweep retired same-owner dirs.
      pruneUndeclaredReferenceFiles(join(dir, 'references'), new Set(references.map((r) => r.rel)))
      this.summaryCache.delete(dir)
      if (owner !== undefined) {
        const declared = this.managedIdsByOwner.get(owner) ?? new Set<string>()
        declared.add(asset.id)
        this.managedIdsByOwner.set(owner, declared)
        if (!options?.deferOwnerReconcile) {
          removeRetiredManagedSkillDirsForOwners(rootReal, new Set([owner]), this.managedIdsByOwner, (removedDir) => {
            this.summaryCache.delete(removedDir)
          })
        }
      }
      this.managedSkillIds.add(asset.id)
    })
  }

  /**
   * Reconcile on-disk managed skill directories for the given active owners: any skill directory whose
   * `SKILL.md` frontmatter claims `managedByPlugin` matching one of `activeOwners` that was not declared via
   * `ensureSkill` in this process (including active owners that declared zero skills).
   *
   * Owners NOT included in `activeOwners` (e.g. disabled or failed-to-start plugins), user-authored skills without
   * `managedByPlugin`, symlinked directories/SKILL.md files, and unparseable frontmatter are left untouched.
   */
  async reconcileManagedOwners(activeOwners: Iterable<string>): Promise<void> {
    this.guard.check()
    const owners = new Set<string>()
    for (const owner of activeOwners) {
      if (typeof owner === 'string' && owner.trim() !== '') {
        owners.add(owner)
      }
    }
    if (owners.size === 0) return
    this.guard.runSync(() => {
      const rootReal = realpathOrNull(join(this.dataDir, 'skills'))
      if (rootReal === undefined) return
      removeRetiredManagedSkillDirsForOwners(rootReal, owners, this.managedIdsByOwner, (removedDir) => {
        this.summaryCache.delete(removedDir)
      })
    })
  }

  /** Read-only guard for managed skills (403 managed_skill_readonly): source version at startup is the sole
   * authority. Checks both the in-memory `managedSkillIds` set (active bootstrapped skills) and the on-disk
   * `<dataDir>/skills/<id>/SKILL.md` frontmatter (protecting disabled plugins' managed skills across restarts). */
  private assertSkillMutable(skillId: string): void {
    if (this.managedSkillIds.has(skillId)) {
      throw new HelmxError(
        'managed_skill_readonly',
        `skill '${skillId}' is a managed system skill asset and cannot be written or deleted via normal APIs (synced from source at startup)`,
        403,
        { skillId },
      )
    }
    const onDiskOwner = this.readDataDirManagedOwner(skillId)
    if (onDiskOwner !== undefined) {
      throw new HelmxError(
        'managed_skill_readonly',
        `skill '${skillId}' is managed by '${onDiskOwner}' and cannot be written or deleted via normal APIs`,
        403,
        { skillId, managedByPlugin: onDiskOwner },
      )
    }
  }

  /** Inspect `<dataDir>/skills/<id>/SKILL.md` with lstat-only safety to detect persisted `managedByPlugin` ownership.
   * Only a genuinely absent path (ENOENT), a symlink/non-regular entry or unparseable frontmatter yields "no
   * owner"; any other I/O error propagates so the read-only protection never degrades into a permitted write. */
  private readDataDirManagedOwner(skillId: string): string | undefined {
    const rootReal = realpathOrNull(join(this.dataDir, 'skills'))
    if (rootReal === undefined) return undefined
    const dirStat = lstatOrNull(join(rootReal, skillId))
    if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined
    const skillMdPath = join(rootReal, skillId, 'SKILL.md')
    const mdStat = lstatOrNull(skillMdPath)
    if (mdStat === undefined || mdStat.isSymbolicLink() || !mdStat.isFile()) return undefined
    let text: string
    try {
      text = fs.readFileSync(skillMdPath, 'utf8')
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return undefined
      throw err
    }
    try {
      return parseSkillFrontmatter(text).managedByPlugin
    } catch {
      return undefined // unparseable frontmatter attributes the skill to no owner
    }
  }

  /** Check whether `skillId` exists in any read-only external shared skill root (`~/.agents/skills`). */
  private existsInExternalRoots(skillId: string): boolean {
    for (const extRoot of this.externalRoots) {
      const extRootReal = realpathOrNull(extRoot)
      if (extRootReal === undefined) continue
      try {
        const summary = this.summarizeInRoot(extRootReal, skillId, 'agents')
        if (summary !== undefined) return true
      } catch (err) {
        if (isSkippableExternalEntryError(err)) continue
        throw err
      }
    }
    return false
  }

  /** Ensure `<dataDir>/skills` exists and return its realpath. */
  private ensureSkillsRootReal(): string {
    return ensureRealDir(join(this.dataDir, 'skills'))
  }

  private isSummaryCacheValid(dir: string, cached: CachedSkillSummary): boolean {
    try {
      const dirStat = lstatSync(dir, { bigint: true })
      if (
        dirStat.isSymbolicLink() ||
        !dirStat.isDirectory() ||
        dirStat.mtimeNs !== cached.dirMtimeNs ||
        dirStat.ctimeNs !== cached.dirCtimeNs ||
        dirStat.ino !== cached.dirIno
      ) {
        return false
      }
      const mdStat = lstatSync(join(dir, 'SKILL.md'), { bigint: true })
      if (
        mdStat.isSymbolicLink() ||
        !mdStat.isFile() ||
        mdStat.mtimeNs !== cached.mdMtimeNs ||
        mdStat.ctimeNs !== cached.mdCtimeNs ||
        mdStat.size !== cached.mdSize ||
        mdStat.ino !== cached.mdIno
      ) {
        return false
      }
      for (const sd of cached.subDirs) {
        const subStat = lstatSync(sd.path, { bigint: true })
        if (
          subStat.isSymbolicLink() ||
          !subStat.isDirectory() ||
          subStat.mtimeNs !== sd.mtimeNs ||
          subStat.ctimeNs !== sd.ctimeNs ||
          subStat.ino !== sd.ino
        ) {
          return false
        }
      }
      return true
    } catch {
      return false
    }
  }

  private recordSummaryCache(
    dir: string,
    source: 'agents' | undefined,
    subDirs: readonly CachedDirStamp[],
    summary: SkillSummary,
  ): void {
    try {
      const dirStat = lstatSync(dir, { bigint: true })
      const mdStat = lstatSync(join(dir, 'SKILL.md'), { bigint: true })
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return
      if (mdStat.isSymbolicLink() || !mdStat.isFile()) return
      this.summaryCache.set(dir, {
        source,
        dirMtimeNs: dirStat.mtimeNs,
        dirCtimeNs: dirStat.ctimeNs,
        dirIno: dirStat.ino,
        mdMtimeNs: mdStat.mtimeNs,
        mdCtimeNs: mdStat.ctimeNs,
        mdSize: mdStat.size,
        mdIno: mdStat.ino,
        subDirs,
        summary,
      })
    } catch {
      // Best-effort cache population; leave uncached on transient stat errors.
    }
  }

  /** Summarize within a single root: returns undefined if the skill directory is missing (entry skipped in catalog)
   * or SKILL.md is missing (FileNotFoundError); malformed frontmatter is rethrown (callers decide strict throw for dataDir
   * vs skip policy for external roots). External roots forcibly strip managedByPlugin—shared roots may only host normal
   * shared skills and never let third-party files masquerade as host-managed plugin skills. */
  private summarizeInRoot(skillsRoot: string, id: string, source?: 'agents'): SkillSummary | undefined {
    const dir = join(skillsRoot, id)
    const cached = this.summaryCache.get(dir)
    if (cached !== undefined && cached.source === source && this.isSummaryCacheValid(dir, cached)) {
      return { ...cached.summary, references: [...cached.summary.references] }
    }
    this.summaryCache.delete(dir)

    let skillMd: string | undefined
    try {
      skillMd = this.readFileInRoot(skillsRoot, id, 'SKILL.md')
    } catch (err) {
      if (err instanceof FileNotFoundError) return undefined
      throw err
    }
    if (skillMd === undefined) return undefined
    const { name, description, managedByPlugin } = parseSkillFrontmatter(skillMd)
    const subDirs: CachedDirStamp[] = []
    const references = collectFiles(dir, '', subDirs)
    const summary: SkillSummary = {
      id,
      name: name || id,
      ...(description !== '' ? { description } : {}),
      ...(source === undefined && managedByPlugin !== undefined ? { managedByPlugin } : {}),
      references,
      ...(source !== undefined ? { source } : {}),
    }
    this.recordSummaryCache(dir, source, subDirs, summary)
    return { ...summary, references: [...references] }
  }
}

function externalSkillReadonly(skillId: string): HelmxError {
  return new HelmxError(
    'external_skill_readonly',
    `skill '${skillId}' exists only in a read-only external shared skill root (~/.agents/skills) and cannot be deleted via Helmx`,
    403,
    { skillId, source: 'agents' },
  )
}

function customSkillNotFound(skillId: string): HelmxError {
  return new HelmxError(
    'not_found',
    `custom skill not found in Hub data directory: ${skillId}`,
    404,
    { skillId },
  )
}

/** Shared 413 for any skill file (read or declared write) above the protocol `MAX_SKILL_FILE_BYTES` budget. */
function skillFileTooLarge(skillId: string, rel: string, size: number): HelmxError {
  return new HelmxError(
    'skill_file_too_large',
    `skill file '${skillId}/${rel}' is ${size} bytes, exceeding the ${MAX_SKILL_FILE_BYTES}-byte limit`,
    413,
    { skillId, path: rel, size, maxBytes: MAX_SKILL_FILE_BYTES },
  )
}

/** Validate a skill ID at the custom-skill API boundary, surfacing `400 validation_error`. */
function assertValidSkillIdOrThrow(skillId: string): void {
  try {
    assertSkillId(skillId)
  } catch (err) {
    throw new HelmxError(
      'validation_error',
      err instanceof Error ? err.message : `illegal skill id: ${String(skillId)}`,
      400,
      { skillId },
    )
  }
}

/** Validate a custom-skill relative reference path (rejects traversal, SKILL.md, hidden segments, and build dirs). */
function assertValidCustomSkillReferencePath(skillId: string, rawRel: string): string {
  let rel: string
  try {
    rel = assertSafeSkillRelativePath(rawRel)
  } catch (err) {
    throw new HelmxError(
      'validation_error',
      err instanceof Error ? err.message : `illegal reference path: ${String(rawRel)}`,
      400,
      { skillId, path: rawRel },
    )
  }
  if (rel === 'SKILL.md') {
    throw new HelmxError(
      'validation_error',
      'references cannot target SKILL.md; pass skillMd instead',
      400,
      { skillId, path: rel },
    )
  }
  for (const seg of rel.split('/')) {
    if (seg.startsWith('.')) {
      throw new HelmxError(
        'validation_error',
        `hidden path segment '${seg}' is not allowed in skill references: ${rel}`,
        400,
        { skillId, path: rel },
      )
    }
    if (seg === 'node_modules' || seg === '__pycache__' || seg === 'dist') {
      throw new HelmxError(
        'validation_error',
        `reserved directory '${seg}' is not allowed in skill references: ${rel}`,
        400,
        { skillId, path: rel },
      )
    }
  }
  return rel
}

/** Map `assertRealDirs` symlink/non-directory failures to structured HelmxError status codes (403/400). */
function assertRealDirsAsHelmxError(ancestor: string, dir: string, skillId: string): void {
  try {
    assertRealDirs(ancestor, dir)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('symlink')) {
      throw new HelmxError('skill_path_escape', message, 403, { skillId })
    }
    throw new HelmxError('validation_error', message, 400, { skillId })
  }
}

/** Verify an existing target path is a regular non-symlink file (or absent) before atomic write. */
function assertTargetWritableRegularFileOrMissing(targetPath: string, skillId: string, rel: string): void {
  const existing = lstatOrNull(targetPath)
  if (existing === undefined) return
  if (existing.isSymbolicLink()) {
    throw new HelmxError(
      'skill_path_escape',
      `refusing to overwrite symlink in skill '${skillId}': ${rel}`,
      403,
      { skillId, path: rel },
    )
  }
  if (!existing.isFile()) {
    throw new HelmxError(
      'validation_error',
      `target '${rel}' in skill '${skillId}' already exists and is not a regular file`,
      400,
      { skillId, path: rel },
    )
  }
}

/**
 * Prune non-`SKILL.md` files under a custom skill's (staged) directory that are absent from `declared`.
 * Dirents carry lstat semantics; non-directory entries (regular files and symlinks alike) are unlinked by name,
 * never followed (`unlinkPrunedEntry`); empty subdirectories are removed bottom-up.
 */
function pruneUndeclaredCustomSkillFiles(skillDir: string, declared: ReadonlySet<string>): void {
  const walk = (current: string, prefix: string): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return
      throw err
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (rel === 'SKILL.md') continue
      const target = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '__pycache__' || entry.name === 'dist') continue
        walk(target, rel)
        try {
          rmdirSync(target)
        } catch (err) {
          const code = (err as { code?: string }).code
          if (code !== 'ENOTEMPTY' && code !== 'ENOENT') throw err
        }
        continue
      }
      if (!declared.has(rel)) unlinkPrunedEntry(target)
    }
  }
  walk(skillDir, '')
}

/** Remove one pruned non-directory entry by its own name (lstat semantics): regular files and symlinks alike —
 * `rmSync` would follow a link to a directory (EISDIR) or silently keep a dangling one. ENOENT means a concurrent
 * removal already pruned it; every other error propagates. */
function unlinkPrunedEntry(target: string): void {
  try {
    fs.unlinkSync(target)
  } catch (err) {
    if (!isErrno(err, 'ENOENT')) throw err
  }
}

/** Staging (hidden) and previous (hidden) copies of one custom skill bundle commit, both beside the live bundle. */
interface StagedCustomSkillBundle {
  readonly staging: string
  readonly previous: string
}

/**
 * Publish a complete new custom skill bundle without ever exposing a half-updated one. Runs inside the caller's
 * guarded synchronous turn: in-process readers only ever see the previous or the complete new bundle, while an
 * external filesystem reader may briefly see the directory missing between the two renames (see the crash note).
 *
 * 1. Staging (hidden, nothing visible changes): the current bundle is cloned verbatim (or an empty directory is
 *    created for a new skill) and the declared files are written and pruned inside the copy. Any failure here
 *    removes the copy and rethrows.
 * 2. Swap (visible): for a new skill one rename publishes the complete bundle. Otherwise the live bundle is renamed
 *    aside and the copy is renamed into place; if that second rename fails the previous bundle is renamed back. A
 *    rollback that itself fails keeps both copies for recovery and reports every path. From then on the new bundle
 *    is complete and visible; removing the previous copy is cleanup whose failure is reported, never swallowed.
 *
 * Every `fs` call here goes through the `node:fs` default export so each step stays failure-injectable in tests.
 * A process kill between the two renames leaves the live bundle missing with the previous copy beside it; the next
 * save of the same id sweeps that residue after its commit and the next delete removes it as the deletion itself
 * (`listOwnResidueDirs`), both under the same per-skill lock.
 */
function commitCustomSkillBundle(
  rootReal: string,
  dir: string,
  skillId: string,
  skillMd: string,
  references: ReadonlyArray<{ rel: string; content: string }>,
): void {
  const staged = stageCustomSkillBundle(rootReal, dir, skillId, skillMd, references)
  swapStagedCustomSkillBundle(dir, staged)
}

function stageCustomSkillBundle(
  rootReal: string,
  dir: string,
  skillId: string,
  skillMd: string,
  references: ReadonlyArray<{ rel: string; content: string }>,
): StagedCustomSkillBundle {
  const token = randomUUID()
  const staging = join(rootReal, `.${skillId}.${token}.staging`)
  const previous = join(rootReal, `.${skillId}.${token}.previous`)
  try {
    const live = lstatOrNull(dir)
    if (live === undefined) fs.mkdirSync(staging)
    else cloneSkillTree(dir, staging, live)
    atomicWriteFileSync(join(staging, 'SKILL.md'), skillMd)
    for (const { rel, content } of references) {
      mkdirSync(dirname(join(staging, rel)), { recursive: true })
      atomicWriteFileSync(join(staging, rel), content)
    }
    pruneUndeclaredCustomSkillFiles(staging, new Set(references.map((entry) => entry.rel)))
    return { staging, previous }
  } catch (err) {
    throw discardHiddenCopy(staging, err)
  }
}

function swapStagedCustomSkillBundle(dir: string, staged: StagedCustomSkillBundle): void {
  const { staging, previous } = staged
  if (lstatOrNull(dir) === undefined) {
    // New skill: a single rename makes the complete bundle visible.
    try {
      fs.renameSync(staging, dir)
    } catch (err) {
      throw discardHiddenCopy(staging, err)
    }
    return
  }
  try {
    fs.renameSync(dir, previous)
  } catch (err) {
    throw discardHiddenCopy(staging, err)
  }
  try {
    fs.renameSync(staging, dir)
  } catch (swapError) {
    try {
      fs.renameSync(previous, dir)
    } catch (rollbackError) {
      // The live bundle is missing: keep both copies for recovery and report every path; nothing is removed here.
      throw new HelmxError(
        'skill_save_rollback_failed',
        `custom skill bundle swap failed (${describeError(swapError)}) and restoring the previous bundle failed ` +
          `(${describeError(rollbackError)}): '${dir}' is missing; the previous bundle is kept in '${previous}' and the new one in '${staging}'`,
        500,
        {
          cause: describeError(swapError),
          rollbackError: describeError(rollbackError),
          previous,
          staging,
        },
      )
    }
    throw discardHiddenCopy(staging, swapError)
  }
  // The new bundle is complete and visible from here on; the replaced one is hidden residue until removed.
  try {
    fs.rmSync(previous, { recursive: true, force: true })
  } catch (cleanupError) {
    throw customSkillCleanupError(undefined, [`removing the replaced bundle '${previous}' failed: ${describeError(cleanupError)}`])
  }
}

/** Clone a skill bundle verbatim for staging: directories and regular files keep their modes, symlinks are copied
 * as links and never followed (an in-bundle link cannot pull outside content into the copy); any other file type is
 * refused explicitly instead of guessed at. */
function cloneSkillTree(src: string, dst: string, st: Stats): void {
  if (st.isSymbolicLink()) {
    symlinkSync(readlinkSync(src), dst)
    return
  }
  if (st.isFile()) {
    fs.copyFileSync(src, dst)
    return
  }
  if (!st.isDirectory()) {
    throw new Error(`unsupported file type in skill bundle; refusing to copy: ${src}`)
  }
  fs.mkdirSync(dst)
  for (const entry of readdirSync(src)) cloneSkillTree(join(src, entry), join(dst, entry), lstatSync(join(src, entry)))
  fs.chmodSync(dst, st.mode & 0o7777)
}

/** UUID v4 token shape used by hidden commit copies: version nibble `4`, RFC 4122 variant nibble `8`/`9`/`a`/`b`
 * (accepting uppercase `A`/`B` at that nibble). Other UUID versions and variant ranges are not ours. */
const UUID_V4_RE = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89abAB][0-9a-f]{3}-[0-9a-f]{12}'

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Real directories directly under the skills root that are `skillId`'s own hidden commit copies, identified by the
 * exact `.<id>.<uuid v4>.staging` / `.<id>.<uuid v4>.previous` name `stageCustomSkillBundle` gives them (same directory,
 * lstat only, never following a link): a symlink or any other entry carrying such a name is not ours and is left
 * alone, as are other ids' copies and directories whose token is merely UUID-shaped but not a canonical v4 as
 * `randomUUID` emits it. An entry that vanished since the listing is skipped; every other I/O error
 * (EACCES, EIO, ELOOP, ...) propagates so residue is never misreported as absent.
 */
function listOwnResidueDirs(rootReal: string, skillId: string): string[] {
  const isOwnName = new RegExp(`^\\.${escapeRegExp(skillId)}\\.${UUID_V4_RE}\\.(?:staging|previous)$`)
  const out: string[] = []
  for (const entry of readdirSync(rootReal)) {
    if (!isOwnName.test(entry)) continue
    const path = join(rootReal, entry)
    const st = lstatOrNull(path)
    if (st !== undefined && st.isDirectory()) out.push(path)
  }
  return out
}

function removeResidueDirs(paths: readonly string[]): void {
  // Recursive removal unlinks nested symlinks without following them (an in-bundle link to outside content stays untouched).
  for (const path of paths) fs.rmSync(path, { recursive: true, force: true })
}

/** Remove the hidden commit copies an interrupted save of `skillId` left behind (see `listOwnResidueDirs`). They
 * never enter the catalog (invalid skill ids) but would otherwise accumulate; called after each commit and by the
 * residue-only delete of the same id, under the same per-skill lock. */
function sweepCustomSkillResidue(rootReal: string, skillId: string): void {
  removeResidueDirs(listOwnResidueDirs(rootReal, skillId))
}

/** Remove a hidden copy after a failed commit; a failed removal is reported together with the primary error. */
function discardHiddenCopy(path: string, primary: unknown): unknown {
  try {
    fs.rmSync(path, { recursive: true, force: true })
  } catch (cleanupError) {
    return customSkillCleanupError(primary, [`removing the hidden copy '${path}' failed: ${describeError(cleanupError)}`])
  }
  return primary
}

/** 500 for a custom skill commit whose hidden copies could not be removed: reported on its own after a successful
 * commit, or together with the primary failure — never a silent leftover. */
function customSkillCleanupError(primary: unknown, cleanupFailures: readonly string[]): HelmxError {
  const cause = primary === undefined ? undefined : describeError(primary)
  return new HelmxError(
    'skill_save_cleanup_failed',
    cause === undefined
      ? `custom skill bundle committed but cleanup failed: ${cleanupFailures.join('; ')}`
      : `custom skill bundle save failed (${cause}) and cleanup also failed: ${cleanupFailures.join('; ')}`,
    500,
    { ...(cause === undefined ? {} : { cause }), cleanupFailures: [...cleanupFailures] },
  )
}

/**
 * Verify layer-by-layer that every existing segment from ancestor down to dir is a real directory (not a symlink);
 * a missing segment means nothing can exist under it yet, so stop and treat it as pending creation.
 * Prevents bootstrapping into targets outside the skills root when skills/<id> or references (including nested subdirs) is a symlink.
 */
function assertRealDirs(ancestor: string, dir: string): void {
  let current = ancestor
  for (const seg of relative(ancestor, dir).split(sep)) {
    if (seg === '') continue
    current = join(current, seg)
    const st = lstatOrNull(current)
    if (st === undefined) return
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to write through symlink directory: ${current}`)
    }
    if (!st.isDirectory()) {
      throw new Error(`path segment is not a directory; refusing bootstrap: ${current}`)
    }
  }
}

/** Managed overwrite write: writes atomically if missing; if present, must be a regular file (symlinks/directories
 * are rejected). Skips writing when contents match the declaration (avoids atomic rename jitter in AssetWatcher),
 * otherwise atomically overwrites with the source version; rethrows any other IO errors. */
function writeManagedFile(path: string, content: string): void {
  const existing = lstatOrNull(path)
  if (existing === undefined) {
    atomicWriteFileSync(path, content)
    return
  }
  if (!existing.isFile()) {
    throw new Error(`target already exists and is not a regular file; refusing write: ${path}`)
  }
  let current: string | undefined
  try {
    current = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw err
  }
  if (current === content) return
  atomicWriteFileSync(path, content)
}

/** Prune reference files under a managed skill's (already symlink-verified) references tree that the asset no longer
 * declares: retired references would otherwise linger forever and keep serving stale content through load_skill.
 * Dirents carry lstat semantics, so non-directory entries (files and symlinks alike) are unlinked by name and never
 * followed (`unlinkPrunedEntry`); nested directories left empty are pruned bottom-up, while the references root
 * itself is kept (ensureSkill owns its creation). Deletion stays inside the verified tree by construction (readdir
 * names cannot be absolute or `..`). */
function pruneUndeclaredReferenceFiles(referencesDir: string, declared: ReadonlySet<string>): void {
  const walk = (current: string, prefix: string): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return
      throw err
    }
    for (const entry of entries) {
      const rel = `${prefix}/${entry.name}`
      const target = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(target, rel)
        try {
          rmdirSync(target)
        } catch (err) {
          const code = (err as { code?: string }).code
          if (code !== 'ENOTEMPTY' && code !== 'ENOENT') throw err
        }
        continue
      }
      if (!declared.has(rel)) unlinkPrunedEntry(target)
    }
  }
  // Paths are skill-dir-relative ('references/<name>'), matching the asset's declared reference keys.
  walk(referencesDir, 'references')
}

/** Remove skill dirs whose `SKILL.md` frontmatter claims `managedByPlugin` for any owner in `owners`, when the dir's
 * skill id is not in that owner's declared set for this session (rename/retire residue, including active owners that
 * now declare zero skills). Symlinked dirs, symlinked `SKILL.md` files, and dirs without attributable frontmatter
 * (missing SKILL.md, owners outside `owners`, unparseable frontmatter) are skipped—only unambiguous residue of active
 * reconciled owners is deleted. `fs.rmSync` with recursive+force unlinks nested symlinks without following, keeping
 * deletion lstat-safe. */
function removeRetiredManagedSkillDirsForOwners(
  skillsRoot: string,
  owners: ReadonlySet<string>,
  declaredByOwner: ReadonlyMap<string, ReadonlySet<string>>,
  onRemoved?: (dir: string) => void,
): void {
  if (owners.size === 0) return
  let entries
  try {
    entries = readdirSync(skillsRoot, { withFileTypes: true })
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return
    throw err
  }
  for (const entry of entries) {
    // Dirent.isDirectory() is lstat-based: symlinked dirs (and files) fall through here and are never touched.
    if (!entry.isDirectory()) continue
    const skillMdPath = join(skillsRoot, entry.name, 'SKILL.md')
    const skillMdStat = lstatOrNull(skillMdPath)
    // Refuse to follow symlinked SKILL.md files during retirement scanning.
    if (skillMdStat === undefined || !skillMdStat.isFile()) continue
    let skillMd: string | undefined
    try {
      skillMd = readFileSync(skillMdPath, 'utf8')
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err
    }
    if (skillMd === undefined) continue
    let claimed: string | undefined
    try {
      claimed = parseSkillFrontmatter(skillMd).managedByPlugin
    } catch {
      continue // unattributable frontmatter is not ours to delete
    }
    if (claimed === undefined || !owners.has(claimed)) continue
    const declared = declaredByOwner.get(claimed)
    if (declared !== undefined && declared.has(entry.name)) continue
    const removedDir = join(skillsRoot, entry.name)
    rmSync(removedDir, { recursive: true, force: true })
    onRemoved?.(removedDir)
  }
}
