/**
 * SkillService (`@helmx/platform`): manages `<dataDir>/skills/<id>/` bundles and read-only external
 * skill roots (`~/.agents/skills`), enforcing symlink/traversal defense, staged atomic commits,
 * and managed plugin skill synchronization/reconciliation.
 */
import fs, { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, symlinkSync, type Stats } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import {
  assertSafeSkillRelativePath,
  assertSkillId,
  errorMessageOf,
  HelmxError,
  isJsonObject,
  MAX_CUSTOM_SKILL_REFERENCES,
  MAX_SKILL_FILE_BYTES,
  parseSkillFrontmatter,
  type CustomSkillSaveInput,
  type EnsureSkillOptions,
  type SkillBundleAsset,
  type SkillSummary,
} from '@helmx/protocol'
import { atomicWriteFileSync, FileNotFoundError, isPathWithin, nativeRealpathSync, readLocalFileBounded, sameCanonicalPath, withFileLock } from '@helmx/env-io'
import { WriteGuard, type PlatformWriteOptions } from './write-guard.js'

export type { CustomSkillSaveInput, EnsureSkillOptions, SkillBundleAsset, SkillSummary }

const IGNORED_TOP_LEVEL_NOISE_RE = /^(?:license|notice)(?:\.(?:txt|md))?$/i
const IGNORED_BINARY_DERIVATIVE_RE = /\.gz$/i
const RESERVED_DIRS = new Set(['node_modules', '__pycache__', 'dist'])
const UUID_V4_RE = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89abAB][0-9a-f]{3}-[0-9a-f]{12}'

interface StatStamp { path: string; kind: 'dir' | 'file'; mtimeNs: bigint; ctimeNs: bigint; ino: bigint; size?: bigint }
interface CachedSkillSummary { stamps: readonly StatStamp[]; summary: SkillSummary }

const isErrno = (err: unknown, code: string) => (err as { code?: unknown } | undefined)?.code === code
const isAbsent = (err: unknown): boolean => ['ENOENT', 'ENOTDIR', 'ELOOP'].some((code) => isErrno(err, code))
const validationErr = (msg: string, details?: Record<string, unknown>) => new HelmxError('validation_error', msg, 400, details)
const tooLargeErr = (skillId: string, rel: string, size: number) =>
  new HelmxError('skill_file_too_large', `skill file '${skillId}/${rel}' is ${size} bytes, exceeding the ${MAX_SKILL_FILE_BYTES}-byte limit`, 413, { skillId, path: rel, size, maxBytes: MAX_SKILL_FILE_BYTES })

function assertByteBudget(skillId: string, rel: string, content: string): void {
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_SKILL_FILE_BYTES) throw tooLargeErr(skillId, rel, bytes)
}

function lstatOrNull(path: string): Stats | undefined {
  try { return fs.lstatSync(path) } catch (err) { if (isErrno(err, 'ENOENT')) return undefined; throw err }
}

function realpathOrNull(path: string): string | undefined {
  try { return fs.realpathSync(path) } catch (err) { if (isErrno(err, 'ENOENT')) return undefined; throw err }
}

function ensureRealDir(dir: string): string {
  const real = realpathOrNull(dir)
  if (real !== undefined) return real
  mkdirSync(dir, { recursive: true })
  return fs.realpathSync(dir)
}

function readStamp(path: string, kind: 'dir' | 'file'): StatStamp | undefined {
  try {
    const st = lstatSync(path, { bigint: true })
    if (st.isSymbolicLink() || (kind === 'dir' ? !st.isDirectory() : !st.isFile())) return undefined
    return { path, kind, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino, ...(kind === 'file' ? { size: st.size } : {}) }
  } catch { return undefined }
}

function stampsValid(stamps: readonly StatStamp[]): boolean {
  return stamps.every((s) => {
    const c = readStamp(s.path, s.kind)
    return !!c && c.mtimeNs === s.mtimeNs && c.ctimeNs === s.ctimeNs && c.ino === s.ino && c.size === s.size
  })
}

function collectFiles(root: string, rel = '', subDirs?: StatStamp[], dir = root, ancestors = new Set<string>()): string[] {
  if (ancestors.has(dir)) return []
  ancestors.add(dir)
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch (err) {
    if (isAbsent(err)) return []
    throw err
  }
  try { if (!sameCanonicalPath(nativeRealpathSync(dir), dir)) return [] } catch (err) { if (isAbsent(err)) return []; throw err }
  const out: string[] = []
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const relPath = rel ? `${rel}/${e.name}` : e.name
    try { assertSafeSkillRelativePath(relPath) } catch { continue }
    let target = join(dir, e.name)
    let isDirectory = e.isDirectory(), isFile = e.isFile()
    if (e.isSymbolicLink() && subDirs === undefined) {
      try { target = nativeRealpathSync(target) } catch (err) { if (isAbsent(err)) continue; throw err }
      if (!isPathWithin(target, root)) continue
      const stat = lstatOrNull(target)
      isDirectory = stat?.isDirectory() === true
      isFile = stat?.isFile() === true
    }
    if (isDirectory) {
      if (RESERVED_DIRS.has(e.name)) continue
      if (subDirs) { const st = readStamp(target, 'dir'); if (st) subDirs.push(st) }
      out.push(...collectFiles(root, relPath, subDirs, target, ancestors))
    } else if (isFile && e.name !== 'SKILL.md') {
      if ((!rel && IGNORED_TOP_LEVEL_NOISE_RE.test(e.name)) || IGNORED_BINARY_DERIVATIVE_RE.test(e.name)) continue
      out.push(relPath)
    }
  }
  ancestors.delete(dir)
  return out.sort()
}

export function defaultExternalSkillRoots(): string[] { return [join(homedir(), '.agents', 'skills')] }

interface ResolvedHubSkill {
  summary: SkillSummary
  directory: string
  readFile(path?: string): string
}

export class SkillService {
  private readonly declaredSkills = new Map<string, Set<string>>()
  private readonly guard: WriteGuard
  private readonly summaryCache = new Map<string, CachedSkillSummary>()

  constructor(private readonly dataDir: string, private readonly externalRoots: readonly string[] = [], options: PlatformWriteOptions = {}) {
    this.guard = new WriteGuard(options)
  }

  async list(): Promise<SkillSummary[]> {
    return (await this.listResolved()).entries.map(({ summary }) => summary)
  }

  async listResolved(untilId?: string): Promise<{ entries: ResolvedHubSkill[]; shadowedSkillIds: string[] }> {
    const entries: ResolvedHubSkill[] = []
    const seenIds = new Set<string>()
    const seenDirs = new Set<string>()
    const shadowed = new Set<string>()
    const roots = [
      { dir: join(this.dataDir, 'skills'), source: undefined },
      ...this.externalRoots.map((dir) => ({ dir, source: 'agents' as const })),
    ]
    for (const { dir, source } of roots) {
      let names: string[], root: string
      try { root = nativeRealpathSync(dir); names = readdirSync(root).sort() } catch (err) { if (isAbsent(err)) continue; throw err }
      for (const id of names) {
        try { assertSkillId(id) } catch { continue }
        if (seenIds.has(id)) { shadowed.add(id); continue }
        const directory = this.resolveEntry(root, id, source)
        if (directory === undefined) continue
        const summary = this.summarizeDirectory(directory, id, source)
        if (summary === undefined) continue
        const canonicalKey = process.platform === 'win32' ? directory.toLowerCase() : directory
        if (seenDirs.has(canonicalKey)) { shadowed.add(id); continue }
        seenIds.add(id)
        seenDirs.add(canonicalKey)
        entries.push({
          summary, directory,
          readFile: (path = 'SKILL.md') => this.readFileInDirectory(directory, id, assertSafeSkillRelativePath(path), source),
        })
        if (id === untilId) return { entries, shadowedSkillIds: [...shadowed] }
      }
    }
    return { entries: entries.sort((a, b) => a.summary.id.localeCompare(b.summary.id)), shadowedSkillIds: [...shadowed].sort() }
  }

  async get(skillId: string): Promise<SkillSummary | undefined> {
    try { assertSkillId(skillId) } catch { return undefined }
    return (await this.listResolved(skillId)).entries.find(({ summary }) => summary.id === skillId)?.summary
  }

  async readFile(skillId: string, path = 'SKILL.md'): Promise<string> {
    assertSkillId(skillId)
    const rel = assertSafeSkillRelativePath(path)
    const entry = (await this.listResolved(skillId)).entries.find(({ summary }) => summary.id === skillId)
    if (entry === undefined) throw new FileNotFoundError(join(this.dataDir, 'skills', skillId))
    return entry.readFile(rel)
  }

  private resolveEntry(root: string, id: string, source?: 'agents'): string | undefined {
    const lexical = join(root, id)
    try {
      const kind = lstatSync(lexical)
      if (!kind.isDirectory() && !(source === 'agents' && kind.isSymbolicLink())) return undefined
      const real = nativeRealpathSync(lexical)
      if (source === undefined && !sameCanonicalPath(lexical, real)) return undefined
      return lstatSync(real).isDirectory() ? real : undefined
    } catch (err) { if (isAbsent(err)) return undefined; throw err }
  }

  private readFileInDirectory(dir: string, id: string, rel: string, source?: 'agents'): string {
    const target = join(dir, rel)
    if (source === undefined && !lstatOrNull(target)) throw new FileNotFoundError(target)
    const read = readLocalFileBounded(target, dir, MAX_SKILL_FILE_BYTES, source === undefined)
    if (read.kind === 'content') return read.text
    if (read.kind === 'absent') throw new FileNotFoundError(target)
    const failure = read.failure
    if (failure.stage === 'size_exceeded') throw tooLargeErr(id, rel, failure.size)
    if (failure.stage === 'outside_dir' || (failure.stage === 'open' && failure.code === 'ELOOP')) throw new HelmxError('skill_path_escape', `skill file traverses a symlink or resolves outside the skill directory: ${id}/${rel}`, 403)
    if (failure.stage === 'open') throw Object.assign(new Error(failure.message), { code: failure.code })
    throw new HelmxError('skill_read_failed', `failed to read skill file ${id}/${rel} (${failure.stage})${'message' in failure ? `: ${failure.message}` : ''}`, 500)
  }

  async saveCustomSkill(skillId: string, input: CustomSkillSaveInput): Promise<SkillSummary> {
    this.guard.check()
    assertValidSkillIdOrThrow(skillId)
    if (!isJsonObject(input)) throw validationErr('skill save input must be a plain object')
    const { skillMd, references } = input
    if (typeof skillMd !== 'string' || !skillMd.trim()) throw validationErr('skillMd must be a non-empty string')
    assertByteBudget(skillId, 'SKILL.md', skillMd)
    let parsedFm: ReturnType<typeof parseSkillFrontmatter>
    try { parsedFm = parseSkillFrontmatter(skillMd) } catch (err) {
      throw validationErr(`invalid SKILL.md frontmatter: ${errorMessageOf(err)}`, { skillId })
    }
    if (parsedFm.managedByPlugin !== undefined) {
      throw new HelmxError('managed_skill_readonly', `custom skill '${skillId}' cannot declare 'managedByPlugin' in SKILL.md frontmatter`, 403, { skillId, managedByPlugin: parsedFm.managedByPlugin })
    }
    const validatedRefs = references !== undefined ? validateCustomSkillReferences(skillId, references) : undefined
    this.assertSkillMutable(skillId)
    const rootReal = this.guard.runSync(() => ensureRealDir(join(this.dataDir, 'skills')))
    const dir = join(rootReal, skillId)

    return withFileLock(dir, async () => {
      this.guard.check()
      this.assertSkillMutable(skillId)
      assertRealDirsAsHelmxError(rootReal, dir, skillId)
      assertTargetWritableRegularFileOrMissing(join(dir, 'SKILL.md'), skillId, 'SKILL.md')
      for (const { rel } of validatedRefs ?? []) {
        assertRealDirsAsHelmxError(rootReal, dirname(join(dir, rel)), skillId)
        assertTargetWritableRegularFileOrMissing(join(dir, rel), skillId, rel)
      }
      this.guard.runSync(() => {
        if (validatedRefs === undefined && lstatOrNull(dir) !== undefined) atomicWriteFileSync(join(dir, 'SKILL.md'), skillMd)
        else commitCustomSkillBundle(rootReal, dir, skillId, skillMd, validatedRefs ?? [])
        try { removeResidueDirs(listOwnResidueDirs(rootReal, skillId)) } catch (err) {
          throw customSkillCleanupError(undefined, [`removing hidden copies of '${skillId}' failed: ${errorMessageOf(err)}`])
        }
        this.summaryCache.delete(dir)
      })
      const summary = this.summarizeInRoot(rootReal, skillId)
      if (!summary) throw new HelmxError('skill_save_failed', `failed to read saved custom skill '${skillId}' after write`, 500, { skillId })
      return summary
    })
  }

  async deleteCustomSkill(skillId: string): Promise<void> {
    this.guard.check()
    assertValidSkillIdOrThrow(skillId)
    this.assertSkillMutable(skillId)
    const failMissing = (): never => {
      if (this.findInExternalRoots(skillId)) {
        throw new HelmxError('external_skill_readonly', `skill '${skillId}' exists only in a read-only external shared skill root (~/.agents/skills) and cannot be deleted via Helmx`, 403, { skillId, source: 'agents' })
      }
      throw new HelmxError('not_found', `custom skill not found in Hub data directory: ${skillId}`, 404, { skillId })
    }
    const rootReal = realpathOrNull(join(this.dataDir, 'skills'))
    if (!rootReal) return failMissing()
    const dir = join(rootReal, skillId)
    await withFileLock(dir, async () => {
      this.guard.check()
      this.assertSkillMutable(skillId)
      const st = lstatOrNull(dir)
      if (!st) {
        const residue = listOwnResidueDirs(rootReal, skillId)
        if (residue.length === 0) return failMissing()
        this.guard.runSync(() => { removeResidueDirs(residue); this.summaryCache.delete(dir) })
        return
      }
      if (st.isSymbolicLink()) throw new HelmxError('skill_path_escape', `skill directory '${skillId}' is a symlink and cannot be deleted via Helmx`, 403, { skillId })
      if (!st.isDirectory()) throw validationErr(`skill target '${skillId}' is not a directory`, { skillId })
      if (!isPathWithin(fs.realpathSync(dir), rootReal)) throw new HelmxError('skill_path_escape', `skill directory '${skillId}' escapes skills root`, 403, { skillId })
      this.guard.runSync(() => {
        rmSync(dir, { recursive: true, force: true })
        removeResidueDirs(listOwnResidueDirs(rootReal, skillId))
        this.summaryCache.delete(dir)
      })
    })
  }

  async ensureSkill(asset: SkillBundleAsset, options?: EnsureSkillOptions): Promise<void> {
    this.guard.check()
    assertSkillId(asset.id)
    const owner = parseSkillFrontmatter(asset.skillMd).managedByPlugin
    assertByteBudget(asset.id, 'SKILL.md', asset.skillMd)
    const references = Object.entries(asset.references).map(([name, content]) => {
      const rel = assertSafeSkillRelativePath(`references/${name}`)
      assertByteBudget(asset.id, rel, content)
      return { rel, content }
    })
    this.guard.runSync(() => {
      const rootReal = ensureRealDir(join(this.dataDir, 'skills'))
      const dir = join(rootReal, asset.id)
      assertRealDirs(rootReal, join(dir, 'references'))
      for (const { rel } of references) assertRealDirs(rootReal, dirname(join(dir, rel)))
      mkdirSync(join(dir, 'references'), { recursive: true })
      for (const { rel } of references) mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeManagedFile(join(dir, 'SKILL.md'), asset.skillMd)
      for (const { rel, content } of references) writeManagedFile(join(dir, rel), content)
      pruneUndeclaredFiles(join(dir, 'references'), new Set(references.map((r) => r.rel)), { prefix: 'references', skipHiddenAndReserved: false })
      this.summaryCache.delete(dir)
      const owners = this.declaredSkills.get(asset.id) ?? new Set<string>()
      this.declaredSkills.set(asset.id, owners)
      if (owner !== undefined) {
        owners.add(owner)
        if (!options?.deferOwnerReconcile) this.removeRetiredManagedSkills(rootReal, new Set([owner]))
      }
    })
  }

  async reconcileManagedOwners(activeOwners: Iterable<string>): Promise<void> {
    this.guard.check()
    const owners = new Set([...activeOwners].filter((o) => typeof o === 'string' && o.trim() !== ''))
    if (owners.size === 0) return
    this.guard.runSync(() => {
      const rootReal = realpathOrNull(join(this.dataDir, 'skills'))
      if (rootReal) this.removeRetiredManagedSkills(rootReal, owners)
    })
  }

  private assertSkillMutable(skillId: string): void {
    if (this.declaredSkills.has(skillId)) {
      throw new HelmxError('managed_skill_readonly', `skill '${skillId}' is a managed system skill asset and cannot be written or deleted via normal APIs (synced from source at startup)`, 403, { skillId })
    }
    const owner = this.readDataDirManagedOwner(skillId)
    if (owner !== undefined) {
      throw new HelmxError('managed_skill_readonly', `skill '${skillId}' is managed by '${owner}' and cannot be written or deleted via normal APIs`, 403, { skillId, managedByPlugin: owner })
    }
  }

  private readDataDirManagedOwner(skillId: string): string | undefined {
    const rootReal = realpathOrNull(join(this.dataDir, 'skills'))
    if (!rootReal) return undefined
    const dirStat = lstatOrNull(join(rootReal, skillId))
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined
    return readManagedClaim(join(rootReal, skillId, 'SKILL.md'))
  }

  private removeRetiredManagedSkills(root: string, owners: ReadonlySet<string>): void {
    let entries
    try { entries = readdirSync(root, { withFileTypes: true }) } catch (err) {
      if (isErrno(err, 'ENOENT')) return
      throw err
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = join(root, entry.name)
      const owner = readManagedClaim(join(dir, 'SKILL.md'))
      if (owner === undefined || !owners.has(owner) || this.declaredSkills.get(entry.name)?.has(owner)) continue
      rmSync(dir, { recursive: true, force: true })
      this.summaryCache.delete(dir)
    }
  }

  private findInExternalRoots(skillId: string): SkillSummary | undefined {
    for (const extRoot of this.externalRoots) {
      try {
        const candidate = this.summarizeInRoot(nativeRealpathSync(extRoot), skillId, 'agents')
        if (candidate) return candidate
      } catch (err) { if (!isAbsent(err)) throw err }
    }
    return undefined
  }

  private summarizeInRoot(skillsRoot: string, id: string, source?: 'agents'): SkillSummary | undefined {
    const dir = this.resolveEntry(skillsRoot, id, source)
    return dir !== undefined ? this.summarizeDirectory(dir, id, source) : undefined
  }

  private summarizeDirectory(dir: string, id: string, source?: 'agents'): SkillSummary | undefined {
    const cached = this.summaryCache.get(dir)
    if (source === undefined && cached && cached.summary.id === id && stampsValid(cached.stamps)) {
      return { ...cached.summary, references: [...cached.summary.references] }
    }
    this.summaryCache.delete(dir)
    let text: string
    try { text = this.readFileInDirectory(dir, id, 'SKILL.md', source) } catch (err) {
      if (err instanceof FileNotFoundError || err instanceof HelmxError) return undefined
      throw err
    }
    let frontmatter: ReturnType<typeof parseSkillFrontmatter>
    try { frontmatter = parseSkillFrontmatter(text) } catch { return undefined }
    const { name, description, managedByPlugin } = frontmatter
    const subDirs = source === undefined ? [] as StatStamp[] : undefined
    const references = collectFiles(dir, '', subDirs)
    const summary: SkillSummary = {
      id, name: name || id,
      ...(description ? { description } : {}),
      ...(source === undefined && managedByPlugin !== undefined ? { managedByPlugin } : {}),
      references,
      ...(source !== undefined ? { source } : {}),
    }
    const dirStamp = readStamp(dir, 'dir')
    const mdStamp = readStamp(join(dir, 'SKILL.md'), 'file')
    if (subDirs && dirStamp && mdStamp) this.summaryCache.set(dir, { stamps: [dirStamp, mdStamp, ...subDirs], summary })
    return { ...summary, references: [...references] }
  }
}

function validateCustomSkillReferences(skillId: string, references: unknown): Array<{ rel: string; content: string }> {
  if (!isJsonObject(references)) throw validationErr('references must be a plain object mapping relative paths to strings')
  const entries = Object.entries(references)
  if (entries.length > MAX_CUSTOM_SKILL_REFERENCES) {
    throw validationErr(`references may contain at most ${MAX_CUSTOM_SKILL_REFERENCES} files (got ${entries.length})`, { skillId, count: entries.length, maxCount: MAX_CUSTOM_SKILL_REFERENCES })
  }
  const out: Array<{ rel: string; content: string }> = []
  const seen = new Set<string>()
  for (const [rawRel, content] of entries) {
    if (typeof content !== 'string') throw validationErr(`reference '${rawRel}' content must be a string`, { skillId, path: rawRel })
    let rel: string
    try { rel = assertSafeSkillRelativePath(rawRel) } catch (err) { throw validationErr(errorMessageOf(err), { skillId, path: rawRel }) }
    if (rel === 'SKILL.md') throw validationErr('references cannot target SKILL.md; pass skillMd instead', { skillId, path: rel })
    for (const seg of rel.split('/')) {
      if (seg.startsWith('.')) throw validationErr(`hidden path segment '${seg}' is not allowed in skill references: ${rel}`, { skillId, path: rel })
      if (RESERVED_DIRS.has(seg)) throw validationErr(`reserved directory '${seg}' is not allowed in skill references: ${rel}`, { skillId, path: rel })
    }
    if (seen.has(rel)) throw validationErr(`duplicate reference path '${rel}'`, { skillId, path: rel })
    seen.add(rel)
    assertByteBudget(skillId, rel, content)
    out.push({ rel, content })
  }
  const sorted = [...seen].sort()
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i]!.startsWith(`${sorted[i - 1]!}/`)) {
      throw validationErr(`conflicting reference paths '${sorted[i - 1]}' and '${sorted[i]}' (file path cannot also be a parent directory)`, { skillId, path: sorted[i], conflict: sorted[i - 1] })
    }
  }
  return out
}

function assertValidSkillIdOrThrow(skillId: string): void {
  try { assertSkillId(skillId) } catch (err) { throw validationErr(errorMessageOf(err), { skillId }) }
}

function assertRealDirs(ancestor: string, dir: string): void {
  let cur = ancestor
  for (const seg of relative(ancestor, dir).split(sep)) {
    if (!seg) continue
    cur = join(cur, seg)
    const st = lstatOrNull(cur)
    if (!st) return
    if (st.isSymbolicLink()) throw new Error(`refusing to write through symlink directory: ${cur}`)
    if (!st.isDirectory()) throw new Error(`path segment is not a directory; refusing bootstrap: ${cur}`)
  }
}

function assertRealDirsAsHelmxError(ancestor: string, dir: string, skillId: string): void {
  try { assertRealDirs(ancestor, dir) } catch (err) {
    const msg = errorMessageOf(err)
    throw new HelmxError(msg.includes('symlink') ? 'skill_path_escape' : 'validation_error', msg, msg.includes('symlink') ? 403 : 400, { skillId })
  }
}

function assertTargetWritableRegularFileOrMissing(targetPath: string, skillId: string, rel: string): void {
  const st = lstatOrNull(targetPath)
  if (!st) return
  if (st.isSymbolicLink()) throw new HelmxError('skill_path_escape', `refusing to overwrite symlink in skill '${skillId}': ${rel}`, 403, { skillId, path: rel })
  if (!st.isFile()) throw validationErr(`target '${rel}' in skill '${skillId}' already exists and is not a regular file`, { skillId, path: rel })
}

function pruneUndeclaredFiles(rootDir: string, declared: ReadonlySet<string>, opts: { prefix: string; skipHiddenAndReserved: boolean }): void {
  const walk = (cur: string, prefix: string): void => {
    let entries
    try { entries = readdirSync(cur, { withFileTypes: true }) } catch (err) { if (isErrno(err, 'ENOENT')) return; throw err }
    for (const e of entries) {
      if (opts.skipHiddenAndReserved && e.name.startsWith('.')) continue
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (opts.skipHiddenAndReserved && rel === 'SKILL.md') continue
      const target = join(cur, e.name)
      if (e.isDirectory()) {
        if (opts.skipHiddenAndReserved && RESERVED_DIRS.has(e.name)) continue
        walk(target, rel)
        try { rmdirSync(target) } catch (err) { if (!isErrno(err, 'ENOTEMPTY') && !isErrno(err, 'ENOENT')) throw err }
      } else if (!declared.has(rel)) {
        try { fs.unlinkSync(target) } catch (err) { if (!isErrno(err, 'ENOENT')) throw err }
      }
    }
  }
  walk(rootDir, opts.prefix)
}

function commitCustomSkillBundle(rootReal: string, dir: string, skillId: string, skillMd: string, refs: ReadonlyArray<{ rel: string; content: string }>): void {
  const token = randomUUID()
  const staging = join(rootReal, `.${skillId}.${token}.staging`)
  const previous = join(rootReal, `.${skillId}.${token}.previous`)
  try {
    const live = lstatOrNull(dir)
    if (!live) fs.mkdirSync(staging)
    else cloneSkillTree(dir, staging, live)
    atomicWriteFileSync(join(staging, 'SKILL.md'), skillMd)
    for (const { rel, content } of refs) {
      mkdirSync(dirname(join(staging, rel)), { recursive: true })
      atomicWriteFileSync(join(staging, rel), content)
    }
    pruneUndeclaredFiles(staging, new Set(refs.map((e) => e.rel)), { prefix: '', skipHiddenAndReserved: true })
  } catch (err) { throw discardHiddenCopy(staging, err) }

  if (!lstatOrNull(dir)) {
    try { fs.renameSync(staging, dir) } catch (err) { throw discardHiddenCopy(staging, err) }
    return
  }
  try { fs.renameSync(dir, previous) } catch (err) { throw discardHiddenCopy(staging, err) }
  try { fs.renameSync(staging, dir) } catch (swapErr) {
    try { fs.renameSync(previous, dir) } catch (rbErr) {
      throw new HelmxError(
        'skill_save_rollback_failed',
        `custom skill bundle swap failed (${errorMessageOf(swapErr)}) and restoring the previous bundle failed (${errorMessageOf(rbErr)}): '${dir}' is missing; the previous bundle is kept in '${previous}' and the new one in '${staging}'`,
        500,
        { cause: errorMessageOf(swapErr), rollbackError: errorMessageOf(rbErr), previous, staging },
      )
    }
    throw discardHiddenCopy(staging, swapErr)
  }
  try { fs.rmSync(previous, { recursive: true, force: true }) } catch (err) {
    throw customSkillCleanupError(undefined, [`removing the replaced bundle '${previous}' failed: ${errorMessageOf(err)}`])
  }
}

function cloneSkillTree(src: string, dst: string, st: Stats): void {
  if (st.isSymbolicLink()) return symlinkSync(readlinkSync(src), dst)
  if (st.isFile()) return fs.copyFileSync(src, dst)
  if (!st.isDirectory()) throw new Error(`unsupported file type in skill bundle; refusing to copy: ${src}`)
  fs.mkdirSync(dst)
  for (const e of readdirSync(src)) cloneSkillTree(join(src, e), join(dst, e), lstatSync(join(src, e)))
  fs.chmodSync(dst, st.mode & 0o7777)
}

function listOwnResidueDirs(rootReal: string, skillId: string): string[] {
  const re = new RegExp(`^\\.${skillId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.${UUID_V4_RE}\\.(?:staging|previous)$`)
  return readdirSync(rootReal).filter((e) => re.test(e)).map((e) => join(rootReal, e)).filter((p) => lstatOrNull(p)?.isDirectory())
}

const removeResidueDirs = (paths: readonly string[]) => { for (const p of paths) fs.rmSync(p, { recursive: true, force: true }) }

function discardHiddenCopy(path: string, primary: unknown): unknown {
  try { fs.rmSync(path, { recursive: true, force: true }); return primary } catch (err) {
    return customSkillCleanupError(primary, [`removing the hidden copy '${path}' failed: ${errorMessageOf(err)}`])
  }
}

function customSkillCleanupError(primary: unknown, cleanupFailures: readonly string[]): HelmxError {
  const cause = primary === undefined ? undefined : errorMessageOf(primary)
  return new HelmxError(
    'skill_save_cleanup_failed',
    cause === undefined
      ? `custom skill bundle committed but cleanup failed: ${cleanupFailures.join('; ')}`
      : `custom skill bundle save failed (${cause}) and cleanup also failed: ${cleanupFailures.join('; ')}`,
    500,
    { ...(cause === undefined ? {} : { cause }), cleanupFailures: [...cleanupFailures] },
  )
}

function writeManagedFile(path: string, content: string): void {
  const st = lstatOrNull(path)
  if (!st) return atomicWriteFileSync(path, content)
  if (!st.isFile()) throw new Error(`target already exists and is not a regular file; refusing write: ${path}`)
  let current: string | undefined
  try { current = readFileSync(path, 'utf8') } catch (err) { if (!isErrno(err, 'ENOENT')) throw err }
  if (current !== content) atomicWriteFileSync(path, content)
}

function readManagedClaim(path: string): string | undefined {
  if (!lstatOrNull(path)?.isFile()) return undefined
  let text: string
  try { text = readFileSync(path, 'utf8') } catch (err) {
    if (isErrno(err, 'ENOENT')) return undefined
    throw err
  }
  try { return parseSkillFrontmatter(text).managedByPlugin } catch { return undefined }
}
