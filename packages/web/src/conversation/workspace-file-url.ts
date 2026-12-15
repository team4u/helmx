/** Workspace & node file link / image URL parser (pure functions, zero React/DOM deps). */
import { normalizeTargetPath, pathRulesForShape, targetPathShape } from '@helmx/protocol/browser'

export type WorkspaceFileResolveScope = 'workspace' | 'node'
export interface WorkspaceFileRef { path: string; startLine?: number; endLine?: number }
export interface WorkspaceConversationNode { readonly id: number; readonly nodeId: string; readonly cwd: string; readonly parentConversationId?: number }
export interface ResolvedWorkspaceFileTarget extends WorkspaceFileRef { conversationId: number }

const EMPTY_WORKSPACE_NODES: ReadonlyArray<WorkspaceConversationNode> = Object.freeze([])
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/
const WINDOWS_DRIVE_OR_UNC_RAW_RE = /^(?:[A-Za-z]:(?:[\\/]|%5[Cc])|\\\\|%5[Cc]%5[Cc])/
const BARE_LOCALHOST_RE = /^localhost(?::\d+)?$/i
const BARE_IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/
const BARE_WEB_TLD_RE = /\.(?:com|org|net|io|dev|app|ai|cn|edu|gov|co|me|xyz|info|biz)(?::\d+)?$/i
const LINE_FRAGMENT_RE = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i
const TRAILING_COLON_LINE_RE = /:(\d{1,7})(?::\d{1,5})?(?:-(\d{1,7})(?::\d{1,5})?)?$/

const isWinDriveOrUnc = (raw: string): boolean => WINDOWS_DRIVE_OR_UNC_RAW_RE.test(raw)
const isTildePath = (raw: string): boolean => raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
export const isOutsideCwdPath = (path: string): boolean => {
  const t = path.trim()
  return isTildePath(t) || t.startsWith('/') || isWinDriveOrUnc(t)
}

function unwrapAngleBracketDestination(raw: string): string {
  const t = raw.trim()
  if (t.length >= 2 && t.startsWith('<') && t.endsWith('>')) return t.slice(1, -1).trim()
  if (t.length >= 6 && t.slice(0, 3).toLowerCase() === '%3c' && t.slice(-3).toLowerCase() === '%3e') return t.slice(3, -3).trim()
  return t
}

export function isDisallowedFileUrl(raw: string | undefined): boolean {
  if (typeof raw !== 'string') return false
  const t = unwrapAngleBracketDestination(raw)
  return t.toLowerCase().startsWith('file:') || isWinDriveOrUnc(t)
}

function parseLineRangeNums(startStr?: string, endStr?: string): { startLine?: number; endLine?: number } {
  if (!startStr) return {}
  const startLine = Number(startStr)
  if (!Number.isSafeInteger(startLine) || startLine <= 0) return {}
  if (!endStr) return { startLine }
  const endLine = Number(endStr)
  return Number.isSafeInteger(endLine) && endLine >= startLine ? { startLine, endLine } : { startLine }
}

function withLineRange(path: string, suffix: { startLine?: number; endLine?: number } | null, fragment: string): WorkspaceFileRef {
  const fragMatch = fragment !== '' ? LINE_FRAGMENT_RE.exec(fragment) : null
  const frag = fragMatch ? parseLineRangeNums(fragMatch[1], fragMatch[2]) : {}
  const range = frag.startLine !== undefined ? frag : suffix
  if (range?.startLine === undefined) return { path }
  return { path, startLine: range.startLine, ...(range.endLine !== undefined ? { endLine: range.endLine } : {}) }
}

function splitTrailingLineSuffix(raw: string): { path: string; startLine?: number; endLine?: number } | null {
  const match = TRAILING_COLON_LINE_RE.exec(raw)
  if (match === null || match.index === 0) return null
  const path = raw.slice(0, match.index)
  if (path === '' || !/[./\\]/.test(path)) return null
  const range = parseLineRangeNums(match[1], match[2])
  return range.startLine !== undefined ? { path, ...range } : null
}

function isInvalidNormalizedRel(norm: string): boolean {
  return norm === '' || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/') || norm.endsWith('/')
}

function relativizeInsideCwd(candidatePath: string, conversationCwd: string | undefined, allowRootCwd: boolean): string | null {
  const trimmedCwd = conversationCwd?.trim() ?? ''
  if (trimmedCwd === '' || candidatePath === '' || candidatePath.includes('\0')) return null
  const cwdShape = targetPathShape(trimmedCwd)
  if (cwdShape === 'win32') {
    const normCwdR = normalizeTargetPath(trimmedCwd, 'win32')
    const normFileR = normalizeTargetPath(candidatePath, 'win32')
    if (!normCwdR.ok || !normFileR.ok) return null
    const nc = normCwdR.path
    const base = /^[A-Za-z]:\\$/.test(nc) || nc === '\\' || (nc.endsWith('\\') && pathRulesForShape('win32').dirname(nc) === nc)
      ? nc
      : nc.replace(/\\+$/, '')
    if (!allowRootCwd && base.endsWith('\\')) return null
    const prefix = base.endsWith('\\') ? base : `${base}\\`
    if (!normFileR.path.toLowerCase().startsWith(prefix.toLowerCase())) return null
    const rel = normFileR.path.slice(prefix.length)
    return rel === '' || rel.endsWith('\\') ? null : rel.replace(/\\/g, '/')
  }
  if (cwdShape !== 'posix' || targetPathShape(candidatePath) !== 'posix') return null
  const posix = pathRulesForShape('posix')
  const normCwd = posix.normalize(trimmedCwd)
  const normFile = posix.normalize(candidatePath)
  const base = normCwd === '/' ? '/' : normCwd.replace(/\/+$/, '')
  if (!allowRootCwd && base === '/') return null
  const prefix = base === '/' ? '/' : `${base}/`
  if (!normFile.startsWith(prefix)) return null
  const rel = normFile.slice(prefix.length)
  return rel === '' || rel === '.' || rel.endsWith('/') ? null : rel
}

function normalizeAbsoluteNodePath(candidatePath: string): string | null {
  if (candidatePath === '' || candidatePath.includes('\0') || candidatePath.includes('?')) return null
  const shape = targetPathShape(candidatePath)
  if (shape === 'win32') {
    const r = normalizeTargetPath(candidatePath, 'win32')
    return r.ok && !/^[A-Za-z]:\\$/.test(r.path) && r.path !== '\\' && !r.path.endsWith('\\') ? r.path : null
  }
  if (shape === 'posix') {
    const norm = pathRulesForShape('posix').normalize(candidatePath)
    return norm !== '' && norm !== '/' && !norm.endsWith('/') ? norm : null
  }
  return null
}

function safeDecodeURIComponent(raw: string): string | null {
  try { return decodeURIComponent(raw) } catch { return null }
}

function normalizeTildeNodePath(rawBeforeHash: string): { path: string; startLine?: number; endLine?: number } | null {
  if (!isTildePath(rawBeforeHash) || rawBeforeHash === '~' || rawBeforeHash.includes('?')) return null
  const decoded = safeDecodeURIComponent(rawBeforeHash)
  if (decoded === null || decoded.includes('\0') || decoded.includes('?')) return null
  const suffix = splitTrailingLineSuffix(decoded)
  const pathOnly = suffix?.path ?? decoded
  if (pathOnly === '~' || (!pathOnly.startsWith('~/') && !pathOnly.startsWith('~\\'))) return null
  const rest = pathOnly.slice(2).replace(/\\/g, '/')
  if (rest === '' || rest.endsWith('/')) return null
  const normRest = pathRulesForShape('posix').normalize(rest)
  if (isInvalidNormalizedRel(normRest)) return null
  return { path: `~/${normRest}`, ...(suffix ? { startLine: suffix.startLine, ...(suffix.endLine !== undefined ? { endLine: suffix.endLine } : {}) } : {}) }
}

function parseFileSchemeRef(beforeHash: string, conversationCwd: string | undefined, scope: WorkspaceFileResolveScope) {
  if (!beforeHash.toLowerCase().startsWith('file://') || beforeHash.includes('?')) return null
  let url: URL
  try { url = new URL(beforeHash) } catch { return null }
  if (url.protocol !== 'file:' || url.search !== '' || (url.hostname !== '' && url.hostname.toLowerCase() !== 'localhost')) return null
  const decodedPath = safeDecodeURIComponent(url.pathname)
  if (!decodedPath || decodedPath.includes('\0')) return null
  const candidate = /^\/[A-Za-z]:(?:[\\/]|$)/.test(decodedPath) ? decodedPath.slice(1) : decodedPath
  const suffix = splitTrailingLineSuffix(candidate)
  const rawAbs = suffix?.path ?? candidate
  const resolved = relativizeInsideCwd(rawAbs, conversationCwd, true) ?? (scope === 'node' ? normalizeAbsoluteNodePath(rawAbs) : null)
  return resolved === null ? null : { path: resolved, ...(suffix ? { startLine: suffix.startLine, ...(suffix.endLine !== undefined ? { endLine: suffix.endLine } : {}) } : {}) }
}

function resolveRelativeAgainstNodeBaseDir(decodedRel: string, baseDir: string, conversationCwd: string | undefined): string | null {
  const trimmedBase = baseDir.trim()
  if (isTildePath(trimmedBase)) {
    const restBase = trimmedBase === '~' ? '' : trimmedBase.slice(2).replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
    const normRest = pathRulesForShape('posix').normalize(restBase === '' ? decodedRel : `${restBase}/${decodedRel}`)
    return isInvalidNormalizedRel(normRest) ? null : `~/${normRest}`
  }
  const shape = targetPathShape(trimmedBase)
  if (shape === 'win32') {
    const normBaseR = normalizeTargetPath(trimmedBase, 'win32')
    if (!normBaseR.ok) return null
    const joined = pathRulesForShape('win32').normalize(`${normBaseR.path.replace(/\\+$/, '')}\\${decodedRel.replace(/\//g, '\\')}`)
    if (/^[A-Za-z]:\\$/.test(joined) || joined === '\\' || joined.endsWith('\\')) return null
    return relativizeInsideCwd(joined, conversationCwd, false) ?? joined
  }
  if (shape === 'posix') {
    const joined = pathRulesForShape('posix').normalize(`${trimmedBase === '/' ? '' : trimmedBase.replace(/\/+$/, '')}/${decodedRel}`)
    if (joined === '' || joined === '/' || joined.endsWith('/')) return null
    return relativizeInsideCwd(joined, conversationCwd, false) ?? joined
  }
  return null
}

export function parseWorkspaceFileRef(
  raw: string | undefined,
  opts?: { conversationCwd?: string; workspaceBaseDir?: string; scope?: WorkspaceFileResolveScope },
): WorkspaceFileRef | null {
  if (typeof raw !== 'string') return null
  const scope: WorkspaceFileResolveScope = opts?.scope ?? 'workspace'
  const trimmed = unwrapAngleBracketDestination(raw)
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('//')) return null
  const hashIdx = trimmed.indexOf('#')
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx)
  const fragment = hashIdx === -1 ? '' : trimmed.slice(hashIdx + 1)
  if (beforeHash === '') return null

  if (/^file:/i.test(beforeHash)) {
    const ref = parseFileSchemeRef(beforeHash, opts?.conversationCwd, scope)
    return ref === null ? null : withLineRange(ref.path, ref, fragment)
  }
  if (beforeHash.includes('?')) return null
  if (isTildePath(beforeHash)) {
    if (scope !== 'node') return null
    const ref = normalizeTildeNodePath(beforeHash)
    return ref === null ? null : withLineRange(ref.path, ref, fragment)
  }
  if (beforeHash.startsWith('/') || isWinDriveOrUnc(beforeHash)) {
    const decodedAbs = safeDecodeURIComponent(beforeHash)
    if (decodedAbs === null || decodedAbs.includes('?')) return null
    const suffix = splitTrailingLineSuffix(decodedAbs)
    const rawAbs = suffix?.path ?? decodedAbs
    const resolved = relativizeInsideCwd(rawAbs, opts?.conversationCwd, false) ?? (scope === 'node' ? normalizeAbsoluteNodePath(rawAbs) : null)
    return resolved === null ? null : withLineRange(resolved, suffix, fragment)
  }

  const suffix = splitTrailingLineSuffix(beforeHash)
  const candidate = suffix?.path ?? beforeHash
  if (EXPLICIT_SCHEME_RE.test(candidate) || candidate.includes('\\')) return null
  if (!candidate.startsWith('./') && !candidate.startsWith('../')) {
    const firstSeg = candidate.split('/')[0] ?? ''
    if (BARE_LOCALHOST_RE.test(firstSeg) || BARE_IPV4_RE.test(firstSeg) || BARE_WEB_TLD_RE.test(firstSeg)) return null
  }
  const decodedRel = safeDecodeURIComponent(candidate)
  if (!decodedRel || decodedRel.includes('\0') || decodedRel.includes('\\') || decodedRel.includes('?') || decodedRel.startsWith('/')) return null

  if (opts?.workspaceBaseDir !== undefined && isOutsideCwdPath(opts.workspaceBaseDir)) {
    if (scope !== 'node') return null
    const resolved = resolveRelativeAgainstNodeBaseDir(decodedRel, opts.workspaceBaseDir, opts.conversationCwd)
    return resolved === null ? null : withLineRange(resolved, suffix, fragment)
  }

  const posix = pathRulesForShape('posix')
  let combined = decodedRel
  if (opts?.workspaceBaseDir !== undefined) {
    const rawBase = opts.workspaceBaseDir.trim().replace(/^\/+/, '').replace(/\/+$/, '')
    if (rawBase !== '' && rawBase !== '.') {
      const baseNorm = posix.normalize(rawBase)
      if (baseNorm === '..' || baseNorm.startsWith('../')) return null
      if (baseNorm !== '.') combined = `${baseNorm}/${decodedRel}`
    }
  }
  const normalized = posix.normalize(combined)
  return isInvalidNormalizedRel(normalized) ? null : withLineRange(normalized, suffix, fragment)
}

export function buildSameTreeWorkspacesMap(nodes: ReadonlyArray<WorkspaceConversationNode>): Map<number, ReadonlyArray<WorkspaceConversationNode>> {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const rootCache = new Map<number, number>()
  const rootOf = (startId: number): number => {
    const cached = rootCache.get(startId)
    if (cached !== undefined) return cached
    const visited = new Set<number>(), path: number[] = []
    let curId: number | undefined = startId, rootId = startId
    while (curId !== undefined) {
      const existing = rootCache.get(curId)
      if (existing !== undefined) { rootId = existing; break }
      if (visited.has(curId)) { rootId = Math.min(...path.slice(path.indexOf(curId))); break }
      visited.add(curId); path.push(curId); rootId = curId
      const parentId: number | undefined = byId.get(curId)?.parentConversationId
      if (parentId === undefined || !byId.has(parentId)) break
      curId = parentId
    }
    for (const id of path) rootCache.set(id, rootId)
    return rootId
  }

  const groups = new Map<string, WorkspaceConversationNode[]>()
  const nodeGroupKey = new Map<number, string>()
  for (const node of byId.values()) {
    const key = `${rootOf(node.id)}\0${node.nodeId || 'local'}`
    nodeGroupKey.set(node.id, key)
    if (typeof node.cwd === 'string' && node.cwd.trim() !== '') {
      let list = groups.get(key)
      if (list === undefined) { list = []; groups.set(key, list) }
      list.push(node)
    }
  }
  const frozenGroups = new Map<string, ReadonlyArray<WorkspaceConversationNode>>()
  for (const [key, list] of groups) {
    list.sort((a, b) => a.id - b.id)
    frozenGroups.set(key, Object.freeze(list))
  }
  const result = new Map<number, ReadonlyArray<WorkspaceConversationNode>>()
  for (const node of byId.values()) result.set(node.id, frozenGroups.get(nodeGroupKey.get(node.id)!) ?? EMPTY_WORKSPACE_NODES)
  return result
}

export function resolveWorkspaceFileRef(
  raw: string | undefined,
  opts: {
    conversationId: number; conversationCwd?: string; workspaceBaseDir?: string
    treeWorkspaces?: ReadonlyArray<Pick<WorkspaceConversationNode, 'id' | 'cwd'>>; scope?: WorkspaceFileResolveScope
  },
): ResolvedWorkspaceFileTarget | null {
  const scope: WorkspaceFileResolveScope = opts.scope ?? 'workspace'
  const primary = parseWorkspaceFileRef(raw, { conversationCwd: opts.conversationCwd, workspaceBaseDir: opts.workspaceBaseDir, scope: 'workspace' })
  if (primary !== null) return { ...primary, conversationId: opts.conversationId }
  if (typeof raw !== 'string') return null
  const unwrapped = unwrapAngleBracketDestination(raw)
  if (unwrapped === '' || unwrapped.startsWith('#') || unwrapped.startsWith('//')) return null
  const beforeHash = unwrapped.includes('#') ? unwrapped.slice(0, unwrapped.indexOf('#')) : unwrapped

  const isAbsOrFile = beforeHash !== '' && (/^file:/i.test(beforeHash) || beforeHash.startsWith('/') || isWinDriveOrUnc(beforeHash))
  if (isAbsOrFile && opts.treeWorkspaces && opts.treeWorkspaces.length > 0) {
    let best: { id: number; ref: WorkspaceFileRef } | null = null
    for (const ws of opts.treeWorkspaces) {
      if (ws.id === opts.conversationId) continue
      const candidate = parseWorkspaceFileRef(unwrapped, { conversationCwd: ws.cwd, scope: 'workspace' })
      if (candidate !== null && (best === null || candidate.path.length < best.ref.path.length || (candidate.path.length === best.ref.path.length && ws.id > best.id))) {
        best = { id: ws.id, ref: candidate }
      }
    }
    if (best !== null) return { ...best.ref, conversationId: best.id }
  }
  if (scope === 'node') {
    const nodeRef = parseWorkspaceFileRef(unwrapped, { conversationCwd: opts.conversationCwd, workspaceBaseDir: opts.workspaceBaseDir, scope: 'node' })
    if (nodeRef !== null) return { ...nodeRef, conversationId: opts.conversationId }
  }
  return null
}
