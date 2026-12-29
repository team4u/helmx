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
  skillOwnerClaim,
  rankSkillCandidates,
  type CustomSkillSaveInput,
  type EnsureSkillOptions,
  type SkillBundleAsset,
  type SkillSummary,
  type SkillScanIssue,
} from '@helmx/protocol'
import { atomicWriteFileSync, FileNotFoundError, isPathWithin, nativeRealpathSync, readLocalFileBounded, sameCanonicalPath, withFileLock } from '@helmx/env-io'
import { WriteGuard, type PlatformWriteOptions } from './write-guard.js'

export type { CustomSkillSaveInput, EnsureSkillOptions, SkillBundleAsset, SkillSummary }

const IGNORED_TOP_LEVEL_NOISE_RE = /^(?:license|notice)(?:\.(?:txt|md))?$/i
const IGNORED_BINARY_DERIVATIVE_RE = /\.gz$/i
const RESERVED_DIRS = new Set(['node_modules', '__pycache__', 'dist'])
const UUID_V4_RE = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89abAB][0-9a-f]{3}-[0-9a-f]{12}'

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

// Why native: entry lookups and bounded reads below compare against `realpathSync.native` spellings, which on
// Windows expand `os.tmpdir()`'s 8.3 short names (`C:\Users\RUNNER~1`); the JS `fs.realpathSync` keeps the short
// spelling, so a root resolved with it would make a just-written bundle look absent.
function realpathOrNull(path: string): string | undefined {
  try { return nativeRealpathSync(path) } catch (err) { if (isErrno(err, 'ENOENT')) return undefined; throw err }
}

function ensureRealDir(dir: string): string {
  const real = realpathOrNull(dir)
  if (real !== undefined) return real
  mkdirSync(dir, { recursive: true })
  return nativeRealpathSync(dir)
}

function collectFiles(root: string, allowSymlinks: boolean, rel = '', dir = root, ancestors = new Set<string>()): string[] {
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
    if (e.isSymbolicLink() && allowSymlinks) {
      try { target = nativeRealpathSync(target) } catch (err) { if (isAbsent(err)) continue; throw err }
      if (!isPathWithin(target, root)) continue
      const stat = lstatOrNull(target)
      isDirectory = stat?.isDirectory() === true
      isFile = stat?.isFile() === true
    }
    if (isDirectory) {
      if (RESERVED_DIRS.has(e.name)) continue
      out.push(...collectFiles(root, allowSymlinks, relPath, target, ancestors))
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
  text: string
  readFile(path?: string): string
  listReferences(): string[]
}

type HubScanItem = ResolvedHubSkill | (SkillScanIssue & { cause?: unknown })

export class SkillService {
  private readonly declaredSkills = new Map<string, Set<string>>()
  private readonly guard: WriteGuard

  constructor(private readonly dataDir: string, private readonly externalRoots: readonly string[] = [], options: PlatformWriteOptions = {}) {
    this.guard = new WriteGuard(options)
  }

  async list(): Promise<SkillSummary[]> {
    const { winners, shadows, items } = this.hubWinners()
    const failure = items.find((item) => 'error' in item && item.error)
    if (failure && 'cause' in failure) throw failure.cause
    return [...winners.values()].map(({ summary, listReferences }) => ({
      ...summary, references: listReferences(), ...(shadows.has(summary.id) ? { shadowed: shadows.get(summary.id)! } : {}),
    })).sort((a, b) => a.id.localeCompare(b.id))
  }

  async get(skillId: string): Promise<SkillSummary | undefined> {
    try { assertSkillId(skillId) } catch { return undefined }
    const entry = this.resolveHubSkill(skillId)
    return entry !== undefined ? { ...entry.summary, references: entry.listReferences() } : undefined
  }

  async readFile(skillId: string, path = 'SKILL.md'): Promise<string> {
    assertSkillId(skillId)
    const rel = assertSafeSkillRelativePath(path)
    const entry = this.resolveHubSkill(skillId)
    if (entry === undefined) throw new FileNotFoundError(join(this.dataDir, 'skills', skillId))
    return rel === 'SKILL.md' ? entry.text : entry.readFile(rel)
  }

  private resolveHubSkill(skillId: string): ResolvedHubSkill | undefined {
    const { winners, items, shadows } = this.hubWinners()
    const entry = winners.get(skillId)
    for (const item of items) {
      if (item === entry) break
      if ('error' in item && item.error && (item.skillId === undefined || item.skillId === skillId)) {
        throw 'cause' in item ? item.cause : new HelmxError(item.error.code, item.message, item.error.status)
      }
    }
    const shadowed = shadows.get(skillId)
    return entry && shadowed ? { ...entry, summary: { ...entry.summary, shadowed } } : entry
  }

  private hubWinners() {
    const { managed, custom, blockedDirectories, unavailableManagedIds } = this.scanDataSkills()
    const items = [...managed, ...custom, ...this.scanExternalSkills()]
    return { ...rankSkillCandidates(items.filter((item): item is ResolvedHubSkill => 'summary' in item && !unavailableManagedIds.has(item.summary.id) &&
      (item.summary.source !== 'agents' || !blockedDirectories.some((dir) => sameCanonicalPath(dir, item.directory))))), items }
  }

  dataSkillRoot(): string | undefined {
    try { return nativeRealpathSync(join(this.dataDir, 'skills')) } catch (err) {
      if (isAbsent(err)) return undefined
      throw err
    }
  }

  scanDataSkills(isActive: (owner: string) => boolean = () => true): {
    root?: string; managed: HubScanItem[]; custom: HubScanItem[]; blockedDirectories: string[]; unavailableManagedIds: Set<string>; inactive: Map<string, string>
  } {
    const rootPath = join(this.dataDir, 'skills')
    const managed: HubScanItem[] = [], custom: HubScanItem[] = [], blockedDirectories: string[] = []
    const inactive = new Map<string, string>()
    const unavailableManagedIds = new Set([...this.declaredSkills]
      .filter(([, owners]) => [...owners].some(isActive)).map(([id]) => id))
    const activeIssues = new Map<string, SkillScanIssue>()
    const root = this.scanRoot(rootPath, undefined, [], (item, id, directory, claim) => {
      const declared = id !== undefined ? this.declaredSkills.get(id) : undefined
      if (directory && (claim !== undefined || declared?.size)) blockedDirectories.push(directory)
      if ('summary' in item) {
        if (claim !== undefined && declared?.has(claim) && isActive(claim)) {
          managed.push(item)
          unavailableManagedIds.delete(item.summary.id)
        } else if (claim === undefined && !declared?.size) custom.push(item)
        else if (claim !== undefined && !isActive(claim)) inactive.set(item.summary.id, claim)
        else custom.push({ skillId: item.summary.id, message: `Unregistered skill owner in ${item.summary.origin?.path ?? item.directory}` })
      } else if (id !== undefined && unavailableManagedIds.has(id)) {
        activeIssues.set(id, item)
      } else if (!declared?.size) {
        custom.push(item)
      }
    })
    for (const id of unavailableManagedIds) {
      const issue = activeIssues.get(id)
      managed.push({
        skillId: id,
        message: issue?.message ?? `Registered managed skill '${id}' is missing or invalid in ${rootPath}`,
        error: issue?.error ?? { code: 'skill_discovery_failed', status: 502 },
      })
    }
    return { ...(root !== undefined ? { root } : {}), managed, custom, blockedDirectories, unavailableManagedIds, inactive }
  }

  scanExternalSkills(excludeRoots: readonly string[] = []): HubScanItem[] {
    const seen = [...excludeRoots]
    const items: HubScanItem[] = []
    for (const dir of this.externalRoots) {
      const real = this.scanRoot(dir, 'agents', seen, (item) => items.push(item))
      if (real) seen.push(real)
    }
    return items
  }

  private scanRoot(
    path: string, source: 'agents' | undefined, excluded: readonly string[],
    emit: (item: HubScanItem, id?: string, directory?: string, claim?: string) => void,
  ): string | undefined {
    let root: string, names: string[]
    try {
      root = nativeRealpathSync(path)
      if (excluded.some((dir) => sameCanonicalPath(dir, root))) return root
      names = readdirSync(root).sort()
      if (!sameCanonicalPath(nativeRealpathSync(root), root)) throw new Error('skill root changed during discovery')
    } catch (err) {
      if (!isAbsent(err)) emit(this.scanIssue(path, err))
      return undefined
    }
    for (const id of names) {
      try { assertSkillId(id) } catch { continue }
      let directory: string | undefined
      try {
        directory = this.resolveEntry(root, id, source)
        if (directory === undefined) {
          if (source === 'agents' && lstatOrNull(join(root, id))?.isSymbolicLink()) {
            emit({ skillId: id, message: `Cannot resolve skill directory link ${join(path, id)}` }, id)
          }
          continue
        }
        const entry = this.inspectDirectory(directory, id, source, path)
        if (entry !== undefined) emit(entry, id, directory, 'summary' in entry ? entry.summary.managedByPlugin : undefined)
      } catch (err) { emit(this.scanIssue(join(path, id), err, id, directory), id, directory) }
    }
    return root
  }

  private scanIssue(path: string, err: unknown, skillId?: string, directory?: string): SkillScanIssue & { cause: unknown } {
    return {
      cause: err,
      location: { nodeId: 'local', ...(directory !== undefined ? { directory } : {}) },
      message: `Cannot inspect skill source ${path}: ${errorMessageOf(err)}`,
      ...(skillId !== undefined ? { skillId } : {}),
      error: err instanceof HelmxError ? { code: err.code, status: err.status } : { code: 'io_error', status: 500 },
    }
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
      })
      const summary = this.summarizeInRoot(join(this.dataDir, 'skills'), skillId)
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
        this.guard.runSync(() => removeResidueDirs(residue))
        return
      }
      if (st.isSymbolicLink()) throw new HelmxError('skill_path_escape', `skill directory '${skillId}' is a symlink and cannot be deleted via Helmx`, 403, { skillId })
      if (!st.isDirectory()) throw validationErr(`skill target '${skillId}' is not a directory`, { skillId })
      if (!isPathWithin(nativeRealpathSync(dir), rootReal)) throw new HelmxError('skill_path_escape', `skill directory '${skillId}' escapes skills root`, 403, { skillId })
      this.guard.runSync(() => {
        rmSync(dir, { recursive: true, force: true })
        removeResidueDirs(listOwnResidueDirs(rootReal, skillId))
      })
    })
  }

  async ensureSkill(asset: SkillBundleAsset, options?: EnsureSkillOptions): Promise<void> {
    this.guard.check()
    assertSkillId(asset.id)
    const owner = parseSkillFrontmatter(asset.skillMd).managedByPlugin
    const declared = this.declaredSkills.get(asset.id)
    if (owner !== undefined && declared?.size && !declared.has(owner)) {
      throw new HelmxError('invalid_plugin_skill', `Skill '${asset.id}' already belongs to '${[...declared].join(', ')}'`, 409)
    }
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

  forgetManagedOwner(owner: string): void {
    for (const [id, owners] of this.declaredSkills) {
      if (owners.delete(owner) && owners.size === 0) this.declaredSkills.delete(id)
    }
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
    }
  }

  private findInExternalRoots(skillId: string): SkillSummary | undefined {
    for (const extRoot of this.externalRoots) {
      try {
        const candidate = this.summarizeInRoot(extRoot, skillId, 'agents')
        if (candidate) return candidate
      } catch (err) { if (!isAbsent(err)) throw err }
    }
    return undefined
  }

  private summarizeInRoot(skillsRoot: string, id: string, source?: 'agents'): SkillSummary | undefined {
    // Same split as `scanRoot`: the entry is located through the canonical root, while `sourceRoot`/`origin.path`
    // keep the configured spelling so a saved summary equals the one `list()` reports (`resolvedDirectory` carries the rest).
    const dir = this.resolveEntry(nativeRealpathSync(skillsRoot), id, source)
    if (dir === undefined) return undefined
    const entry = this.inspectDirectory(dir, id, source, skillsRoot)
    return entry && 'summary' in entry ? { ...entry.summary, references: entry.listReferences() } : undefined
  }

  private inspectDirectory(dir: string, id: string, source: 'agents' | undefined, sourceRoot: string): HubScanItem | undefined {
    let text: string
    try { text = this.readFileInDirectory(dir, id, 'SKILL.md', source) } catch (err) {
      if (err instanceof FileNotFoundError || isAbsent(err)) return undefined
      if (err instanceof HelmxError && err.code === 'skill_path_escape') return { skillId: id, message: err.message }
      throw err
    }
    let frontmatter: ReturnType<typeof parseSkillFrontmatter>
    try { frontmatter = parseSkillFrontmatter(text) } catch (err) {
      return { skillId: id, message: `Invalid SKILL.md in ${join(sourceRoot, id)}: ${errorMessageOf(err)}` }
    }
    const { name, description, managedByPlugin, disableModelInvocation } = frontmatter
    const owner = source === undefined ? managedByPlugin : undefined
    const path = join(sourceRoot, id)
    return {
      directory: dir, text,
      summary: {
        id, name: name || id, references: [],
        ...(description ? { description } : {}),
        ...(disableModelInvocation !== undefined ? { disableModelInvocation } : {}),
        ...(owner !== undefined ? { managedByPlugin: owner } : {}),
        ...(source !== undefined ? { source } : {}),
        sourceRoot,
        origin: {
          kind: owner !== undefined ? 'managed' : source === 'agents' ? 'hub-agents' : 'hub-custom', nodeId: 'local', path,
          ...(!sameCanonicalPath(path, dir) ? { resolvedDirectory: dir } : {}),
          ...(owner !== undefined ? { owner } : {}),
        },
      },
      listReferences: () => collectFiles(dir, source === 'agents'),
      readFile: (path = 'SKILL.md') => this.readFileInDirectory(dir, id, assertSafeSkillRelativePath(path), source),
    }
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
  return skillOwnerClaim(text)
}
