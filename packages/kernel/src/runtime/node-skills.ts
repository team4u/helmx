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
import { isPathWithin, readFileBounded, type BoundedReadFailure } from '@helmx/env-io'

export const NODE_SKILLS_RELATIVE_DIR = '.helmx/skills'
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
  cacheTtlMs?: number
  now?: () => number
}
export type NodeSkillScan =
  | { kind: 'ok'; skills: SkillSummary[]; shadowedSkillIds?: string[] }
  | { kind: 'unavailable'; reason: string; skills?: SkillSummary[]; shadowedSkillIds?: string[] }
export interface ReadNodeSkillOptions extends NodeSkillScanOptions { includeReferences?: boolean }

interface CachedNodeSkillScan { expiresAt: number; skills: SkillSummary[]; shadowedSkillIds: string[] }
let nodeSkillsCacheByHost = new WeakMap<NodeSkillsHostPort, Map<string, CachedNodeSkillScan>>()

const errorCodeOf = (err: unknown): string => (err instanceof HelmxError ? err.code : 'unknown')
const joinUnderCwd = (cwd: string, ...segments: string[]): string => pathRulesForShape(targetPathShape(cwd)).join(cwd, ...segments)
const rootDedupKey = (realRoot: string): string => (targetPathShape(realRoot) === 'win32' ? realRoot.toLowerCase() : realRoot)
const isAbsentRootError = (error: { code: string; message: string }): boolean =>
  error.code === 'not_found' || error.code === 'not_directory' || error.message.includes('ENOTDIR') || error.message.includes('ENOENT')
const isIgnoredDirSeg = (seg: string): boolean => seg.startsWith('.') || seg === 'node_modules' || seg === '__pycache__' || seg === 'dist'

function resolveNodeSkillRoots(nodeId: string, cwd: string, options?: NodeSkillScanOptions): string[] {
  const roots: string[] = []
  if (nodeId !== 'local') roots.push(...(options?.machineRoots ?? DEFAULT_NODE_MACHINE_SKILL_ROOTS))
  if (cwd !== '') roots.push(joinUnderCwd(cwd, ...NODE_SKILLS_RELATIVE_DIR.split('/')))
  return roots
}

function buildCacheKey(nodeId: string, cwd: string, options?: NodeSkillScanOptions): string {
  const rootsKey = (options?.machineRoots ?? DEFAULT_NODE_MACHINE_SKILL_ROOTS).join('\u0001')
  const shadowedKey = options?.shadowedIds?.size ? [...options.shadowedIds].sort((a, b) => a.localeCompare(b)).join('\u0001') : ''
  return `${nodeId}\u0000${cwd}\u0000${rootsKey}\u0000${shadowedKey}`
}

function cloneAndRedactSkills(skills: readonly SkillSummary[], redact: (text: string) => string): SkillSummary[] {
  return skills.map((s) => {
    const id = redact(s.id)
    return {
      ...s, id, name: s.name !== '' ? redact(s.name) : id,
      ...(s.description ? { description: redact(s.description) } : {}),
      references: s.references.map(redact),
    }
  })
}

export function invalidateNodeSkillsCache(host?: NodeSkillsHostPort, coordinate?: { nodeId?: string; cwd?: string }): void {
  if (host === undefined) { nodeSkillsCacheByHost = new WeakMap(); return }
  const map = nodeSkillsCacheByHost.get(host)
  if (!map) return
  if (coordinate === undefined) { map.clear(); return }
  const nodeId = coordinate.nodeId ?? 'local'
  const prefix = coordinate.cwd !== undefined ? `${nodeId}\u0000${coordinate.cwd}\u0000` : `${nodeId}\u0000`
  for (const key of map.keys()) { if (key.startsWith(prefix)) map.delete(key) }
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

async function readNodeFileBounded(env: ExecutionEnv, path: string, redact: (text: string) => string, withinDir?: string) {
  const read = await readFileBounded(env, path, {
    maxBytes: MAX_NODE_SKILL_FILE_BYTES,
    ...(withinDir !== undefined ? { withinDir } : {}),
    decoder: UTF8_DECODER,
    context: BACKGROUND_CONTEXT,
  })
  return read.kind === 'refused' ? { kind: 'refused' as const, reason: formatNodeFileFailure(redact(path), read.failure, redact) } : read
}

export function formatExpandedSkillDirectory(prefix: string, listing: string): string {
  return `<skill_files prefix="${escapeXml(prefix)}">\n${listing}\n</skill_files>`
}

async function collectNodeReferences(
  env: ExecutionEnv, redact: (text: string) => string, dir: string,
  rel = '', depth = 0, state = { count: 0 },
): Promise<string[]> {
  if (state.count > MAX_NODE_SKILL_REFERENCES) return []
  const listed = await env.listDir(rel === '' ? dir : joinUnderCwd(dir, ...rel.split('/')), BACKGROUND_CONTEXT)
  if (!listed.ok) {
    if (listed.error.code === 'not_found') return []
    throw new HelmxError('node_skill_read_failed', `列出节点技能目录 ${redact(rel === '' ? dir : `${dir}/${rel}`)} 失败（${listed.error.code}）：${redact(listed.error.message)}`, 502)
  }
  const out: string[] = []
  for (const entry of listed.value) {
    if (state.count > MAX_NODE_SKILL_REFERENCES) break
    if (entry.name.startsWith('.')) continue
    const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.kind === 'directory') {
      if (depth >= MAX_NODE_SKILL_REFERENCE_DEPTH || isIgnoredDirSeg(entry.name)) continue
      out.push(...(await collectNodeReferences(env, redact, dir, relPath, depth + 1, state)))
    } else if (entry.kind === 'file' && entry.name !== 'SKILL.md') {
      if ((rel === '' && IGNORED_TOP_LEVEL_NOISE_RE.test(entry.name)) || IGNORED_BINARY_DERIVATIVE_RE.test(entry.name)) continue
      try { out.push(assertSafeSkillRelativePath(relPath)); state.count += 1 } catch { /* exclude unreadable paths */ }
    }
  }
  return depth === 0 ? out.sort() : out
}

export async function scanNodeSkills(host: NodeSkillsHostPort, nodeIdInput: string | undefined, cwd = '', options?: NodeSkillScanOptions): Promise<NodeSkillScan> {
  try {
    return await scanNodeSkillsInner(host, nodeIdInput, cwd, options)
  } catch (err) {
    return { kind: 'unavailable', reason: `发现节点技能失败（${errorCodeOf(err)}）：${host.redact(errorMessageOf(err))}` }
  }
}

async function scanNodeSkillsInner(host: NodeSkillsHostPort, nodeIdInput: string | undefined, cwd: string, options?: NodeSkillScanOptions): Promise<NodeSkillScan> {
  const nodeId = nodeIdInput ?? 'local'
  const rawRoots = resolveNodeSkillRoots(nodeId, cwd, options)
  if (rawRoots.length === 0) return { kind: 'ok', skills: [] }
  const redact = (t: string): string => host.redact(t)

  if (nodeId !== 'local') {
    try {
      if (!host.nodeIpc.isOnline(nodeId)) {
        invalidateNodeSkillsCache(host, { nodeId })
        return { kind: 'unavailable', reason: `目标节点 ${nodeId} 当前离线，未能读取其节点技能库。` }
      }
    } catch (err) {
      invalidateNodeSkillsCache(host, { nodeId })
      return { kind: 'unavailable', reason: `检查目标节点 ${nodeId} 在线状态失败（${errorCodeOf(err)}）：${redact(errorMessageOf(err))}` }
    }
  }

  const ttlMs = options?.cacheTtlMs ?? NODE_SKILLS_CACHE_TTL_MS
  const nowMs = (options?.now ?? Date.now)()
  const cacheKey = ttlMs > 0 ? buildCacheKey(nodeId, cwd, options) : undefined
  if (cacheKey !== undefined) {
    const hostCache = nodeSkillsCacheByHost.get(host)
    const cached = hostCache?.get(cacheKey)
    if (cached !== undefined) {
      if (cached.expiresAt > nowMs) {
        return {
          kind: 'ok',
          skills: cloneAndRedactSkills(cached.skills, redact),
          ...(cached.shadowedSkillIds.length > 0 ? { shadowedSkillIds: cached.shadowedSkillIds.map(redact) } : {}),
        }
      }
      hostCache!.delete(cacheKey)
    }
  }

  let env: ExecutionEnv
  try { env = host.executionEnv(nodeId, cwd) } catch (err) {
    return { kind: 'unavailable', reason: `获取节点 ${nodeId} 执行环境失败（${errorCodeOf(err)}）：${redact(errorMessageOf(err))}` }
  }

  const seenRoots = new Set<string>()
  const byId = new Map<string, SkillSummary>()
  const shadowedSkillIds = new Set<string>()
  const unavailableReasons: string[] = []

  for (const rawRoot of rawRoots) {
    let canonical: Awaited<ReturnType<ExecutionEnv['canonicalPath']>>
    try { canonical = await env.canonicalPath(rawRoot, BACKGROUND_CONTEXT) } catch (err) {
      unavailableReasons.push(`解析节点技能目录 ${rawRoot} 失败（${errorCodeOf(err)}）：${redact(errorMessageOf(err))}`)
      continue
    }
    if (!canonical.ok) {
      if (!isAbsentRootError(canonical.error)) unavailableReasons.push(`解析节点技能目录 ${rawRoot} 失败（${canonical.error.code}）：${redact(canonical.error.message)}`)
      continue
    }
    const realRoot = canonical.value
    const dedup = rootDedupKey(realRoot)
    if (seenRoots.has(dedup)) continue
    seenRoots.add(dedup)

    let listed: Awaited<ReturnType<ExecutionEnv['listDir']>>
    try { listed = await env.listDir(realRoot, BACKGROUND_CONTEXT) } catch (err) {
      unavailableReasons.push(`列出节点技能目录 ${rawRoot} 失败（${errorCodeOf(err)}）：${redact(errorMessageOf(err))}`)
      continue
    }
    if (!listed.ok) {
      if (!isAbsentRootError(listed.error)) unavailableReasons.push(`列出节点技能目录 ${rawRoot} 失败（${listed.error.code}）：${redact(listed.error.message)}`)
      continue
    }

    const candidates = listed.value.filter((e) => e.kind === 'directory' && !e.name.startsWith('.'))
    if (candidates.length > MAX_NODE_SKILLS) {
      unavailableReasons.push(`节点技能目录 ${rawRoot} 含 ${candidates.length} 个条目，超过 ${MAX_NODE_SKILLS} 上限，未纳入该目录技能。`)
      continue
    }

    const toScan: string[] = []
    for (const entry of candidates.sort((a, b) => a.name.localeCompare(b.name))) {
      try { assertSkillId(entry.name) } catch { continue }
      if (options?.shadowedIds?.has(entry.name)) { shadowedSkillIds.add(entry.name); continue }
      if (!byId.has(entry.name)) toScan.push(entry.name)
    }

    type Outcome = { kind: 'skip' } | { kind: 'ok'; rawId: string; summary: SkillSummary } | { kind: 'unavailable'; reason: string }
    const outcomes = new Array<Outcome>(toScan.length)
    let nextIdx = 0, stopRoot = false
    await Promise.all(
      Array.from({ length: Math.min(NODE_SKILL_SCAN_CONCURRENCY, toScan.length) }, async () => {
        while (!stopRoot) {
          const idx = nextIdx++
          if (idx >= toScan.length) return
          const skillName = toScan[idx]!, safeName = redact(skillName), skillDir = joinUnderCwd(realRoot, skillName)
          const md = await readNodeFileBounded(env, joinUnderCwd(skillDir, 'SKILL.md'), redact, skillDir)
          if (md.kind === 'absent') { outcomes[idx] = { kind: 'skip' }; continue }
          if (md.kind === 'refused') { outcomes[idx] = { kind: 'unavailable', reason: `节点技能 ${safeName} 读取失败：${md.reason}` }; stopRoot = true; return }
          let fm: ReturnType<typeof parseSkillFrontmatter>
          try { fm = parseSkillFrontmatter(md.text) } catch { outcomes[idx] = { kind: 'skip' }; continue }
          let references: string[]
          try { references = await collectNodeReferences(env, redact, skillDir) } catch (err) {
            if (err instanceof HelmxError) { outcomes[idx] = { kind: 'unavailable', reason: err.message }; stopRoot = true; return }
            throw err
          }
          if (references.length > MAX_NODE_SKILL_REFERENCES) {
            outcomes[idx] = { kind: 'unavailable', reason: `节点技能 ${safeName} 含 ${references.length} 个 references 文件，超过 ${MAX_NODE_SKILL_REFERENCES} 上限，未纳入该目录技能。` }
            stopRoot = true; return
          }
          outcomes[idx] = {
            kind: 'ok', rawId: skillName,
            summary: {
              id: safeName, name: fm.name !== '' ? redact(fm.name) : safeName,
              ...(fm.description !== '' ? { description: redact(fm.description) } : {}),
              references: references.map(redact), source: 'node',
            },
          }
        }
      }),
    )
    for (const o of outcomes) {
      if (!o || o.kind === 'skip') continue
      if (o.kind === 'unavailable') { unavailableReasons.push(o.reason); break }
      byId.set(o.rawId, o.summary)
    }
  }

  const skills = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
  const sortedShadowedIds = [...shadowedSkillIds].map(redact).sort((a, b) => a.localeCompare(b))
  if (unavailableReasons.length > 0) {
    return {
      kind: 'unavailable', reason: redact(unavailableReasons.join('; ')),
      ...(skills.length > 0 ? { skills } : {}),
      ...(sortedShadowedIds.length > 0 ? { shadowedSkillIds: sortedShadowedIds } : {}),
    }
  }
  if (cacheKey !== undefined) {
    let hostCache = nodeSkillsCacheByHost.get(host)
    if (!hostCache) { hostCache = new Map(); nodeSkillsCacheByHost.set(host, hostCache) }
    hostCache.set(cacheKey, { expiresAt: (options?.now ?? Date.now)() + ttlMs, skills: cloneAndRedactSkills(skills, redact), shadowedSkillIds: sortedShadowedIds })
  }
  return { kind: 'ok', skills, ...(sortedShadowedIds.length > 0 ? { shadowedSkillIds: sortedShadowedIds } : {}) }
}

export async function readNodeSkillFileWithMeta(
  host: NodeSkillsHostPort, nodeIdInput: string | undefined, cwd: string, skillId: string, path: string, options?: ReadNodeSkillOptions,
): Promise<{ text: string; references?: string[] }> {
  try {
    return await readNodeSkillFileInner(host, nodeIdInput, cwd, skillId, path, options)
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') invalidateNodeSkillsCache(host, { nodeId: nodeIdInput ?? 'local', cwd })
    if (err instanceof HelmxError) throw err
    const safeSkillId = host.redact(skillId)
    throw new HelmxError('node_skill_read_failed', `reading node skill '${safeSkillId}' on node '${nodeIdInput ?? 'local'}' failed unexpectedly (${errorCodeOf(err)}): ${host.redact(errorMessageOf(err))}`, 502, { skillId: safeSkillId })
  }
}

export async function readNodeSkillFile(
  host: NodeSkillsHostPort, nodeIdInput: string | undefined, cwd: string, skillId: string, path: string, options?: NodeSkillScanOptions,
): Promise<string> {
  return (await readNodeSkillFileWithMeta(host, nodeIdInput, cwd, skillId, path, options)).text
}

async function readNodeSkillFileInner(
  host: NodeSkillsHostPort, nodeIdInput: string | undefined, cwd: string, skillId: string, path: string, options?: ReadNodeSkillOptions,
): Promise<{ text: string; references?: string[] }> {
  const redact = (t: string): string => host.redact(t)
  const safeSkillId = redact(skillId), safePath = redact(path)
  try { assertSkillId(skillId) } catch (err) {
    throw new HelmxError('validation_error', `Invalid skill id: ${redact(errorMessageOf(err))}`, 400, { skillId: safeSkillId })
  }
  const hasTrailingSlash = path.endsWith('/')
  let rel: string
  try { rel = assertSafeSkillRelativePath(hasTrailingSlash ? path.slice(0, -1) : path) } catch (err) {
    throw new HelmxError('validation_error', `Invalid skill-relative path: ${redact(errorMessageOf(err))}`, 400, { skillId: safeSkillId, path: safePath })
  }
  const safeRel = redact(rel), nodeId = nodeIdInput ?? 'local'
  const rawRoots = resolveNodeSkillRoots(nodeId, cwd, options)
  if (rawRoots.length === 0) throw new HelmxError('not_found', `skill does not exist: ${safeSkillId}`, 404, { skillId: safeSkillId })

  if (nodeId !== 'local') {
    try {
      if (!host.nodeIpc.isOnline(nodeId)) {
        throw new HelmxError('node_offline', `node '${nodeId}' is offline; cannot read node skill '${safeSkillId}' (refusing to fall back to Hub skills)`, 409, { nodeId, skillId: safeSkillId })
      }
    } catch (err) {
      if (err instanceof HelmxError) throw err
      throw new HelmxError('node_offline', `checking node '${nodeId}' online state failed (${errorCodeOf(err)}): ${redact(errorMessageOf(err))}`, 409, { nodeId, skillId: safeSkillId })
    }
  }

  let env: ExecutionEnv
  try { env = host.executionEnv(nodeId, cwd) } catch (err) {
    throw new HelmxError('node_skill_read_failed', `acquiring execution env for node '${nodeId}' failed (${errorCodeOf(err)}): ${redact(errorMessageOf(err))}`, 502, { nodeId, skillId: safeSkillId })
  }

  const readFail = (msg: string, extra?: Record<string, unknown>) =>
    new HelmxError('node_skill_read_failed', msg, 502, { nodeId, skillId: safeSkillId, ...extra })

  const seenRoots = new Set<string>()
  for (const rawRoot of rawRoots) {
    const canonical = await env.canonicalPath(rawRoot, BACKGROUND_CONTEXT)
    if (!canonical.ok) {
      if (isAbsentRootError(canonical.error)) continue
      throw readFail(`resolving node skill root '${redact(rawRoot)}' failed (${canonical.error.code}): ${redact(canonical.error.message)}`)
    }
    const realRoot = canonical.value, dedup = rootDedupKey(realRoot)
    if (seenRoots.has(dedup)) continue
    seenRoots.add(dedup)

    const skillDir = joinUnderCwd(realRoot, skillId)
    const dirInfoR = await env.fileInfo(skillDir, BACKGROUND_CONTEXT)
    if (!dirInfoR.ok) {
      if (isAbsentRootError(dirInfoR.error)) continue
      throw readFail(`inspecting node skill '${safeSkillId}' on node '${nodeId}' failed (${dirInfoR.error.code}): ${redact(dirInfoR.error.message)}`)
    }
    if (dirInfoR.value.kind === 'symlink') throw readFail(`reading node skill '${safeSkillId}' on node '${nodeId}' failed: skill directory is a symlink`)
    if (dirInfoR.value.kind !== 'directory') continue

    const skillRealR = await env.canonicalPath(skillDir, BACKGROUND_CONTEXT)
    if (!skillRealR.ok) {
      if (isAbsentRootError(skillRealR.error)) continue
      throw readFail(`resolving node skill '${safeSkillId}' on node '${nodeId}' failed (${skillRealR.error.code}): ${redact(skillRealR.error.message)}`)
    }
    const skillReal = skillRealR.value
    if (!isPathWithin(skillReal, realRoot)) throw readFail(`reading node skill '${safeSkillId}' on node '${nodeId}' failed: skill directory resolves outside skills root`)

    const mdRead = await readNodeFileBounded(env, joinUnderCwd(skillReal, 'SKILL.md'), redact, skillReal)
    if (mdRead.kind === 'absent') continue
    if (mdRead.kind === 'refused') throw readFail(`reading node skill '${safeSkillId}' (SKILL.md) on node '${nodeId}' failed: ${mdRead.reason}`, { path: 'SKILL.md' })
    try { parseSkillFrontmatter(mdRead.text) } catch { continue }

    if (!hasTrailingSlash && rel === 'SKILL.md') {
      if (options?.includeReferences === true) {
        let refs: string[] = []
        try { refs = await collectNodeReferences(env, redact, skillReal) } catch { refs = [] }
        const safeRefs = refs.slice(0, MAX_NODE_SKILL_REFERENCES).map(redact)
        return { text: mdRead.text, ...(safeRefs.length > 0 ? { references: safeRefs } : {}) }
      }
      return { text: mdRead.text }
    }

    if (hasTrailingSlash) {
      const expanded = await expandNodeSkillDirectory(env, redact, nodeId, skillReal, safeSkillId, rel, safeRel)
      if (expanded !== undefined) return expanded
      throw new HelmxError('not_found', `skill directory not found: ${safeSkillId}/${safeRel}`, 404, { skillId: safeSkillId, path: safeRel })
    }

    const target = joinUnderCwd(skillReal, ...rel.split('/'))
    const read = await readFileBounded(env, target, { maxBytes: MAX_NODE_SKILL_FILE_BYTES, withinDir: skillReal, decoder: UTF8_DECODER, context: BACKGROUND_CONTEXT })
    if (read.kind === 'content') return { text: read.text }
    const isDirRefusal = read.kind === 'refused' && read.failure.stage === 'not_regular_file' && read.failure.fileKind === 'directory'
    if (read.kind === 'refused' && !isDirRefusal) {
      throw readFail(`reading node skill '${safeSkillId}' (${safeRel}) on node '${nodeId}' failed: ${formatNodeFileFailure(redact(target), read.failure, redact)}`, { path: safeRel })
    }
    const expanded = await expandNodeSkillDirectory(env, redact, nodeId, skillReal, safeSkillId, rel, safeRel)
    if (expanded !== undefined) return expanded
    if (read.kind === 'refused') {
      throw readFail(`reading node skill '${safeSkillId}' (${safeRel}) on node '${nodeId}' failed: ${formatNodeFileFailure(redact(target), read.failure, redact)}`, { path: safeRel })
    }
    throw new HelmxError('not_found', `skill does not exist: ${safeSkillId}`, 404, { skillId: safeSkillId, path: safeRel })
  }

  throw new HelmxError('not_found', `skill does not exist: ${safeSkillId}`, 404, { skillId: safeSkillId, path: safeRel })
}

async function expandNodeSkillDirectory(
  env: ExecutionEnv, redact: (text: string) => string, nodeId: string,
  skillReal: string, safeSkillId: string, rel: string, safeRel: string,
): Promise<{ text: string } | undefined> {
  const segments = rel.split('/')
  if (segments.length > MAX_NODE_SKILL_REFERENCE_DEPTH || segments.some(isIgnoredDirSeg)) return undefined
  const readFail = (msg: string) => new HelmxError('node_skill_read_failed', msg, 502, { nodeId, skillId: safeSkillId, path: safeRel })
  let cur = skillReal
  for (const seg of segments) {
    cur = joinUnderCwd(cur, seg)
    const infoR = await env.fileInfo(cur, BACKGROUND_CONTEXT)
    if (!infoR.ok) {
      if (isAbsentRootError(infoR.error)) return undefined
      throw readFail(`inspecting node skill directory '${safeSkillId}' (${safeRel}) on node '${nodeId}' failed (${infoR.error.code}): ${redact(infoR.error.message)}`)
    }
    if (infoR.value.kind === 'symlink') throw readFail(`reading node skill '${safeSkillId}' (${safeRel}) on node '${nodeId}' failed: refusing to follow symlink directory`)
    if (infoR.value.kind !== 'directory') return undefined
  }
  const targetRealR = await env.canonicalPath(cur, BACKGROUND_CONTEXT)
  if (!targetRealR.ok) {
    if (isAbsentRootError(targetRealR.error)) return undefined
    throw readFail(`resolving node skill directory '${safeSkillId}' (${safeRel}) on node '${nodeId}' failed (${targetRealR.error.code}): ${redact(targetRealR.error.message)}`)
  }
  if (!isPathWithin(targetRealR.value, skillReal)) throw readFail(`reading node skill '${safeSkillId}' (${safeRel}) on node '${nodeId}' failed: directory resolves outside skill directory`)
  const refs = (await collectNodeReferences(env, redact, skillReal, rel, segments.length)).sort().slice(0, MAX_NODE_SKILL_REFERENCES)
  const expanded = expandSkillDirectoryPrefix(refs, rel)
  return expanded ? { text: formatExpandedSkillDirectory(redact(expanded.prefix), redact(expanded.listing)) } : undefined
}

export function nodeSkillsUnavailableSection(nodeId: string | undefined, cwd: string, reason: string): { id: 'profile.node-skills-unavailable'; text: string } {
  const dir = cwd !== '' ? joinUnderCwd(cwd, ...NODE_SKILLS_RELATIVE_DIR.split('/')) : DEFAULT_NODE_MACHINE_SKILL_ROOTS.join(', ')
  return {
    id: 'profile.node-skills-unavailable',
    text: `<node_skills_unavailable dir="${escapeXml(dir)}" node="${escapeXml(nodeId ?? 'local')}">\n${escapeXml(reason)}\n</node_skills_unavailable>`,
  }
}
