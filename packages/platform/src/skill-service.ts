/**
 * SkillService (`@helmx/platform`): manages `<dataDir>/skills/<id>/` bundles and read-only machine-level shared
 * skill roots (`~/.agents/skills`), enforcing traversal/symlink escape defense, host-governed custom skill
 * authoring, and managed built-in plugin skill asset synchronization. Satisfies the kernel's `SkillStorePort`
 * contract structurally (the port lives on the kernel consumer side; the kernel never instantiates this class).
 *
 * Storage contract:
 * - Reads are strict at the dataDir root (broken frontmatter throws) and skip malformed third-party entries in
 *   external shared roots, which are never written to (read-only source);
 * - Every write entry (custom save/delete, managed bootstrap, owner reconcile, programmatic file write) passes
 *   the host writability guard at entry and funnels its final atomic write / removal through `WriteGuard`
 *   (`run()` / `runSync()`), so a closing or fatal host never lands bytes on disk;
 * - Skill id / in-bundle path / frontmatter validity rules and the size limits are the cross-package contract
 *   in `@helmx/protocol` skill-contract.ts (single source of truth, shared with the kernel's node skills and
 *   `@helmx/plugins`).
 */
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  type Stats,
} from 'node:fs'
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
import { FileNotFoundError, atomicWriteFile, atomicWriteFileSync, withFileLock } from '@helmx/env-io'
import { WriteGuard, type PlatformWriteOptions } from './write-guard.js'

export type { CustomSkillSaveInput, EnsureSkillOptions, SkillBundleAsset, SkillSummary }

/** Real-path containment check: child === parent or child sits underneath parent (both must already be realpathed). */
function isWithin(child: string, parent: string): boolean {
  if (child === parent) return true
  return child.startsWith(parent + sep)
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
 * it read-only as an external source and never writes to it via writeFile/ensureSkill.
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
      const dataRootReal = realpathSync(dataRoot)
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
      const extRootReal = realpathSync(extRoot)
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
    const dataRoot = join(this.dataDir, 'skills')
    let dataRootReal: string | undefined
    try {
      dataRootReal = realpathSync(dataRoot)
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err
    }
    if (dataRootReal !== undefined) {
      const summary = this.summarizeInRoot(dataRootReal, skillId)
      if (summary !== undefined) return summary
    }
    for (const extRoot of this.externalRoots) {
      let extRootReal: string | undefined
      try {
        extRootReal = realpathSync(extRoot)
      } catch (err) {
        if ((err as { code?: string }).code === 'ENOENT') continue
        throw err
      }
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
    let rootStat: Stats | undefined
    try {
      rootStat = lstatSync(root)
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err
    }
    if (rootStat === undefined) return undefined
    if (rootStat.isSymbolicLink()) {
      throw new Error(`skill directory is a symlink; refusing to read: ${skillId}`)
    }
    // Two-layer realpath containment check: skillDir realpath must stay within skillsRoot (prevents intermediate symlink escapes).
    const rootReal = realpathSync(root)
    if (!isWithin(rootReal, skillsRoot)) {
      throw new Error(`skill directory out of bounds (symlink points outside skills root): ${skillId}`)
    }
    const target = join(root, rel)
    // Per-segment lstat: reject any symlink along the path (symlinks could escape the skill directory).
    let current = root
    let finalStat: Stats | undefined
    for (const seg of rel.split('/')) {
      current = join(current, seg)
      try {
        finalStat = lstatSync(current)
      } catch (err) {
        if ((err as { code?: string }).code === 'ENOENT') {
          throw new FileNotFoundError(target)
        }
        throw err
      }
      if (finalStat.isSymbolicLink()) {
        throw new Error(`refusing to read symlink (out-of-bounds protection): ${rel}`)
      }
    }
    if (finalStat === undefined || !finalStat.isFile()) {
      throw new Error(`not a regular file: ${rel}`)
    }
    // Final target realpath must remain inside skillDir (protects against TOCTOU directory-to-symlink swaps mid-read).
    const targetReal = realpathSync(target)
    if (!isWithin(targetReal, rootReal)) {
      throw new Error(`target escapes skill directory (realpath outside skillDir): ${rel}`)
    }
    if (finalStat.size > MAX_SKILL_FILE_BYTES) {
      throw new HelmxError(
        'skill_file_too_large',
        `skill file '${skillId}/${rel}' is ${finalStat.size} bytes, exceeding the ${MAX_SKILL_FILE_BYTES}-byte limit`,
        413,
        { skillId, path: rel, size: finalStat.size, maxBytes: MAX_SKILL_FILE_BYTES },
      )
    }
    try {
      const buf = readFileSync(target)
      if (buf.byteLength > MAX_SKILL_FILE_BYTES) {
        throw new HelmxError(
          'skill_file_too_large',
          `skill file '${skillId}/${rel}' is ${buf.byteLength} bytes, exceeding the ${MAX_SKILL_FILE_BYTES}-byte limit`,
          413,
          { skillId, path: rel, size: buf.byteLength, maxBytes: MAX_SKILL_FILE_BYTES },
        )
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
      try {
        roots.push(realpathSync(raw))
      } catch (err) {
        if ((err as { code?: string }).code === 'ENOENT') continue
        throw err
      }
    }
    return roots
  }

  /** Create or overwrite a skill file (programmatic write entry, enforcing the same security checks).
   * Managed skills (built-in system assets registered by ensureSkill) are uniformly rejected at the service boundary.
   * Only writes to dataDir: calling writeFile for a skill name from an external shared root writes a dataDir copy
   * that shadows the external entry as a local override. This is not a filesystem write permission boundary;
   * generic tools such as bash/write/edit can still write arbitrary paths per OS permissions. */
  async writeFile(skillId: string, path: string, content: string): Promise<void> {
    this.guard.check()
    assertSkillId(skillId)
    this.assertSkillMutable(skillId)
    const rel = assertSafeSkillRelativePath(path)
    const skillsRoot = this.requireSkillsRoot()
    const root = join(skillsRoot, skillId)
    let rootReal: string | undefined
    try {
      rootReal = realpathSync(root)
    } catch {
      rootReal = undefined
    }
    if (rootReal !== undefined && !isWithin(rootReal, skillsRoot)) {
      throw new Error(`skill directory out of bounds (symlink points outside skills root): ${skillId}`)
    }
    const target = join(root, rel)
    let existing: Stats | undefined
    try {
      existing = lstatSync(target)
    } catch {
      existing = undefined
    }
    if (existing !== undefined && existing.isSymbolicLink()) {
      throw new Error(`refusing to overwrite symlink: ${rel}`)
    }
    // Final write through the guard after the symlink checks.
    await this.guard.run(() => atomicWriteFile(target, content))
    this.summaryCache.delete(join(skillsRoot, skillId))
  }

  /**
   * Create or update a user-authored custom skill bundle in `<dataDir>/skills/<id>/`:
   * - Validates `skillId`, `SKILL.md` frontmatter (forbidding `managedByPlugin` spoofing),
   *   all relative reference paths, and per-file byte limits up front before touching disk;
   * - Rejects overwriting any managed skill (both in-memory active `managedSkillIds` and
   *   disabled plugins' on-disk `managedByPlugin` directories) with `403 managed_skill_readonly`;
   * - Enforces lstat/realpath symlink escape protection on every directory and target file;
   * - Writes `SKILL.md` and declared reference files atomically under a per-skill lock as one guarded
   *   transaction; when `references` is omitted, existing reference files are preserved; when provided
   *   (including `{}`), undeclared non-`SKILL.md` files in the bundle are pruned cleanly.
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
      throw new HelmxError(
        'skill_file_too_large',
        `SKILL.md for '${skillId}' is ${skillMdBytes} bytes, exceeding the ${MAX_SKILL_FILE_BYTES}-byte limit`,
        413,
        { skillId, path: 'SKILL.md', size: skillMdBytes, maxBytes: MAX_SKILL_FILE_BYTES },
      )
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
          throw new HelmxError(
            'skill_file_too_large',
            `skill reference '${skillId}/${rel}' is ${refBytes} bytes, exceeding the ${MAX_SKILL_FILE_BYTES}-byte limit`,
            413,
            { skillId, path: rel, size: refBytes, maxBytes: MAX_SKILL_FILE_BYTES },
          )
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
      // Re-check inside per-skill lock to close concurrent bootstrap/rename races, then commit the whole bundle
      // (directory creation, atomic file writes, pruning) as one guarded transaction.
      this.guard.check()
      this.assertSkillMutable(skillId)

      assertRealDirsAsHelmxError(rootReal, dir, skillId)
      if (validatedRefs !== undefined) {
        for (const { rel } of validatedRefs) {
          assertRealDirsAsHelmxError(rootReal, dirname(join(dir, rel)), skillId)
        }
      }

      // Check existing targets before mutating anything on disk (no partial writes on symlink/dir conflict).
      assertTargetWritableRegularFileOrMissing(join(dir, 'SKILL.md'), skillId, 'SKILL.md')
      if (validatedRefs !== undefined) {
        for (const { rel } of validatedRefs) {
          assertTargetWritableRegularFileOrMissing(join(dir, rel), skillId, rel)
        }
      }

      return this.guard.run(async () => {
        mkdirSync(dir, { recursive: true })
        if (validatedRefs !== undefined) {
          for (const { rel } of validatedRefs) {
            mkdirSync(dirname(join(dir, rel)), { recursive: true })
          }
        }

        await atomicWriteFile(join(dir, 'SKILL.md'), skillMd)
        if (validatedRefs !== undefined) {
          for (const { rel, content } of validatedRefs) {
            await atomicWriteFile(join(dir, rel), content)
          }
          pruneUndeclaredCustomSkillFiles(dir, new Set(validatedRefs.map((entry) => entry.rel)))
        }

        this.summaryCache.delete(dir)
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
    })
  }

  /**
   * Delete a user-authored custom skill directory from `<dataDir>/skills/<id>`:
   * - Strictly rejects managed skills (both in-memory active and on-disk `managedByPlugin`) with `403 managed_skill_readonly`;
   * - Refuses symlinked or escaping directories (`403 skill_path_escape`);
   * - Never touches read-only external roots (`~/.agents/skills`) or remote node workspace skills:
   *   if the skill exists only in an external root, throws `403 external_skill_readonly`;
   *   if missing everywhere in Hub roots, throws `404 not_found`.
   */
  async deleteCustomSkill(skillId: string): Promise<void> {
    this.guard.check()
    assertValidSkillIdOrThrow(skillId)
    this.assertSkillMutable(skillId)

    const skillsRoot = join(this.dataDir, 'skills')
    let rootReal: string | undefined
    try {
      rootReal = realpathSync(skillsRoot)
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err
    }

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
      let st: Stats | undefined
      try {
        st = lstatSync(dir)
      } catch (err) {
        if ((err as { code?: string }).code !== 'ENOENT') throw err
      }
      if (st === undefined) {
        if (this.existsInExternalRoots(skillId)) {
          throw externalSkillReadonly(skillId)
        }
        throw customSkillNotFound(skillId)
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
      const dirReal = realpathSync(dir)
      if (!isWithin(dirReal, rootReal!)) {
        throw new HelmxError(
          'skill_path_escape',
          `skill directory '${skillId}' escapes skills root`,
          403,
          { skillId },
        )
      }
      // Final removal through the guard after the lstat/realpath checks.
      this.guard.runSync(() => {
        rmSync(dir, { recursive: true, force: true })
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
   * Security boundary unchanged: validate skill ID, frontmatter, and all reference paths up front (invalid assets
   * write nothing); verify every directory segment along skills/<id>, references, and nested reference dirs is not a
   * symlink, resolving the skills root via realpath just like readFile; existing targets must be regular files
   * (rejecting symlinks/directories); errors other than ENOENT are rethrown. Deletions walk with lstat semantics only
   * (symlinks are unlinked, never followed) and are confined to the verified skill dir / skills root by construction.
   * The whole mutation block runs under one live guard checkpoint; once added to managedSkillIds, normal write
   * endpoints reject with 403.
   */
  async ensureSkill(asset: SkillBundleAsset, options?: EnsureSkillOptions): Promise<void> {
    this.guard.check()
    assertSkillId(asset.id)
    // Validate frontmatter and references up front before creating directories or writing files.
    const owner = parseSkillFrontmatter(asset.skillMd).managedByPlugin
    const references = Object.entries(asset.references).map(([name, content]) => ({
      rel: assertSafeSkillRelativePath(`references/${name}`),
      content,
    }))
    this.guard.runSync(() => {
      const skillsRoot = join(this.dataDir, 'skills')
      // Create skills root if missing (initial bootstrap); if it is a dangling symlink, realpath throws ENOENT
      // and mkdir fails with EEXIST, which propagates honestly without silently bypassing.
      let rootReal: string
      try {
        rootReal = realpathSync(skillsRoot)
      } catch (err) {
        if ((err as { code?: string }).code !== 'ENOENT') throw err
        mkdirSync(skillsRoot, { recursive: true })
        rootReal = realpathSync(skillsRoot)
      }
      const dir = join(rootReal, asset.id)
      // Verify before mkdir that skills/<id>, references, and nested subdirectories contain no symlinks (prevents writing
      // outside skills root); a missing segment implies nothing exists underneath it yet.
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
      const skillsRoot = join(this.dataDir, 'skills')
      let rootReal: string | undefined
      try {
        rootReal = realpathSync(skillsRoot)
      } catch (err) {
        if ((err as { code?: string }).code !== 'ENOENT') throw err
      }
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

  /** Inspect `<dataDir>/skills/<id>/SKILL.md` with lstat-only safety to detect persisted `managedByPlugin` ownership. */
  private readDataDirManagedOwner(skillId: string): string | undefined {
    const skillsRoot = join(this.dataDir, 'skills')
    let rootReal: string
    try {
      rootReal = realpathSync(skillsRoot)
    } catch {
      return undefined
    }
    const dir = join(rootReal, skillId)
    let dirStat: Stats
    try {
      dirStat = lstatSync(dir)
    } catch {
      return undefined
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined
    const skillMdPath = join(dir, 'SKILL.md')
    let mdStat: Stats
    try {
      mdStat = lstatSync(skillMdPath)
    } catch {
      return undefined
    }
    if (mdStat.isSymbolicLink() || !mdStat.isFile()) return undefined
    try {
      const text = readFileSync(skillMdPath, 'utf8')
      return parseSkillFrontmatter(text).managedByPlugin
    } catch {
      return undefined
    }
  }

  /** Check whether `skillId` exists in any read-only external shared skill root (`~/.agents/skills`). */
  private existsInExternalRoots(skillId: string): boolean {
    for (const extRoot of this.externalRoots) {
      let extRootReal: string
      try {
        extRootReal = realpathSync(extRoot)
      } catch (err) {
        if ((err as { code?: string }).code === 'ENOENT') continue
        throw err
      }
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
    const skillsRoot = join(this.dataDir, 'skills')
    try {
      return realpathSync(skillsRoot)
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err
      mkdirSync(skillsRoot, { recursive: true })
      return realpathSync(skillsRoot)
    }
  }

  /** Resolve the real path of the skills root (throws if missing; never lenient). */
  private requireSkillsRoot(): string {
    const skillsRoot = join(this.dataDir, 'skills')
    try {
      return realpathSync(skillsRoot)
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') {
        throw new FileNotFoundError(skillsRoot)
      }
      throw err
    }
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
  let existing: Stats | undefined
  try {
    existing = lstatSync(targetPath)
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw err
  }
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
 * Prune non-`SKILL.md` files under a custom skill's verified directory that are absent from `declared`.
 * Dirents carry lstat semantics (symlinks are unlinked without following); empty subdirectories are removed bottom-up.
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
      if (!declared.has(rel)) {
        rmSync(target, { force: true })
      }
    }
  }
  walk(skillDir, '')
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
    let st: Stats | undefined
    try {
      st = lstatSync(current)
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err
    }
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
  let existing: Stats | undefined
  try {
    existing = lstatSync(path)
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw err
  }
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
 * Dirents carry lstat semantics, so symlinks (file or directory) are unlinked directly and never followed; nested
 * directories left empty are pruned bottom-up, while the references root itself is kept (ensureSkill owns its
 * creation). Deletion stays inside the verified tree by construction (readdir names cannot be absolute or `..`). */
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
      if (!declared.has(rel)) rmSync(target, { force: true })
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
    let skillMdStat: Stats | undefined
    try {
      skillMdStat = lstatSync(skillMdPath)
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err
    }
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
