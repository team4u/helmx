import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  HelmxError,
  assertSafeSkillRelativePath,
  assertSkillId,
  isAbsoluteTargetPath,
  errorMessageOf,
  escapeXml,
  expandSkillDirectoryPrefix,
  parseSkillFrontmatter,
  pathRulesForShape,
  targetPathShape,
  type SkillOrigin,
  type SkillScanIssue,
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

const UTF8_DECODER = new TextDecoder('utf-8')
const IGNORED_TOP_LEVEL_NOISE_RE = /^(?:license|notice)(?:\.(?:txt|md))?$/i
const IGNORED_BINARY_DERIVATIVE_RE = /\.gz$/i

export interface NodeSkillsHostPort {
  executionEnv(nodeId: string, cwd: string): ExecutionEnv
  redact(text: string): string
  isNodeOnline(nodeId: string): boolean
}
export interface NodeSkillScanOptions {
  hubDataRoot?: string
  skillId?: string
  restrictToCwd?: boolean
}
interface SkillRoot { path: string; sourceRoot?: string; boundary?: string; requireCanonical?: boolean }
export interface NodeSkillEntry { directory: string; summary: SkillSummary; text?: string }
export type NodeScanItem = NodeSkillEntry | SkillScanIssue | { reuseHubData: SkillRoot & { realRoot: string; kind: 'project' | 'machine' } }
interface NodeDiscovery { items: NodeScanItem[]; roots: string[] }
const context = BACKGROUND_CONTEXT
const joinUnderCwd = (cwd: string, ...segments: string[]): string => pathRulesForShape(targetPathShape(cwd)).join(cwd, ...segments)
const pathKey = (path: string): string => targetPathShape(path) === 'win32' ? path.toLowerCase() : path
const isAbsent = (error: { code: string; message: string }): boolean =>
  error.code === 'not_found' || error.code === 'not_directory' || /\b(?:ENOENT|ENOTDIR|ELOOP)\b/.test(error.message)
const isIgnoredDirSeg = (seg: string): boolean => seg.startsWith('.') || seg === 'node_modules' || seg === '__pycache__' || seg === 'dist'
const compareNames = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

function emptyDiscovery(): NodeDiscovery { return { items: [], roots: [] } }

export function redactSkillSummary(s: SkillSummary, redact: (text: string) => string): SkillSummary {
  const origin = (o: SkillOrigin): SkillOrigin => ({
    ...o, nodeId: redact(o.nodeId), path: redact(o.path),
    ...(o.resolvedDirectory !== undefined ? { resolvedDirectory: redact(o.resolvedDirectory) } : {}),
    ...(o.owner !== undefined ? { owner: redact(o.owner) } : {}),
  })
  return {
    ...s, id: redact(s.id), name: redact(s.name), references: s.references.map(redact),
    ...(s.description !== undefined ? { description: redact(s.description) } : {}),
    ...(s.sourceRoot !== undefined ? { sourceRoot: redact(s.sourceRoot) } : {}),
    ...(s.managedByPlugin !== undefined ? { managedByPlugin: redact(s.managedByPlugin) } : {}),
    ...(s.origin !== undefined ? { origin: origin(s.origin) } : {}),
    ...(s.shadowed !== undefined ? { shadowed: s.shadowed.map(origin) } : {}),
  }
}

const nodeIssue = (message: string, skillId?: string, code = 'node_skill_read_failed', status = 502): SkillScanIssue => ({
  message, error: { code, status }, ...(skillId !== undefined ? { skillId } : {}),
})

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

async function projectRoots(env: ExecutionEnv, cwd: string, restricted: boolean, issues: SkillScanIssue[]): Promise<SkillRoot[]> {
  if (cwd === '') return []
  const real = await env.canonicalPath(cwd, context)
  if (!real.ok) {
    if (!isAbsent(real.error)) issues.push(nodeIssue(`无法解析会话工作目录（${real.error.code}）：${real.error.message}`))
    return []
  }
  if (restricted) {
    return PROJECT_SKILL_ROOTS.map((root) => ({ path: joinUnderCwd(real.value, root), sourceRoot: joinUnderCwd(cwd, root), boundary: real.value }))
  }
  const rules = pathRulesForShape(targetPathShape(real.value))
  const dirs = [rules.normalize(real.value)]
  let end = 0
  for (let dir = dirs[0]!; ; ) {
    const marker = await env.fileInfo(rules.join(dir, '.git'), context)
    if (!marker.ok && !isAbsent(marker.error)) {
      issues.push(nodeIssue(`无法检查 ${rules.join(dir, '.git')}（${marker.error.code}）：${marker.error.message}`))
      break
    }
    if (marker.ok && (marker.value.kind === 'directory' || marker.value.kind === 'file')) { end = dirs.length - 1; break }
    const parent = rules.dirname(dir)
    if (parent === dir) break
    dirs.push(parent)
    dir = parent
  }
  return dirs.slice(0, end + 1).flatMap((dir) => PROJECT_SKILL_ROOTS.map((root) => ({
    path: rules.join(dir, root), ...(dir === real.value ? { sourceRoot: joinUnderCwd(cwd, root) } : {}),
  })))
}

async function machineRoots(env: ExecutionEnv, restricted: boolean, issues: SkillScanIssue[]): Promise<SkillRoot[]> {
  const home = await env.canonicalPath('~', context)
  if (!home.ok) {
    if (!isAbsent(home.error)) issues.push(nodeIssue(`无法解析目标节点主目录（${home.error.code}）：${home.error.message}`))
    return []
  }
  // The two machine libraries are intentional catalog roots. In a restricted scope their roots cannot redirect.
  return DEFAULT_NODE_MACHINE_SKILL_ROOTS.map((sourceRoot) => ({
    path: joinUnderCwd(home.value, sourceRoot.slice(2)), sourceRoot, requireCanonical: restricted,
  }))
}

async function listCanonicalDir(env: ExecutionEnv, path: string) {
  const entries = await env.listDir(path, context)
  if (!entries.ok) {
    if (isAbsent(entries.error)) return []
    throw new Error(`列出节点技能目录 ${path} 失败（${entries.error.code}）：${entries.error.message}`)
  }
  const after = await env.canonicalPath(path, context)
  if (!after.ok || !sameCanonicalPath(after.value, path)) throw new Error(`节点技能目录 ${path} 在读取期间发生变化${!after.ok ? `（${after.error.code}）：${after.error.message}` : ''}`)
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

async function discover(env: ExecutionEnv, nodeId: string, cwd: string, options?: NodeSkillScanOptions): Promise<NodeDiscovery> {
  const result = emptyDiscovery()
  const restricted = options?.restrictToCwd === true
  const projectIssues: SkillScanIssue[] = [], machineIssues: SkillScanIssue[] = []
  const [project, machine] = await Promise.all([
    projectRoots(env, cwd, restricted, projectIssues),
    nodeId === 'local' ? [] : machineRoots(env, restricted, machineIssues),
  ])
  const seen = new Set<string>()
  for (const [kind, roots, issues] of [['project', project, projectIssues], ['machine', machine, machineIssues]] as const) {
    for (const root of roots) {
      const canonical = await env.canonicalPath(root.path, context)
      const sourceRoot = root.sourceRoot ?? root.path
      if (!canonical.ok) {
        if (!isAbsent(canonical.error)) result.items.push(nodeIssue(`解析节点技能目录 ${sourceRoot} 失败（${canonical.error.code}）：${canonical.error.message}`))
        else if (/\bELOOP\b/.test(canonical.error.message)) result.items.push({ message: `节点技能目录 ${sourceRoot} 的符号链接存在循环` })
        continue
      }
      const realRoot = canonical.value
      if (root.requireCanonical === true && !sameCanonicalPath(realRoot, root.path)) continue
      if (root.boundary !== undefined && !isPathWithin(realRoot, root.boundary)) continue
      const boundary = root.requireCanonical === true ? realRoot : root.boundary
      if (seen.has(pathKey(realRoot))) continue
      seen.add(pathKey(realRoot))
      result.roots.push(realRoot)
      if (nodeId === 'local' && options?.hubDataRoot !== undefined && sameCanonicalPath(realRoot, options.hubDataRoot)) {
        result.items.push({ reuseHubData: { ...root, realRoot, kind } })
        continue
      }
      let entries: Awaited<ReturnType<typeof listCanonicalDir>>
      try { entries = await listCanonicalDir(env, realRoot) } catch (error) { result.items.push(nodeIssue(errorMessageOf(error))); continue }
      const candidates = entries.filter(({ kind }) => kind === 'directory' || kind === 'symlink')
      if (candidates.length > MAX_NODE_SKILLS) {
        result.items.push(nodeIssue(`节点技能目录 ${sourceRoot} 含 ${candidates.length} 个条目，超过 ${MAX_NODE_SKILLS} 上限，未纳入该目录技能。`))
        continue
      }
      for (let start = 0; start < candidates.length; start += NODE_SKILL_SCAN_CONCURRENCY) {
        const batch = candidates.slice(start, start + NODE_SKILL_SCAN_CONCURRENCY)
        const items = await Promise.all(batch.map(async ({ name: id, kind: entryKind }): Promise<NodeSkillEntry | SkillScanIssue | undefined> => {
          try { assertSkillId(id) } catch { return undefined }
          const path = joinUnderCwd(sourceRoot, id)
          let directory: string | undefined
          let md: Awaited<ReturnType<typeof readNodeFile>>
          const issue = (message: string, error?: unknown): SkillScanIssue => ({
            ...nodeIssue(message, id, error instanceof HelmxError ? error.code : undefined, error instanceof HelmxError ? error.status : undefined),
            location: { nodeId, ...(directory !== undefined ? { directory } : {}) },
          })
          try {
            const real = await env.canonicalPath(joinUnderCwd(realRoot, id), context)
            if (!real.ok) {
              if (!isAbsent(real.error)) return issue(`解析节点技能 ${path} 失败（${real.error.code}）：${real.error.message}`)
              return entryKind === 'symlink' ? { skillId: id, message: `节点技能 ${path} 的符号链接无法解析` } : undefined
            }
            directory = real.value
            if (boundary !== undefined && !isPathWithin(directory, boundary)) return undefined
            if (entryKind === 'symlink') {
              const info = await env.fileInfo(directory, context)
              if (!info.ok) return isAbsent(info.error) ? undefined : issue(`检查节点技能 ${path} 失败（${info.error.code}）：${info.error.message}`)
              if (info.value.kind !== 'directory') return undefined
            }
            md = await readNodeFile(env, joinUnderCwd(directory, 'SKILL.md'), directory)
          } catch (err) { return issue(`读取节点技能 ${path} 失败：${errorMessageOf(err)}`, err) }
          if (md.kind === 'absent') return undefined
          if (md.kind === 'refused') {
            const { failure } = md
            const message = `节点技能 ${id} 读取失败：${formatNodeFileFailure(joinUnderCwd(directory, 'SKILL.md'), failure, (s) => s)}`
            if (failure.stage === 'not_regular_file' || failure.stage === 'binary_file' ||
              ((failure.stage === 'canonical' || failure.stage === 'open') && isAbsent(failure))) return { skillId: id, message }
            return issue(message)
          }
          let frontmatter: ReturnType<typeof parseSkillFrontmatter>
          try { frontmatter = parseSkillFrontmatter(md.text) } catch (err) {
            return { skillId: id, message: `节点技能 ${path} 的 SKILL.md 无效：${errorMessageOf(err)}` }
          }
          return { directory, ...(id === options?.skillId ? { text: md.text } : {}), summary: {
            id, name: frontmatter.name || id, references: [], source: 'node', sourceRoot,
            origin: {
              kind, nodeId, path,
              ...(!sameCanonicalPath(joinUnderCwd(realRoot, id), directory) || (isAbsoluteTargetPath(sourceRoot) && !sameCanonicalPath(sourceRoot, realRoot)) ? { resolvedDirectory: directory } : {}),
            },
            ...(frontmatter.description !== '' ? { description: frontmatter.description } : {}),
            ...(frontmatter.disableModelInvocation !== undefined ? { disableModelInvocation: frontmatter.disableModelInvocation } : {}),
          } }
        }))
        for (const item of items) if (item !== undefined) result.items.push(item)
      }
    }
    result.items.push(...issues)
  }
  return result
}

export async function scanNodeSkillEntries(host: NodeSkillsHostPort, nodeId: string, cwd: string, options?: NodeSkillScanOptions): Promise<NodeDiscovery> {
  if (nodeId === 'local' && cwd === '') return emptyDiscovery()
  try {
    if (nodeId !== 'local' && !host.isNodeOnline(nodeId)) {
      return { items: [nodeIssue(`目标节点 ${nodeId} 当前离线，未能读取其节点技能库。`, undefined, 'node_offline', 409)], roots: [] }
    }
    return await discover(host.executionEnv(nodeId, cwd), nodeId, cwd, options)
  } catch (error) {
    const code = error instanceof HelmxError ? error.code : 'node_skill_read_failed'
    return { ...emptyDiscovery(), items: [nodeIssue(`发现节点技能失败（${code}）：${errorMessageOf(error)}`, undefined, code, error instanceof HelmxError ? error.status : 502)] }
  }
}

export async function listNodeSkillReferences(host: NodeSkillsHostPort, nodeId: string, cwd: string, entry: NodeSkillEntry) {
  const references = await collectNodeReferences(host.executionEnv(nodeId, cwd), entry.directory)
  return { references: references.slice(0, MAX_NODE_SKILL_REFERENCES), truncated: references.length > MAX_NODE_SKILL_REFERENCES }
}

export async function readSelectedNodeSkill(
  host: NodeSkillsHostPort, nodeId: string, cwd: string, selected: NodeSkillEntry, path: string, includeReferences = false,
): Promise<{ text: string; references?: string[] }> {
  const { directory, summary: { id } } = selected
  const redact = (s: string) => host.redact(s)
  const details = { nodeId, skillId: redact(id), path: redact(path) }
  const trailingSlash = path.endsWith('/')
  const rel = assertSafeSkillRelativePath(trailingSlash ? path.slice(0, -1) : path)
  const refused = (msg: string) => new HelmxError('node_skill_read_failed', redact(msg), 502, details)
  try {
    if (!trailingSlash && rel === 'SKILL.md' && selected.text !== undefined) {
      let references: string[] = []
      if (includeReferences) {
        try { references = (await listNodeSkillReferences(host, nodeId, cwd, selected)).references.map(redact) } catch { /* The catalog reports reference indexing failures. */ }
      }
      return { text: selected.text, ...(references.length > 0 ? { references } : {}) }
    }
    if (!trailingSlash) {
      const target = joinUnderCwd(directory, rel)
      const read = await readNodeFile(host.executionEnv(nodeId, cwd), target, directory)
      if (read.kind === 'content') return { text: read.text }
      if (read.kind === 'refused' && !(read.failure.stage === 'not_regular_file' && read.failure.fileKind === 'directory')) {
        throw refused(formatNodeFileFailure(target, read.failure, redact))
      }
    }
    const parts = rel.split('/')
    if (parts.length <= MAX_NODE_SKILL_REFERENCE_DEPTH && !parts.some(isIgnoredDirSeg)) {
      const { references } = await listNodeSkillReferences(host, nodeId, cwd, selected)
      const expanded = expandSkillDirectoryPrefix(references, rel)
      if (expanded !== undefined) return { text: formatExpandedSkillDirectory(redact(expanded.prefix), redact(expanded.listing)) }
    }
    throw new HelmxError('not_found', `skill file not found: ${details.skillId}/${details.path}`, 404, details)
  } catch (error) {
    if (error instanceof HelmxError) throw error
    throw refused(errorMessageOf(error))
  }
}

export async function readRemoteSkillSourceFile(host: NodeSkillsHostPort, nodeId: string, cwd: string, directory: string, path: string): Promise<string> {
  const rel = assertSafeSkillRelativePath(path)
  if (!host.isNodeOnline(nodeId)) throw new HelmxError('node_offline', `node '${nodeId}' is offline; cannot read skill source`, 409)
  const env = host.executionEnv(nodeId, cwd)
  const target = joinUnderCwd(directory, rel)
  const read = await readNodeFile(env, target, directory, true)
  if (read.kind === 'content') return read.text
  if (read.kind === 'absent') throw new HelmxError('not_found', `skill source file not found: ${host.redact(rel)}`, 404)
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
