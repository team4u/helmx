import { isWorkspaceBinding, CONVERSATION_ENTRY_QUERY_KEY, encodeNavigationSegment, parsePositiveSafeInt, PRIMARY_SCREEN_PARAM_PREFIX, normalizeTargetPath, pathRulesForShape, targetPathShape } from '@helmx/protocol/browser'
import {
  isOpeningCenterDrawer, isSameRightStageFrame, isSkillsScopeChanged, isValidRightTabToken,
  normalizeRightStageFrame, normalizeWorkbenchTab, shouldPushRightStageFrameHistory,
  type RightStageFrame,
} from './right-stage-model.js'
import { decodeSegment, isDraftId, isWorkspaceId, formatTargetValue, targetToWorkspaceTabKey, parseTargetValue } from './target-path-model.js'
import { isPrototypeParamKey, isSameResolvedTarget, SCREEN_PARAM_KEY_PATTERN, type ActiveModal, type ResolvedTarget } from './types.js'

export const SYMMETRIC_BACK_FALLBACK_MS = 120
export const SPLIT_SCREEN_PARAM_PREFIX = 'ssp.'

export interface WorkspaceLocationState {
  primaryTarget: ResolvedTarget
  rightFrame: RightStageFrame | null
  activeModal: ActiveModal
}

export interface StoreBootLocation {
  location: WorkspaceLocationState
  needsHomeLanding: boolean
  bareRoot: boolean
}

type PersistedModal = Exclude<ActiveModal, null | { kind: 'draft' } | { kind: 'command-palette' } | { kind: 'shortcuts' } | { kind: 'hub-changelog' }>
const DEFAULT_PRIMARY: ResolvedTarget = { kind: 'profiles' }

function normalizeHashWorkspacePath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    if (trimmed === '~') return null
    const rest = trimmed.slice(2).replace(/\\/g, '/')
    if (!rest || rest.endsWith('/')) return null
    const norm = pathRulesForShape('posix').normalize(rest)
    return !norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/') || norm.endsWith('/') ? null : `~/${norm}`
  }
  const shape = targetPathShape(trimmed)
  if (shape === 'win32') {
    const res = normalizeTargetPath(trimmed, 'win32')
    return res.ok && !/^[A-Za-z]:\\$/.test(res.path) && res.path !== '\\' && !res.path.endsWith('\\') ? res.path : null
  }
  if (shape === 'posix') {
    const norm = pathRulesForShape('posix').normalize(trimmed)
    return !norm || norm === '/' || norm.endsWith('/') ? null : norm
  }
  if (trimmed.includes('\\')) return null
  const norm = pathRulesForShape('posix').normalize(trimmed)
  return !norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/') || norm.endsWith('/') ? null : norm
}

function parseHashLineRange(raw: string | null): { startLine?: number; endLine?: number } {
  const match = raw ? /^(\d+)(?:-(\d+))?$/.exec(raw) : null
  const startLine = match ? parsePositiveSafeInt(match[1]!) : null
  if (startLine === null) return {}
  const endLine = match![2] !== undefined ? parsePositiveSafeInt(match![2]) : null
  return endLine !== null && endLine >= startLine ? { startLine, endLine } : { startLine }
}

const formatLineRange = (start: number, end?: number): string =>
  end !== undefined && Number.isSafeInteger(end) && end >= start ? `${start}-${end}` : String(start)

function formatTargetEnvParams(t: ResolvedTarget): Array<[string, string]> {
  if (t.kind === 'skills') return t.nodeId ? [['node', t.nodeId]] : []
  if (t.kind !== 'agent') return []
  return [...(t.draftId ? [['draft', t.draftId] as [string, string]] : []), ...(t.nodeId ? [['node', t.nodeId] as [string, string]] : []), ...(t.cwd ? [['cwd', t.cwd] as [string, string]] : []), ...(t.workspaceId ? [['workspace', t.workspaceId] as [string, string]] : [])]
}

function extractScreenParams(params: URLSearchParams, prefix: string): Record<string, string> | undefined {
  const seen = new Set<string>()
  const out: Record<string, string> = {}
  for (const [raw, value] of params) {
    if (!raw.startsWith(prefix)) continue
    const key = raw.slice(prefix.length)
    if (!SCREEN_PARAM_KEY_PATTERN.test(key) || isPrototypeParamKey(key)) continue
    // Even an empty first value makes a second occurrence ambiguous.
    if (seen.has(key)) delete out[key]
    else if (value) out[key] = value
    seen.add(key)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function formatScreenParams(t: ResolvedTarget | RightStageFrame, prefix: string): Array<[string, string]> {
  if ((t.kind !== 'screen' && t.kind !== 'overview' && t.kind !== 'workbench') || !t.params) return []
  return Object.keys(t.params)
    .filter((k) => SCREEN_PARAM_KEY_PATTERN.test(k) && !isPrototypeParamKey(k) && t.params![k] !== '')
    .sort()
    .map((k) => [`${prefix}${k}`, t.params![k]!])
}

/**
 * Conversation entry anchor (`?entry=<id>`): it belongs to the live location hash so a deep link is shareable and
 * survives refresh, but never to tab identity tokens (`formatResolvedTargetToken`), so re-activating a tab never
 * replays a consumed highlight. Exactly one well-formed positive integer is honoured; a malformed or duplicated
 * anchor is dropped and the hash is corrected on the next sync.
 */
const parseConversationEntryParam = (params: URLSearchParams): number | undefined => {
  const raw = params.getAll(CONVERSATION_ENTRY_QUERY_KEY)
  return raw.length === 1 ? (parsePositiveSafeInt(raw[0]!) ?? undefined) : undefined
}

const formatConversationEntryParam = (t: { kind: string; entryId?: number }): Array<[string, string]> =>
  t.entryId !== undefined && Number.isSafeInteger(t.entryId) && t.entryId > 0 ? [[CONVERSATION_ENTRY_QUERY_KEY, String(t.entryId)]] : []

function applyQuery(target: ResolvedTarget, params: URLSearchParams, prefix: string, live: boolean): ResolvedTarget | null {
  if (target.kind === 'agent' || target.kind === 'skills') {
    const nodeId = params.get('node')
    const cwd = target.kind === 'agent' && params.get('cwd')
    const workspaces = target.kind === 'agent' ? params.getAll('workspace') : []
    const workspaceId = workspaces[0]
    if (workspaces.length && (target.kind !== 'agent' || !target.draftScope || workspaces.length !== 1 || !isWorkspaceId(workspaceId))) return null
    const ids = params.getAll('draft')
    return { ...target, ...(target.kind === 'agent' && ids.length === 1 && isDraftId(ids[0]) && { draftId: ids[0] }), ...(nodeId && { nodeId }), ...(cwd && { cwd }), ...(workspaceId && { workspaceId }) }
  }
  if (target.kind === 'screen' || target.kind === 'overview') {
    const values = extractScreenParams(params, prefix)
    return values ? { ...target, params: values } : target
  }
  if (live && target.kind === 'conversation') {
    const entryId = parseConversationEntryParam(params)
    if (entryId) return { ...target, entryId }
  }
  return target
}

function tokenParts(raw: string) {
  const q = raw.indexOf('?')
  return { path: q < 0 ? raw : raw.slice(0, q), params: new URLSearchParams(q < 0 ? '' : raw.slice(q + 1)) }
}

/** Tab identity token (WorkspaceScene): never carries the conversation entry anchor. */
export function formatResolvedTargetToken(target: ResolvedTarget): string {
  const base = formatTargetValue(target)
  const q = [...formatTargetEnvParams(target), ...formatScreenParams(target, PRIMARY_SCREEN_PARAM_PREFIX)]
  return q.length === 0 ? base : `${base}?${new URLSearchParams(q).toString()}`
}

export function parseResolvedTargetToken(raw: string): ResolvedTarget | null {
  const { path, params } = tokenParts(raw)
  const target = parseTargetValue(path)
  return target && applyQuery(target, params, PRIMARY_SCREEN_PARAM_PREFIX, false)
}

export function formatRightFrameToken(frame: RightStageFrame, opts?: { includeScreenParams?: boolean }): string {
  if (frame.kind === 'file') {
    const q = new URLSearchParams([['path', frame.path.trim()]])
    if (frame.binding) q.set('binding', frame.binding)
    if (frame.expectedRevision) q.set('revision', frame.expectedRevision)
    if (frame.startLine !== undefined && Number.isSafeInteger(frame.startLine) && frame.startLine > 0) q.set('line', formatLineRange(frame.startLine, frame.endLine))
    return `file@${frame.conversationId}?${q.toString()}`
  }
  if (frame.kind === 'artifact') {
    const base = `artifact/${encodeNavigationSegment(frame.artifactId.trim())}`
    return frame.conversationId !== undefined && Number.isSafeInteger(frame.conversationId) && frame.conversationId > 0 ? `${base}?conv=${frame.conversationId}` : base
  }
  const base = frame.kind === 'workbench'
    ? `${frame.conversationId === undefined ? 'wb' : `wb@${frame.conversationId}`}/${normalizeWorkbenchTab(frame.tab)}`
    : formatTargetValue(frame)
  const query = frame.kind === 'workbench' ? [] : formatTargetEnvParams(frame)
  if (frame.kind === 'conversation') query.push(...formatConversationEntryParam(frame))
  if (opts?.includeScreenParams) query.push(...formatScreenParams(frame, SPLIT_SCREEN_PARAM_PREFIX))
  return query.length ? `${base}?${new URLSearchParams(query)}` : base
}

export function parseRightFrameToken(raw: string): RightStageFrame | null {
  const { path, params } = tokenParts(raw)
  if (path.startsWith('wb@') || path.startsWith('wb/')) {
    const slash = path.indexOf('/')
    const conversationId = path.startsWith('wb@') ? parsePositiveSafeInt(path.slice(3, slash)) : undefined
    const tab = path.slice(slash + 1)
    if (slash < 0 || conversationId === null || !isValidRightTabToken(tab)) return null
    const values = extractScreenParams(params, SPLIT_SCREEN_PARAM_PREFIX)
    return { kind: 'workbench', tab: normalizeWorkbenchTab(tab), ...(conversationId && { conversationId }), ...(values && { params: values }) }
  }
  if (path.startsWith('file@')) return fileTarget(parsePositiveSafeInt(path.slice(5)), params)
  if (path.startsWith('artifact/')) {
    const segment = path.slice(9)
    const artifactId = !segment.includes('/') && decodeSegment(segment)
    const conversationId = parsePositiveSafeInt(params.get('conv') ?? '')
    return artifactId ? { kind: 'artifact', artifactId, ...(conversationId && { conversationId }) } : null
  }
  const target = parseTargetValue(path)
  return target && applyQuery(target, params, SPLIT_SCREEN_PARAM_PREFIX, true)
}

function fileTarget(conversationId: number | null, params: URLSearchParams) {
  const path = normalizeHashWorkspacePath(params.get('path') ?? '')
  const binding = params.get('binding'), expectedRevision = params.get('revision')
  if (binding !== null && (!isWorkspaceBinding(binding) || params.getAll('binding').length !== 1)) return null
  if (expectedRevision !== null && (!binding || !/^[0-9a-f]{64}$/.test(expectedRevision) || params.getAll('revision').length !== 1)) return null
  return path && conversationId ? { kind: 'file' as const, conversationId, path, ...parseHashLineRange(params.get('line')),
    ...(binding && { binding }), ...(expectedRevision && { expectedRevision }) } : null
}

function parseActiveModal(params: URLSearchParams): ActiveModal {
  const key = params.get('modal')
  if (key !== 'file' && key !== 'artifact' && key !== 'skill') return null
  const kind = key === 'skill' ? 'skill-preview' : key
  const subId = params.get('id') || undefined
  const cid = parsePositiveSafeInt(params.get('conv') ?? '')
  if (kind === 'artifact') return subId ? { kind, artifactId: subId, ...(cid !== null ? { conversationId: cid } : {}) } : null
  if (kind === 'skill-preview') return subId ? { kind, skillId: subId, ...(cid !== null ? { conversationId: cid } : {}) } : null
  return fileTarget(cid, params)
}

function splitHash(rawHash: string) {
  const { path, params } = tokenParts(rawHash.startsWith('#') ? rawHash.slice(1) : rawHash)
  return { path: path.replace(/^\/+/, '').replace(/\/+$/, ''), params }
}

export const hashHasPrimaryTarget = (rawHash: string): boolean => parseTargetValue(splitHash(rawHash).path) !== null

export function readBootLocation(): StoreBootLocation {
  const rawHash = typeof window !== 'undefined' ? window.location.hash : ''
  const { path, params } = splitHash(rawHash)
  const target = parseTargetValue(path)
  const location = readLocation(target, params)
  return { location, needsHomeLanding: !target && !location.activeModal && !location.rightFrame, bareRoot: !path && params.size === 0 }
}

export function parseLocationHash(rawHash: string): WorkspaceLocationState {
  const { path, params } = splitHash(rawHash)
  return readLocation(parseTargetValue(path), params)
}

function readLocation(target: ResolvedTarget | null, params: URLSearchParams): WorkspaceLocationState {
  const primary = applyQuery(target ?? DEFAULT_PRIMARY, params, PRIMARY_SCREEN_PARAM_PREFIX, true) ?? DEFAULT_PRIMARY
  const ssp = extractScreenParams(params, SPLIT_SCREEN_PARAM_PREFIX)
  let rightFrame: RightStageFrame | null = null
  const tokens = params.getAll('right')
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const parsed = parseRightFrameToken(tokens[i]!)
    if (parsed) {
      rightFrame = ssp && (parsed.kind === 'screen' || parsed.kind === 'overview' || parsed.kind === 'workbench') ? { ...parsed, params: ssp } : parsed
      break
    }
  }
  return { primaryTarget: primary, rightFrame, activeModal: parseActiveModal(params) }
}

export const persistedModal = (m: ActiveModal): PersistedModal | null =>
  !m || m.kind === 'draft' || m.kind === 'command-palette' || m.kind === 'shortcuts' || m.kind === 'hub-changelog' ? null : m

export function formatLocationHash(state: WorkspaceLocationState): string {
  const query: Array<[string, string]> = [
    ...formatTargetEnvParams(state.primaryTarget),
    ...formatConversationEntryParam(state.primaryTarget),
    ...formatScreenParams(state.primaryTarget, PRIMARY_SCREEN_PARAM_PREFIX),
  ]
  if (state.rightFrame) {
    const norm = normalizeRightStageFrame(state.rightFrame)
    query.push(['right', formatRightFrameToken(norm)])
    if (norm.kind === 'screen' || norm.kind === 'overview' || norm.kind === 'workbench') query.push(...formatScreenParams(norm, SPLIT_SCREEN_PARAM_PREFIX))
  }
  const modal = persistedModal(state.activeModal)
  if (modal) {
    query.push(['modal', modal.kind === 'skill-preview' ? 'skill' : modal.kind])
    if (modal.kind === 'file') {
      query.push(['conv', String(modal.conversationId)], ['path', modal.path])
      if (modal.binding) query.push(['binding', modal.binding])
      if (modal.expectedRevision) query.push(['revision', modal.expectedRevision])
      if (modal.startLine !== undefined && Number.isSafeInteger(modal.startLine) && modal.startLine > 0) query.push(['line', formatLineRange(modal.startLine, modal.endLine)])
    } else {
      query.push(['id', modal.kind === 'artifact' ? modal.artifactId : modal.skillId])
      if (modal.conversationId !== undefined && Number.isSafeInteger(modal.conversationId) && modal.conversationId > 0) query.push(['conv', String(modal.conversationId)])
    }
  }
  const search = new URLSearchParams(query).toString()
  return `#/${formatTargetValue(state.primaryTarget)}${search ? `?${search}` : ''}`
}

function isSamePersistedModal(a: PersistedModal, b: PersistedModal): boolean {
  if (a.kind === 'skill-preview' || b.kind === 'skill-preview') {
    return a.kind === 'skill-preview' && b.kind === 'skill-preview' && a.skillId === b.skillId && a.conversationId === b.conversationId
  }
  return isSameRightStageFrame(a, b)
}

export function isSameLocationState(a: WorkspaceLocationState, b: WorkspaceLocationState): boolean {
  if (!isSameResolvedTarget(a.primaryTarget, b.primaryTarget)) return false
  // Same conversation with a different entry anchor is a different location (hash must sync and highlight must re-apply).
  if (a.primaryTarget.kind === 'conversation' && b.primaryTarget.kind === 'conversation' && a.primaryTarget.entryId !== b.primaryTarget.entryId) return false
  if ((a.rightFrame === null) !== (b.rightFrame === null)) return false
  if (a.rightFrame && b.rightFrame && !isSameRightStageFrame(a.rightFrame, b.rightFrame)) return false
  const ma = persistedModal(a.activeModal)
  const mb = persistedModal(b.activeModal)
  return (ma === null) === (mb === null) && (!ma || !mb || isSamePersistedModal(ma, mb))
}

// Hash segments are escaped independently, even for a deep link whose plugin is unknown.
const historySlot = (target: ResolvedTarget) => target.kind === 'screen' ? formatTargetValue(target) : targetToWorkspaceTabKey(target)

export function shouldPushLocationHistory(prev: WorkspaceLocationState, next: WorkspaceLocationState): boolean {
  if (
    isOpeningCenterDrawer(prev.primaryTarget, next.primaryTarget) ||
    isSkillsScopeChanged(prev.primaryTarget, next.primaryTarget) ||
    (!isSameResolvedTarget(prev.primaryTarget, next.primaryTarget) && historySlot(prev.primaryTarget) !== historySlot(next.primaryTarget)) ||
    shouldPushRightStageFrameHistory(prev.rightFrame, next.rightFrame)
  ) return true
  const pm = persistedModal(prev.activeModal)
  const nm = persistedModal(next.activeModal)
  if ((pm === null) !== (nm === null)) return true
  return pm !== null && nm !== null && !isSamePersistedModal(pm, nm)
}
