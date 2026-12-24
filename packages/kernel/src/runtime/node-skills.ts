import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  HelmxError,
  assertSafeSkillRelativePath,
  assertSkillId,
  errorMessageOf,
  escapeXml,
  expandSkillDirectoryPrefix,
  parseSkillFrontmatter,
  pathRulesForShape,
  targetPathShape,
  type SkillSummary,
} from '@helmx/protocol'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { isPathWithin, readFileBounded, sameCanonicalPath, type BoundedReadFailure } from '@helmx/env-io'

export const NODE_SKILLS_RELATIVE_DIR = '.helmx/skills'
const PROJECT_SKILL_ROOTS = [NODE_SKILLS_RELATIVE_DIR, '.agents/skills']
export const DEFAULT_NODE_MACHINE_SKILL_ROOTS = ['~/.helmx/skills', '~/.agents/skills'] as const
export const MAX_NODE_SKILL_FILE_BYTES = 256 * 1024
export const MAX_NODE_SKILLS = 256
export const MAX_NODE_SKILL_REFERENCES = 512
export const MAX_NODE_SKILL_REFERENCE_DEPTH = 8
export const NODE_SKILL_SCAN_CONCURRENCY = 5
export const NODE_SKILLS_CACHE_TTL_MS = 5_000

const UTF8_DECODER = new TextDecoder('utf-8')
const IGNORED_TOP_LEVEL_NOISE_RE = /^(?:license|notice)(?:\.(?:txt|md))?$/i
const IGNORED_BINARY_DERIVATIVE_RE = /\.gz$/i

export interface NodeSkillsHostPort {
  executionEnv(nodeId: string, cwd: string): ExecutionEnv
  redact(text: string): string
  nodeIpc: { isOnline(nodeId: string): boolean }
}
export interface NodeSkillScanOptions {
  machineRoots?: readonly string[]
  shadowedIds?: ReadonlySet<string>
  shadowedDirectories?: readonly string[]
  restrictToCwd?: boolean
  cacheTtlMs?: number
  now?: () => number
}
export interface ReadNodeSkillOptions extends NodeSkillScanOptions {
  includeReferences?: boolean
}

interface SkillRoot { path: string; sourceRoot?: string; boundary?: string; requireCanonical?: boolean }
interface NodeSkillEntry { directory: string; summary: SkillSummary }
interface NodeDiscovery {
  entries: NodeSkillEntry[]
  shadowedSkillIds: Set<string>
  reasons: string[]
  selected?: { entry: NodeSkillEntry; text: string }
  selectedFailure?: string
}
interface CachedNodeSkillScan { expiresAt: number; discovery: NodeDiscovery }
let nodeSkillsCacheByHost = new WeakMap<NodeSkillsHostPort, Map<string, CachedNodeSkillScan>>()

const context = BACKGROUND_CONTEXT
const joinUnderCwd = (cwd: string, ...segments: string[]): string => pathRulesForShape(targetPathShape(cwd)).join(cwd, ...segments)
const pathKey = (path: string): string => targetPathShape(path) === 'win32' ? path.toLowerCase() : path
const isAbsent = (error: { code: string; message: string }): boolean =>
  error.code === 'not_found' || error.code === 'not_directory' || /\b(?:ENOENT|ENOTDIR|ELOOP)\b/.test(error.message)
const isIgnoredDirSeg = (seg: string): boolean => seg.startsWith('.') || seg === 'node_modules' || seg === '__pycache__' || seg === 'dist'
const compareNames = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

function emptyDiscovery(): NodeDiscovery { return { entries: [], shadowedSkillIds: new Set(), reasons: [] } }

export function redactNodeSkillSummary(s: SkillSummary, redact: (text: string) => string): SkillSummary {
  return {
    ...s, id: redact(s.id), name: redact(s.name), references: s.references.map(redact),
    ...(s.description !== undefined ? { description: redact(s.description) } : {}),
    ...(s.sourceRoot !== undefined ? { sourceRoot: redact(s.sourceRoot) } : {}),
  }
}

export function invalidateNodeSkillsCache(host?: NodeSkillsHostPort, coordinate?: { nodeId?: string; cwd?: string }): void {
  if (host === undefined) { nodeSkillsCacheByHost = new WeakMap(); return }
  const map = nodeSkillsCacheByHost.get(host)
  if (!map) return
  if (coordinate === undefined) { map.clear(); return }
  const nodeId = coordinate.nodeId ?? 'local'
  for (const key of map.keys()) {
    const [cachedNode, cachedCwd] = JSON.parse(key) as [string, string]
    if (cachedNode === nodeId && (coordinate.cwd === undefined || cachedCwd === coordinate.cwd)) map.delete(key)
  }
}

function formatNodeFileFailure(safePath: string, failure: BoundedReadFailure, redact: (text: string) => string): string {
  switch (failure.stage) {
    case 'canonical': return `解析 ${safePath} 真实路径失败（${failure.code}）：${redact(failure.message)}`
    case 'outside_dir': return `${safePath} 解析到技能目录之外，拒绝读取`
    case 'open':
    case 'read': return `读取 ${safePath} 失败（${failure.code}）：${redact(failure.message)}`
    case 'info': return `读取 ${safePath} 元信息失败（${failure.code}）：${redact(failure.message)}`
    case 'after_info': return `读取 ${safePath} 后复核元信息失败（${failure.code}）：${redact(failure.message)}`
    case 'not_regular_file': return `${safePath} 在打开后不是普通文件（kind=${failure.fileKind}），拒绝读取`
    case 'size_exceeded': return `${safePath} 为 ${failure.size} 字节，超过 ${failure.maxBytes} 字节读取上限，正文未读取`
    case 'binary_file': return `${safePath} 为二进制文件（${failure.size} 字节），正文未读取`
    case 'read_exceeded': return `${safePath} 读取到 ${failure.bytesRead} 字节，超过 ${failure.maxBytes} 字节上限，正文不采用`
    case 'file_changed': return `${safePath} 读取期间发生变化（size ${failure.beforeSize} -> ${failure.afterSize}），不采用可能不完整的快照`
    case 'size_mismatch': return `${safePath} 实读 ${failure.bytesRead} 字节与稳定大小 ${failure.stableSize} 不一致，不采用可能不完整的快照`
  }
}

export function formatExpandedSkillDirectory(prefix: string, listing: string): string {
  return `<skill_files prefix="${escapeXml(prefix)}">\n${listing}\n</skill_files>`
}

async function projectRoots(env: ExecutionEnv, cwd: string, restricted: boolean, reasons: string[]): Promise<SkillRoot[]> {
  if (cwd === '') return []
  const real = await env.canonicalPath(cwd, context)
  if (!real.ok) {
    if (!isAbsent(real.error)) reasons.push(`无法解析会话工作目录（${real.error.code}）`)
    return []
  }
  if (restricted) {
    return PROJECT_SKILL_ROOTS.map((root) => ({ path: joinUnderCwd(real.value, root), sourceRoot: joinUnderCwd(cwd, root), boundary: real.value }))
  }
  const rules = pathRulesForShape(targetPathShape(real.value))
  const dirs = [rules.normalize(real.value)]
  while (true) {
    const dir = dirs.at(-1)!
    const parent = rules.dirname(dir)
    if (parent === dir) break
    dirs.push(parent)
  }
  const markers = await Promise.all(dirs.map((dir) => env.fileInfo(rules.join(dir, '.git'), context)))
  let end = 0
  for (const [i, marker] of markers.entries()) {
    if (!marker.ok && !isAbsent(marker.error)) {
      reasons.push(`无法检查 ${dirs[i]}/.git（${marker.error.code}）：${marker.error.message}`)
      break
    }
    if (marker.ok && (marker.value.kind === 'directory' || marker.value.kind === 'file')) { end = i; break }
  }
  return dirs.slice(0, end + 1).flatMap((dir) => PROJECT_SKILL_ROOTS.map((root) => ({ path: rules.join(dir, root) })))
}

async function machineRoots(env: ExecutionEnv, roots: readonly string[], restricted: boolean, reasons: string[]): Promise<SkillRoot[]> {
  if (!restricted) return roots.map((path) => ({ path }))
  if (roots.length === 0) return []
  const home = await env.canonicalPath('~', context)
  if (!home.ok) {
    if (!isAbsent(home.error)) reasons.push(`无法解析目标节点主目录（${home.error.code}）`)
    return []
  }
  // The two machine libraries are intentional catalog roots. In a restricted scope their roots cannot redirect.
  return roots.filter((path) => DEFAULT_NODE_MACHINE_SKILL_ROOTS.some((root) => root === path)).map((sourceRoot) => ({
    path: joinUnderCwd(home.value, sourceRoot.slice(2)), sourceRoot, requireCanonical: true,
  }))
}

async function listCanonicalDir(env: ExecutionEnv, path: string) {
  const entries = await env.listDir(path, context)
  if (!entries.ok) {
    if (isAbsent(entries.error)) return []
    throw new Error(`列出节点技能目录 ${path} 失败（${entries.error.code}）：${entries.error.message}`)
  }
  const after = await env.canonicalPath(path, context)
  if (!after.ok || !sameCanonicalPath(after.value, path)) return []
  return entries.value.sort(compareNames)
}

async function collectNodeReferences(env: ExecutionEnv, directory: string): Promise<string[]> {
  const references: string[] = []
  const parents = new Set<string>()
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (parents.has(pathKey(dir))) return
    parents.add(pathKey(dir))
    for (const entry of await listCanonicalDir(env, dir)) {
      if (references.length > MAX_NODE_SKILL_REFERENCES) break
      if (entry.name.startsWith('.')) continue
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      try { assertSafeSkillRelativePath(rel) } catch { continue }
      let kind = entry.kind
      let target = joinUnderCwd(dir, entry.name)
      if (kind === 'symlink' || kind === 'directory') {
        const real = await env.canonicalPath(target, context)
        if (!real.ok || !isPathWithin(real.value, directory)) continue
        if (kind === 'symlink') {
          const info = await env.fileInfo(real.value, context)
          if (!info.ok) continue
          kind = info.value.kind
        }
        target = real.value
      }
      if (kind === 'directory' && depth < MAX_NODE_SKILL_REFERENCE_DEPTH && !isIgnoredDirSeg(entry.name)) {
        await walk(target, rel, depth + 1)
      }
      if (kind === 'file' && entry.name !== 'SKILL.md' && !(prefix === '' && IGNORED_TOP_LEVEL_NOISE_RE.test(entry.name)) && !IGNORED_BINARY_DERIVATIVE_RE.test(entry.name)) {
        references.push(rel)
      }
    }
    parents.delete(pathKey(dir))
  }
  await walk(directory, '', 0)
  return references.sort()
}

function readNodeFile(env: ExecutionEnv, path: string, dir: string, rejectSymlinks = false) {
  return readFileBounded(env, path, {
    withinDir: dir, requireCanonicalRoot: true, maxBytes: MAX_NODE_SKILL_FILE_BYTES, decoder: UTF8_DECODER, context, rejectSymlinks,
  })
}

async function discover(
  env: ExecutionEnv, nodeId: string, cwd: string, options: NodeSkillScanOptions | undefined, stopAtId?: string,
): Promise<NodeDiscovery> {
  const result = emptyDiscovery()
  const restricted = options?.restrictToCwd === true
  const [machine, project] = await Promise.all([
    machineRoots(env, nodeId === 'local' ? [] : options?.machineRoots ?? DEFAULT_NODE_MACHINE_SKILL_ROOTS, restricted, result.reasons),
    projectRoots(env, cwd, restricted, result.reasons),
  ])
  const seenRoots = new Set<string>()
  const seenIds = new Set(options?.shadowedIds)
  const seenDirectories = new Set(options?.shadowedDirectories?.map(pathKey))
  const roots = [...machine, ...project]
  const canonicalRoots = await Promise.all(roots.map((root) => env.canonicalPath(root.path, context)))
  for (const [i, root] of roots.entries()) {
    const canonical = canonicalRoots[i]!
    const sourceRoot = root.sourceRoot ?? root.path
    if (!canonical.ok) {
      if (!isAbsent(canonical.error)) result.reasons.push(`解析节点技能目录 ${sourceRoot} 失败（${canonical.error.code}）：${canonical.error.message}`)
      continue
    }
    const realRoot = canonical.value
    if (root.requireCanonical === true && !sameCanonicalPath(realRoot, root.path)) continue
    if (root.boundary !== undefined && !isPathWithin(realRoot, root.boundary)) continue
    const boundary = root.requireCanonical === true ? realRoot : root.boundary
    if (seenRoots.has(pathKey(realRoot))) continue
    let entries: Awaited<ReturnType<typeof listCanonicalDir>>
    try { entries = await listCanonicalDir(env, realRoot) } catch (error) { result.reasons.push(errorMessageOf(error)); continue }
    seenRoots.add(pathKey(realRoot))
    const candidates = entries.filter(({ kind }) => kind === 'directory' || kind === 'symlink')
    if (candidates.length > MAX_NODE_SKILLS) {
      result.reasons.push(`节点技能目录 ${sourceRoot} 含 ${candidates.length} 个条目，超过 ${MAX_NODE_SKILLS} 上限，未纳入该目录技能。`)
      continue
    }
    // Resolve concurrently in batches, then claim IDs and directories in catalog order.
    for (let start = 0; start < candidates.length; start += NODE_SKILL_SCAN_CONCURRENCY) {
      const batch = candidates.slice(start, start + NODE_SKILL_SCAN_CONCURRENCY)
      const resolved = await Promise.all(batch.map(async ({ name: id, kind }) => {
        try { assertSkillId(id) } catch { return undefined }
        const real = await env.canonicalPath(joinUnderCwd(realRoot, id), context)
        if (!real.ok) return isAbsent(real.error) ? undefined : { id, failure: `解析节点技能 ${id} 失败（${real.error.code}）：${real.error.message}` }
        const directory = real.value
        if (boundary !== undefined && !isPathWithin(directory, boundary)) return undefined
        if (kind === 'symlink') {
          const info = await env.fileInfo(directory, context)
          if (!info.ok || info.value.kind !== 'directory') return undefined
        }
        const mdPath = joinUnderCwd(directory, 'SKILL.md')
        const md = await readNodeFile(env, mdPath, directory)
        if (md.kind === 'absent') return undefined
        if (md.kind === 'refused') return { id, failure: `节点技能 ${id} 读取失败：${formatNodeFileFailure(mdPath, md.failure, (s) => s)}` }
        let frontmatter: ReturnType<typeof parseSkillFrontmatter>
        try { frontmatter = parseSkillFrontmatter(md.text) } catch { return undefined }
        return { id, directory, frontmatter, text: md.text }
      }))
      const visible: NodeSkillEntry[] = []
      for (const candidate of resolved) {
        if (!candidate) continue
        const { id } = candidate
        if (candidate.failure !== undefined) {
          result.reasons.push(candidate.failure)
          if (id === stopAtId) result.selectedFailure ??= candidate.failure
          continue
        }
        const { directory, frontmatter, text } = candidate
        if (seenIds.has(id) || seenDirectories.has(pathKey(directory))) {
          result.shadowedSkillIds.add(id)
          continue
        }
        seenIds.add(id)
        seenDirectories.add(pathKey(directory))
        const entry: NodeSkillEntry = { directory, summary: {
          id, name: frontmatter.name || id, references: [], source: 'node', sourceRoot,
          ...(frontmatter.description !== '' ? { description: frontmatter.description } : {}),
        } }
        if (id === stopAtId) { result.selected = { entry, text }; return result }
        if (stopAtId === undefined) visible.push(entry)
      }
      await Promise.all(visible.map(async (entry) => {
        try {
          const refs = await collectNodeReferences(env, entry.directory)
          if (refs.length > MAX_NODE_SKILL_REFERENCES) result.reasons.push(`节点技能 ${entry.summary.id} 含超过 ${MAX_NODE_SKILL_REFERENCES} 个 references 文件。`)
          entry.summary.references = refs.slice(0, MAX_NODE_SKILL_REFERENCES)
        } catch (error) { result.reasons.push(errorMessageOf(error)) }
      }))
      result.entries.push(...visible)
    }
  }
  return result
}

export async function scanNodeSkillEntries(host: NodeSkillsHostPort, nodeId: string, cwd: string, options?: NodeSkillScanOptions): Promise<NodeDiscovery> {
  if (nodeId === 'local' && cwd === '') return emptyDiscovery()
  try {
    if (nodeId !== 'local' && !host.nodeIpc.isOnline(nodeId)) {
      invalidateNodeSkillsCache(host, { nodeId })
      return { ...emptyDiscovery(), reasons: [`目标节点 ${nodeId} 当前离线，未能读取其节点技能库。`] }
    }
    const ttl = options?.restrictToCwd === true ? 0 : options?.cacheTtlMs ?? NODE_SKILLS_CACHE_TTL_MS
    const now = options?.now ?? Date.now
    const key = JSON.stringify([nodeId, cwd, options?.machineRoots, [...(options?.shadowedIds ?? [])].sort(), options?.shadowedDirectories])
    if (ttl <= 0) return discover(host.executionEnv(nodeId, cwd), nodeId, cwd, options)
    let cache = nodeSkillsCacheByHost.get(host)
    if (!cache) { cache = new Map(); nodeSkillsCacheByHost.set(host, cache) }
    for (const [cachedKey, snapshot] of cache) { if (snapshot.expiresAt <= now()) cache.delete(cachedKey) }
    const existing = cache.get(key)
    if (existing) return existing.discovery
    const discovery = await discover(host.executionEnv(nodeId, cwd), nodeId, cwd, options)
    if (discovery.reasons.length === 0) cache.set(key, { expiresAt: now() + ttl, discovery })
    return discovery
  } catch (error) {
    return { ...emptyDiscovery(), reasons: [`发现节点技能失败（${error instanceof HelmxError ? error.code : 'unknown'}）：${errorMessageOf(error)}`] }
  }
}

export function summarizeNodeSkillEntries(discovery: NodeDiscovery, redact: (text: string) => string) {
  return {
    skills: discovery.entries.map((entry) => redactNodeSkillSummary(entry.summary, redact)).sort((a, b) => a.id.localeCompare(b.id)),
    shadowedSkillIds: [...discovery.shadowedSkillIds].map(redact).sort(),
    reason: discovery.reasons.length > 0 ? redact([...discovery.reasons].sort().join('；')) : undefined,
  }
}

export async function scanNodeSkills(host: NodeSkillsHostPort, nodeIdInput: string | undefined, cwd = '', options?: NodeSkillScanOptions) {
  const { skills, shadowedSkillIds, reason } = summarizeNodeSkillEntries(await scanNodeSkillEntries(host, nodeIdInput ?? 'local', cwd, options), (s) => host.redact(s))
  const collisions = shadowedSkillIds.length > 0 ? { shadowedSkillIds } : {}
  return reason !== undefined ? { kind: 'unavailable' as const, reason, ...(skills.length > 0 ? { skills } : {}), ...collisions } : { kind: 'ok' as const, skills, ...collisions }
}

export async function readNodeSkillFileWithMeta(
  host: NodeSkillsHostPort, nodeIdInput: string | undefined, cwd: string, skillId: string, path: string, options?: ReadNodeSkillOptions,
): Promise<{ text: string; references?: string[] }> {
  const redact = (t: string): string => host.redact(t)
  const safeSkillId = redact(skillId), safePath = redact(path), nodeId = nodeIdInput ?? 'local'
  const details = { nodeId, skillId: safeSkillId, path: safePath }
  const trailingSlash = path.endsWith('/')
  let rel: string
  try {
    assertSkillId(skillId)
    rel = assertSafeSkillRelativePath(trailingSlash ? path.slice(0, -1) : path)
  } catch (error) { throw new HelmxError('validation_error', redact(errorMessageOf(error)), 400, details) }
  const missing = () => new HelmxError('not_found', `skill file not found: ${safeSkillId}/${safePath}`, 404, details)
  const refused = (msg: string) => new HelmxError('node_skill_read_failed', redact(msg), 502, details)
  try {
    if (nodeId === 'local' && cwd === '') throw missing()
    if (nodeId !== 'local' && !host.nodeIpc.isOnline(nodeId)) {
      throw new HelmxError('node_offline', `node '${nodeId}' is offline; cannot read node skill '${safeSkillId}'`, 409, details)
    }
    const env = host.executionEnv(nodeId, cwd)
    const discovery = await discover(env, nodeId, cwd, options, skillId)
    const selected = discovery.selected
    if (!selected) {
      if (discovery.selectedFailure !== undefined) throw refused(discovery.selectedFailure)
      throw missing()
    }
    const directory = selected.entry.directory
    if (!trailingSlash && rel === 'SKILL.md') {
      let references: string[] = []
      if (options?.includeReferences === true) {
        try { references = (await collectNodeReferences(env, directory)).slice(0, MAX_NODE_SKILL_REFERENCES).map(redact) } catch { /* The catalog reports reference indexing failures. */ }
      }
      return { text: selected.text, ...(references.length > 0 ? { references } : {}) }
    }
    if (!trailingSlash) {
      const target = joinUnderCwd(directory, rel)
      const read = await readNodeFile(env, target, directory)
      if (read.kind === 'content') return { text: read.text }
      if (read.kind === 'refused' && !(read.failure.stage === 'not_regular_file' && read.failure.fileKind === 'directory')) {
        throw refused(formatNodeFileFailure(target, read.failure, redact))
      }
    }
    if (rel.split('/').length <= MAX_NODE_SKILL_REFERENCE_DEPTH && !rel.split('/').some(isIgnoredDirSeg)) {
      const refs = (await collectNodeReferences(env, directory)).slice(0, MAX_NODE_SKILL_REFERENCES)
      const expanded = expandSkillDirectoryPrefix(refs, rel)
      if (expanded !== undefined) return { text: formatExpandedSkillDirectory(redact(expanded.prefix), redact(expanded.listing)) }
    }
    throw missing()
  } catch (error) {
    if (error instanceof HelmxError) {
      if (error.code === 'not_found') invalidateNodeSkillsCache(host, { nodeId, cwd })
      throw error
    }
    throw refused(errorMessageOf(error))
  }
}

export async function readRemoteKitFile(host: NodeSkillsHostPort, nodeId: string, cwd: string, directory: string, path: string): Promise<string> {
  const rel = assertSafeSkillRelativePath(path)
  if (!host.nodeIpc.isOnline(nodeId)) throw new HelmxError('node_offline', `node '${nodeId}' is offline; cannot read companion skill kit`, 409)
  const env = host.executionEnv(nodeId, cwd)
  const target = joinUnderCwd(directory, rel)
  const read = await readNodeFile(env, target, directory, true)
  if (read.kind === 'content') return read.text
  if (read.kind === 'absent') throw new HelmxError('not_found', `companion skill kit file not found: ${host.redact(rel)}`, 404)
  const error = formatNodeFileFailure(host.redact(rel), read.failure, (s) => host.redact(s))
  if (read.failure.stage === 'outside_dir') throw new HelmxError('skill_path_escape', error, 403)
  throw new HelmxError('node_skill_read_failed', error, 502)
}

export function nodeSkillsUnavailableSection(nodeId: string | undefined, cwd: string, reason: string): { id: 'profile.node-skills-unavailable'; text: string } {
  const dir = cwd !== '' ? cwd : DEFAULT_NODE_MACHINE_SKILL_ROOTS.join(', ')
  return {
    id: 'profile.node-skills-unavailable',
    text: `<node_skills_unavailable dir="${escapeXml(dir)}" node="${escapeXml(nodeId ?? 'local')}">\n${escapeXml(reason)}\n</node_skills_unavailable>`,
  }
}
