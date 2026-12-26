import { CONVERSATION_ENTRY_QUERY_KEY, normalizeTargetPath, pathRulesForShape, targetPathShape } from '@helmx/protocol/browser'
import {
  isOpeningCenterDrawer, isSameRightStageFrame, isSkillsScopeChanged, isValidRightTabToken,
  normalizeRightStageFrame, normalizeWorkbenchTab, shouldPushRightStageFrameHistory,
  type RightStageFrame,
} from './right-stage-model.js'
import { decodeSegment, encodeSegment, formatTargetValue, parsePositiveInt, parseTargetValue } from './target-path-model.js'
import { isPrototypeParamKey, isSameResolvedTarget, SCREEN_PARAM_KEY_PATTERN, type ActiveModal, type ResolvedTarget } from './types.js'

export const SYMMETRIC_BACK_FALLBACK_MS = 120
export const PRIMARY_SCREEN_PARAM_PREFIX = 'sp.'
export const SPLIT_SCREEN_PARAM_PREFIX = 'ssp.'

export interface WorkspaceLocationState {
  primaryTarget: ResolvedTarget
  rightFrame: RightStageFrame | null
  activeModal: ActiveModal
}

export interface StoreBootLocation {
  location: WorkspaceLocationState
  needsHomeLanding: boolean
}

type PersistedModal = Exclude<ActiveModal, null | { kind: 'command-palette' } | { kind: 'shortcuts' } | { kind: 'hub-changelog' }>
const DEFAULT_PRIMARY: ResolvedTarget = { kind: 'profiles' }
const MODAL_KIND_TO_KEY = { 'artifact-preview': 'artifact', 'workspace-file': 'file', 'skill-preview': 'skill' } as const
const MODAL_KEY_TO_KIND = { artifact: 'artifact-preview', file: 'workspace-file', skill: 'skill-preview' } as const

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
  const startLine = match ? parsePositiveInt(match[1]!) : null
  if (startLine === null) return {}
  const endLine = match![2] !== undefined ? parsePositiveInt(match![2]) : null
  return endLine !== null && endLine >= startLine ? { startLine, endLine } : { startLine }
}

const formatLineRange = (start: number, end?: number): string =>
  end !== undefined && Number.isSafeInteger(end) && end >= start ? `${start}-${end}` : String(start)

const extractEnv = (params: URLSearchParams, includeCwd: boolean): { nodeId?: string; cwd?: string } => {
  const node = params.get('node')
  const cwd = includeCwd ? params.get('cwd') : null
  return { ...(node ? { nodeId: node } : {}), ...(cwd ? { cwd } : {}) }
}

const applyTargetEnv = (t: Extract<ResolvedTarget, { kind: 'agent' | 'skills' }>, env: { nodeId?: string; cwd?: string }): ResolvedTarget =>
  env.nodeId === undefined && env.cwd === undefined ? t : { ...t, ...env }

function formatTargetEnvParams(t: ResolvedTarget): Array<[string, string]> {
  if (t.kind === 'skills') return t.nodeId ? [['node', t.nodeId]] : []
  if (t.kind !== 'agent') return []
  return [...(t.nodeId ? [['node', t.nodeId] as [string, string]] : []), ...(t.cwd ? [['cwd', t.cwd] as [string, string]] : [])]
}

function extractScreenParams(params: URLSearchParams, prefix: string): Record<string, string> | undefined {
  const candidates = new Map<string, { key: string; value: string } | null>()
  const dups = new Set<string>()
  for (const [rawKey, rawVal] of params) {
    if (candidates.has(rawKey)) { dups.add(rawKey); continue }
    const key = rawKey.startsWith(prefix) ? rawKey.slice(prefix.length) : ''
    candidates.set(rawKey, key && rawVal && SCREEN_PARAM_KEY_PATTERN.test(key) && !isPrototypeParamKey(key) ? { key, value: rawVal } : null)
  }
  const out: Record<string, string> = {}
  for (const [rawKey, parsed] of candidates) if (!dups.has(rawKey) && parsed) out[parsed.key] = parsed.value
  return Object.keys(out).length > 0 ? out : undefined
}

function formatScreenParams(t: ResolvedTarget | RightStageFrame, prefix: string): Array<[string, string]> {
  if ((t.kind !== 'screen' && t.kind !== 'overview' && t.kind !== 'workbench') || !t.params) return []
  return Object.keys(t.params)
    .filter((k) => SCREEN_PARAM_KEY_PATTERN.test(k) && !isPrototypeParamKey(k) && t.params![k] !== '')
    .sort()
    .map((k) => [`${prefix}${k}`, t.params![k]!])
}

const applyScreenParams = (
  t: ({ kind: 'screen'; pluginId: string; screenId: string } | { kind: 'overview' }) & { params?: Record<string, string> },
  params: Record<string, string> | undefined,
): ResolvedTarget => (params ? { ...t, params } : t)

type ConversationAnchored = Extract<ResolvedTarget, { kind: 'conversation' }>

/**
 * Conversation entry anchor (`?entry=<id>`): it belongs to the live location hash so a deep link is shareable and
 * survives refresh, but never to tab identity tokens (`formatResolvedTargetToken`), so re-activating a tab never
 * replays a consumed highlight. Exactly one well-formed positive integer is honoured; a malformed or duplicated
 * anchor is dropped and the hash is corrected on the next sync.
 */
const parseConversationEntryParam = (params: URLSearchParams): number | undefined => {
  const raw = params.getAll(CONVERSATION_ENTRY_QUERY_KEY)
  return raw.length === 1 ? (parsePositiveInt(raw[0]!) ?? undefined) : undefined
}

const formatConversationEntryParam = (t: { kind: string; entryId?: number }): Array<[string, string]> =>
  t.entryId !== undefined && Number.isSafeInteger(t.entryId) && t.entryId > 0 ? [[CONVERSATION_ENTRY_QUERY_KEY, String(t.entryId)]] : []

const withConversationEntry = (t: ConversationAnchored, entryId: number | undefined): ConversationAnchored =>
  entryId === undefined ? { kind: 'conversation', conversationId: t.conversationId } : { kind: 'conversation', conversationId: t.conversationId, entryId }

const conversationEntryAnchor = (t: ResolvedTarget | null): number | undefined => (t?.kind === 'conversation' ? t.entryId : undefined)

function parseTargetToken(raw: string, screenPrefix: string): ResolvedTarget | null {
  const q = raw.indexOf('?')
  const target = parseTargetValue(q === -1 ? raw : raw.slice(0, q))
  if (!target || q === -1) return target
  const params = new URLSearchParams(raw.slice(q + 1))
  if (target.kind === 'conversation' && params.get('view') === 'map') return { ...target, view: 'map' }
  if (target.kind === 'agent') return applyTargetEnv(target, extractEnv(params, true))
  if (target.kind === 'skills') return applyTargetEnv(target, extractEnv(params, false))
  if (target.kind === 'screen' || target.kind === 'overview') return applyScreenParams(target, extractScreenParams(params, screenPrefix))
  return target
}

/** Tab identity token (WorkspaceScene): never carries the conversation entry anchor. */
export function formatResolvedTargetToken(target: ResolvedTarget): string {
  const base = formatTargetValue(target)
  if (target.kind === 'conversation' && target.view) return `${base}?view=${target.view}`
  const q = [...formatTargetEnvParams(target), ...formatScreenParams(target, PRIMARY_SCREEN_PARAM_PREFIX)]
  return q.length === 0 ? base : `${base}?${new URLSearchParams(q).toString()}`
}

export const parseResolvedTargetToken = (raw: string): ResolvedTarget | null =>
  raw ? parseTargetToken(raw, PRIMARY_SCREEN_PARAM_PREFIX) : null

export function formatRightFrameToken(frame: RightStageFrame, opts?: { includeScreenParams?: boolean }): string {
  if (frame.kind === 'conversation') {
    const entry = formatConversationEntryParam(frame)
    return entry.length === 0 ? `c/${frame.conversationId}` : `c/${frame.conversationId}?${new URLSearchParams(entry).toString()}`
  }
  if (frame.kind === 'workbench') {
    const tab = normalizeWorkbenchTab(frame.tab)
    const base = frame.conversationId !== undefined ? `wb@${frame.conversationId}/${tab}` : `wb/${tab}`
    const q = opts?.includeScreenParams ? formatScreenParams(frame, SPLIT_SCREEN_PARAM_PREFIX) : []
    return q.length > 0 ? `${base}?${new URLSearchParams(q).toString()}` : base
  }
  if (frame.kind === 'file') {
    const q = new URLSearchParams([['path', frame.path.trim()]])
    if (frame.startLine !== undefined && Number.isSafeInteger(frame.startLine) && frame.startLine > 0) q.set('line', formatLineRange(frame.startLine, frame.endLine))
    return `file@${frame.conversationId}?${q.toString()}`
  }
  if (frame.kind === 'artifact') {
    const base = `artifact/${encodeSegment(frame.artifactId.trim())}`
    return frame.conversationId !== undefined && Number.isSafeInteger(frame.conversationId) && frame.conversationId > 0 ? `${base}?conv=${frame.conversationId}` : base
  }
  const base = formatTargetValue(frame)
  const q = [...formatTargetEnvParams(frame), ...(opts?.includeScreenParams ? formatScreenParams(frame, SPLIT_SCREEN_PARAM_PREFIX) : [])]
  return q.length === 0 ? base : `${base}?${new URLSearchParams(q).toString()}`
}

export function parseRightFrameToken(raw: string): RightStageFrame | null {
  if (raw.startsWith('c/')) {
    const q = raw.indexOf('?')
    const id = parsePositiveInt(q === -1 ? raw.slice(2) : raw.slice(2, q))
    if (id === null) return null
    const entryId = q === -1 ? undefined : parseConversationEntryParam(new URLSearchParams(raw.slice(q + 1)))
    return withConversationEntry({ kind: 'conversation', conversationId: id }, entryId)
  }
  if (raw.startsWith('wb@') || raw.startsWith('wb/')) {
    const q = raw.indexOf('?')
    const pathPart = q === -1 ? raw : raw.slice(0, q)
    const params = q === -1 ? undefined : extractScreenParams(new URLSearchParams(raw.slice(q + 1)), SPLIT_SCREEN_PARAM_PREFIX)
    if (raw.startsWith('wb@')) {
      const rest = pathPart.slice(3)
      const slash = rest.indexOf('/')
      const cid = slash > 0 ? parsePositiveInt(rest.slice(0, slash)) : null
      const tab = slash > 0 ? rest.slice(slash + 1) : ''
      return cid !== null && isValidRightTabToken(tab) ? { kind: 'workbench', conversationId: cid, tab: normalizeWorkbenchTab(tab), ...(params ? { params } : {}) } : null
    }
    const tab = pathPart.slice(3)
    return isValidRightTabToken(tab) ? { kind: 'workbench', tab: normalizeWorkbenchTab(tab), ...(params ? { params } : {}) } : null
  }
  if (raw.startsWith('file@')) {
    const q = raw.indexOf('?')
    const cid = q === -1 ? null : parsePositiveInt(raw.slice(5, q))
    if (cid === null) return null
    const sub = new URLSearchParams(raw.slice(q + 1))
    const rawPath = sub.get('path')
    const path = rawPath !== null ? normalizeHashWorkspacePath(rawPath) : null
    return path !== null ? { kind: 'file', conversationId: cid, path, ...parseHashLineRange(sub.get('line')) } : null
  }
  if (raw.startsWith('artifact/')) {
    const q = raw.indexOf('?')
    const rawArt = (q === -1 ? raw : raw.slice(0, q)).slice(9)
    const artifactId = rawArt && !rawArt.includes('/') ? decodeSegment(rawArt) : null
    if (!artifactId) return null
    const cid = q === -1 ? null : parsePositiveInt(new URLSearchParams(raw.slice(q + 1)).get('conv') ?? '')
    return cid !== null ? { kind: 'artifact', artifactId, conversationId: cid } : { kind: 'artifact', artifactId }
  }
  const target = parseTargetToken(raw, SPLIT_SCREEN_PARAM_PREFIX)
  return target && target.kind !== 'conversation' && target.kind !== 'group' ? target : null
}

function parseActiveModal(params: URLSearchParams): ActiveModal {
  const key = params.get('modal')
  if (!key || !Object.hasOwn(MODAL_KEY_TO_KIND, key)) return null
  const kind = MODAL_KEY_TO_KIND[key as keyof typeof MODAL_KEY_TO_KIND]
  const subId = params.get('id') || undefined
  const cid = parsePositiveInt(params.get('conv') ?? '')
  if (kind === 'artifact-preview') return subId ? { kind, artifactId: subId, ...(cid !== null ? { conversationId: cid } : {}) } : null
  if (kind === 'skill-preview') return subId ? { kind, skillId: subId, ...(cid !== null ? { conversationId: cid } : {}) } : null
  const rawPath = params.get('path')
  const path = cid !== null && rawPath !== null ? normalizeHashWorkspacePath(rawPath) : null
  return path !== null ? { kind, conversationId: cid!, path, ...parseHashLineRange(params.get('line')) } : null
}

function splitHash(rawHash: string): { path: string; params: URLSearchParams } {
  const raw = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash
  const q = raw.indexOf('?')
  return {
    path: (q === -1 ? raw : raw.slice(0, q)).replace(/^\/+/, '').replace(/\/+$/, ''),
    params: new URLSearchParams(q === -1 ? '' : raw.slice(q + 1)),
  }
}

export const hashHasPrimaryTarget = (rawHash: string): boolean => parseTargetValue(splitHash(rawHash).path) !== null

export function readBootLocation(): StoreBootLocation {
  const rawHash = typeof window !== 'undefined' ? window.location.hash : ''
  const parsed = parseLocationHash(rawHash)
  return { location: parsed, needsHomeLanding: !hashHasPrimaryTarget(rawHash) && parsed.activeModal === null && parsed.rightFrame === null }
}

export function parseLocationHash(rawHash: string): WorkspaceLocationState {
  const { path, params } = splitHash(rawHash)
  let primary = parseTargetValue(path) ?? DEFAULT_PRIMARY
  if (primary.kind === 'agent') primary = applyTargetEnv(primary, extractEnv(params, true))
  else if (primary.kind === 'skills') primary = applyTargetEnv(primary, extractEnv(params, false))
  else if (primary.kind === 'screen' || primary.kind === 'overview') primary = applyScreenParams(primary, extractScreenParams(params, PRIMARY_SCREEN_PARAM_PREFIX))
  else if (primary.kind === 'conversation') {
    primary = withConversationEntry(primary, parseConversationEntryParam(params))
    if (!primary.entryId && params.get('view') === 'map') primary.view = 'map'
  }

  const ssp = extractScreenParams(params, SPLIT_SCREEN_PARAM_PREFIX)
  let rightFrame: RightStageFrame | null = null
  const tokens = primary.kind === 'group' ? [] : params.getAll('right')
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const parsed = parseRightFrameToken(tokens[i]!)
    if (parsed) {
      rightFrame = ssp && (parsed.kind === 'screen' || parsed.kind === 'overview' || parsed.kind === 'workbench') ? { ...parsed, params: ssp } : parsed
      break
    }
  }
  return { primaryTarget: primary, rightFrame, activeModal: parseActiveModal(params) }
}

const normalizeModal = (m: ActiveModal): PersistedModal | null =>
  !m || m.kind === 'command-palette' || m.kind === 'shortcuts' || m.kind === 'hub-changelog' ? null : m

export function formatLocationHash(state: WorkspaceLocationState): string {
  const query: Array<[string, string]> = [
    ...formatTargetEnvParams(state.primaryTarget),
    ...formatConversationEntryParam(state.primaryTarget),
    ...formatScreenParams(state.primaryTarget, PRIMARY_SCREEN_PARAM_PREFIX),
  ]
  if (state.primaryTarget.kind === 'conversation' && state.primaryTarget.view && !state.primaryTarget.entryId) query.push(['view', state.primaryTarget.view])
  if (state.rightFrame && state.primaryTarget.kind !== 'group') {
    const norm = normalizeRightStageFrame(state.rightFrame)
    query.push(['right', formatRightFrameToken(norm)])
    if (norm.kind === 'screen' || norm.kind === 'overview' || norm.kind === 'workbench') query.push(...formatScreenParams(norm, SPLIT_SCREEN_PARAM_PREFIX))
  }
  const modal = normalizeModal(state.activeModal)
  if (modal) {
    query.push(['modal', MODAL_KIND_TO_KEY[modal.kind]])
    if (modal.kind === 'workspace-file') {
      query.push(['conv', String(modal.conversationId)], ['path', modal.path])
      if (modal.startLine !== undefined && Number.isSafeInteger(modal.startLine) && modal.startLine > 0) query.push(['line', formatLineRange(modal.startLine, modal.endLine)])
    } else {
      query.push(['id', modal.kind === 'artifact-preview' ? modal.artifactId : modal.skillId])
      if (modal.conversationId !== undefined && Number.isSafeInteger(modal.conversationId) && modal.conversationId > 0) query.push(['conv', String(modal.conversationId)])
    }
  }
  const search = new URLSearchParams(query).toString()
  return `#/${formatTargetValue(state.primaryTarget)}${search ? `?${search}` : ''}`
}

function isSamePersistedModal(a: PersistedModal, b: PersistedModal): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'artifact-preview' && b.kind === 'artifact-preview') return a.artifactId === b.artifactId && a.conversationId === b.conversationId
  if (a.kind === 'skill-preview' && b.kind === 'skill-preview') return a.skillId === b.skillId && a.conversationId === b.conversationId
  return a.kind === 'workspace-file' && b.kind === 'workspace-file' && a.conversationId === b.conversationId && a.path === b.path && a.startLine === b.startLine && a.endLine === b.endLine
}

export function isSameLocationState(a: WorkspaceLocationState, b: WorkspaceLocationState): boolean {
  if (!isSameResolvedTarget(a.primaryTarget, b.primaryTarget)) return false
  // Same conversation with a different entry anchor is a different location (hash must sync and highlight must re-apply).
  if (a.primaryTarget.kind === 'conversation' && b.primaryTarget.kind === 'conversation' && a.primaryTarget.view !== b.primaryTarget.view) return false
  if (conversationEntryAnchor(a.primaryTarget) !== conversationEntryAnchor(b.primaryTarget)) return false
  if ((a.rightFrame === null) !== (b.rightFrame === null)) return false
  if (a.rightFrame && b.rightFrame && !isSameRightStageFrame(a.rightFrame, b.rightFrame)) return false
  const ma = normalizeModal(a.activeModal)
  const mb = normalizeModal(b.activeModal)
  return (ma === null) === (mb === null) && (!ma || !mb || isSamePersistedModal(ma, mb))
}

const primarySlotKey = (t: ResolvedTarget | null): string =>
  !t ? '' : t.kind === 'conversation' ? `c/${t.conversationId}` : t.kind === 'agent' ? formatTargetValue(t) : t.kind === 'screen' ? `views/${encodeSegment(t.pluginId)}/${encodeSegment(t.screenId)}` : t.kind === 'group' ? formatTargetValue(t) : t.kind === 'overview' || t.kind === 'assistant' ? t.kind : `settings/${t.kind}`

export function shouldPushLocationHistory(prev: WorkspaceLocationState, next: WorkspaceLocationState): boolean {
  if (
    isOpeningCenterDrawer(prev.primaryTarget, next.primaryTarget) ||
    isSkillsScopeChanged(prev.primaryTarget, next.primaryTarget) ||
    (!isSameResolvedTarget(prev.primaryTarget, next.primaryTarget) && primarySlotKey(prev.primaryTarget) !== primarySlotKey(next.primaryTarget)) ||
    shouldPushRightStageFrameHistory(prev.rightFrame, next.rightFrame)
  ) return true
  const pm = normalizeModal(prev.activeModal)
  const nm = normalizeModal(next.activeModal)
  if ((pm === null) !== (nm === null)) return true
  return pm !== null && nm !== null && !isSamePersistedModal(pm, nm)
}
