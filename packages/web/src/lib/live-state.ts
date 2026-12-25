import {
  applyConversationLiveDelta,
  isPluginSummaryActive,
  type AskSpec,
  type ConversationDetail,
  type ConversationEntry,
  type ConversationLive,
  type ConversationSummary,
  type HelmxEventFrame,
  type HelmxResumedFrame,
  type HelmxSnapshot,
  type HelmxTransientLiveDeltaFrame,
  type HelmxTransientLiveFrame,
  type NodeInfo,
  type PluginActivityLike,
  type PluginSummary,
  type PluginUiContribution,
} from '@helmx/protocol/browser'
import {
  fitEntryWindow,
  fitLiveEntryWindow,
  isTurnBoundaryKind,
  PENDING_ENTRIES_LIMIT,
  readEntryWindow,
  recordPageAnchor,
  resolveHeadCursor,
  withEntryWindow,
  type EntryWindowAnchor,
  type EntryWindowState,
} from '../conversation/entry-window-model.js'
import { changeSummary, compareSummaries, conversationIndex } from './conversation-index.js'
import { isStructurallyEqual } from './structural-equal.js'

export { isPluginSummaryActive, isTurnBoundaryKind, type PluginActivityLike }

export interface LiveState {
  seq: number
  conversations: ConversationSummary[]
  conversationDetails: Record<number, ConversationDetail>
  pendingEntries: Record<number, ConversationEntry[]>
  /** Conversations whose buffered live entries hit `PENDING_ENTRIES_LIMIT` while loading. */
  pendingEntryOverflow: ReadonlySet<number>
  conversationLives: Record<number, ConversationLive>
  pendingAsks: AskSpec[]
  plugins: PluginSummary[]
  uiContributions: PluginUiContribution[]
  pluginDocs: Record<string, unknown>
  nodes: NodeInfo[]
  nodesLoaded: boolean
}

const EMPTY_PENDING_OVERFLOW: ReadonlySet<number> = new Set()

export const emptyLiveState = (): LiveState => ({
  seq: -1, conversations: [], conversationDetails: {}, pendingEntries: {}, pendingEntryOverflow: EMPTY_PENDING_OVERFLOW, conversationLives: {},
  pendingAsks: [], plugins: [], uiContributions: [], pluginDocs: {}, nodes: [], nodesLoaded: false,
})

export const sortNodes = (list: NodeInfo[]): NodeInfo[] =>
  [...list].sort((a, b) => Number(b.id === 'local') - Number(a.id === 'local') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

const upsert = <T extends { id: string | number }>(list: T[], item: T): T[] => [...list.filter((v) => v.id !== item.id), item]
const omit = <T>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.hasOwn(record, key) ? Object.fromEntries(Object.entries(record).filter(([k]) => k !== key)) : record

export function sameClientHashes(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const ka = Object.keys(a)
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && b[k] === a[k])
}

export function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJsonValue(x, b[i]))
  }
  const ra = a as Record<string, unknown>
  const rb = b as Record<string, unknown>
  const ka = Object.keys(ra).filter((k) => ra[k] !== undefined)
  const kb = Object.keys(rb).filter((k) => rb[k] !== undefined)
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(rb, k) && rb[k] !== undefined && sameJsonValue(ra[k], rb[k]))
}

function sameNonConfigPluginMetadata(prev: PluginSummary, next: PluginSummary): boolean {
  const { publicConfig: _a, status: prevStatus, ...prevRest } = prev
  const { publicConfig: _b, status: nextStatus, ...nextRest } = next
  return (prevStatus ?? 'active') === (nextStatus ?? 'active') && sameJsonValue(prevRest, nextRest)
}

export function isConfigOnlyPluginChange(
  prevPlugin: PluginSummary | undefined,
  prevUi: readonly PluginUiContribution[],
  nextPlugin: PluginSummary,
  nextUi: readonly PluginUiContribution[],
): boolean {
  return (
    prevPlugin !== undefined &&
    isPluginSummaryActive(prevPlugin) &&
    isPluginSummaryActive(nextPlugin) &&
    sameClientHashes(prevPlugin.clientHashes, nextPlugin.clientHashes) &&
    sameNonConfigPluginMetadata(prevPlugin, nextPlugin) &&
    sameJsonValue(prevUi, nextUi) &&
    !sameJsonValue(prevPlugin.publicConfig, nextPlugin.publicConfig)
  )
}

export function extractDocErrorPluginId(key: string): string | undefined {
  if (!key.startsWith('doc:')) return undefined
  const slash = key.lastIndexOf('/')
  return slash > 4 ? key.slice(4, slash) : undefined
}

export function omitPluginDocLoadErrors(prev: Record<string, string>, pluginIds: ReadonlySet<string>): Record<string, string> {
  if (pluginIds.size === 0) return prev
  let changed = false
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries(prev)) {
    const pid = extractDocErrorPluginId(k)
    if (pid !== undefined && pluginIds.has(pid)) changed = true
    else next[k] = v
  }
  return changed ? next : prev
}

export interface ReconcilePluginsResult {
  state: LiveState
  inactivePluginIds: Set<string>
  invalidatedDocPluginIds: Set<string>
}

export function reconcilePluginsState(state: LiveState, nextPlugins: readonly PluginSummary[]): ReconcilePluginsResult {
  const prevById = new Map(state.plugins.map((p) => [p.id, p]))
  const nextById = new Map<string, PluginSummary>()
  const merged = nextPlugins.map((incoming) => {
    const local = prevById.get(incoming.id)
    const resolved = local && sameJsonValue(local, incoming) ? local : incoming
    nextById.set(resolved.id, resolved)
    return resolved
  })
  const activeNextIds = new Set<string>()
  const inactivePluginIds = new Set<string>()
  const invalidatedDocPluginIds = new Set<string>()

  for (const p of merged) {
    if (isPluginSummaryActive(p)) {
      activeNextIds.add(p.id)
      const prev = prevById.get(p.id)
      const keep = prev && isPluginSummaryActive(prev) && (prev === p || (sameClientHashes(prev.clientHashes, p.clientHashes) && sameNonConfigPluginMetadata(prev, p)))
      if (!keep) invalidatedDocPluginIds.add(p.id)
    } else {
      inactivePluginIds.add(p.id); invalidatedDocPluginIds.add(p.id)
    }
  }
  for (const prev of state.plugins) if (!nextById.has(prev.id)) { inactivePluginIds.add(prev.id); invalidatedDocPluginIds.add(prev.id) }

  const keepUi = state.uiContributions.filter((item) => {
    if (activeNextIds.has(item.pluginId)) return true
    inactivePluginIds.add(item.pluginId); invalidatedDocPluginIds.add(item.pluginId)
    return false
  })
  const uiChanged = keepUi.length !== state.uiContributions.length

  let docsChanged = false
  const nextDocs: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(state.pluginDocs)) {
    const slash = k.lastIndexOf('/')
    const pid = slash > 0 ? k.slice(0, slash) : ''
    if (!pid || !activeNextIds.has(pid)) {
      if (pid) { inactivePluginIds.add(pid); invalidatedDocPluginIds.add(pid) }
      docsChanged = true
      continue
    }
    if (invalidatedDocPluginIds.has(pid)) { docsChanged = true; continue }
    nextDocs[k] = v
  }
  const pluginsChanged = merged.length !== state.plugins.length || merged.some((p, i) => p !== state.plugins[i])
  const nextState = pluginsChanged || uiChanged || docsChanged
    ? { ...state, ...(pluginsChanged ? { plugins: merged } : {}), ...(uiChanged ? { uiContributions: keepUi } : {}), ...(docsChanged ? { pluginDocs: nextDocs } : {}) }
    : state
  return { state: nextState, inactivePluginIds, invalidatedDocPluginIds }
}

function isLiveShape(value: unknown): value is ConversationLive {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v['conversationId'] === 'number' && Number.isInteger(v['conversationId']) && typeof v['text'] === 'string' && Array.isArray(v['tools']) && typeof v['updatedAt'] === 'number' && Number.isFinite(v['updatedAt'])
}

const queueOnlyLive = (live: ConversationLive): ConversationLive => ({
  conversationId: live.conversationId, text: '', tools: [],
  ...(live.queuedInputs !== undefined ? { queuedInputs: live.queuedInputs } : {}),
  updatedAt: live.updatedAt,
})

function withAuthoritativeSummaryFlags(
  detail: ConversationDetail,
  summary: Pick<ConversationSummary, 'runtimeModelOverride' | 'effectiveModelRef'>,
): ConversationDetail {
  let next = detail
  if (summary.runtimeModelOverride === true) { if (next.runtimeModelOverride !== true) next = { ...next, runtimeModelOverride: true } }
  else if (Object.hasOwn(next, 'runtimeModelOverride')) { const { runtimeModelOverride: _, ...rest } = next; next = rest }
  if (typeof summary.effectiveModelRef === 'string' && summary.effectiveModelRef !== '') {
    if (next.effectiveModelRef !== summary.effectiveModelRef) next = { ...next, effectiveModelRef: summary.effectiveModelRef }
  } else if (Object.hasOwn(next, 'effectiveModelRef')) { const { effectiveModelRef: _, ...rest } = next; next = rest }
  return next
}

export function applySnapshot(previous: LiveState, snapshot: HelmxSnapshot): LiveState {
  if (
    typeof snapshot.bootId !== 'string' || !snapshot.bootId || !Number.isSafeInteger(snapshot.seq) || snapshot.seq < 0 ||
    !Array.isArray(snapshot.conversations) || !Array.isArray(snapshot.pendingAsks) || !Array.isArray(snapshot.plugins) || !Array.isArray(snapshot.ui) ||
    (snapshot.conversationLives !== undefined && !Array.isArray(snapshot.conversationLives)) ||
    (snapshot.pluginDocs !== undefined && !Array.isArray(snapshot.pluginDocs))
  ) throw new Error('Invalid kernel live snapshot format')
  const conversationLives: Record<number, ConversationLive> = {}
  for (const live of snapshot.conversationLives ?? []) {
    if (!isLiveShape(live)) throw new Error('Invalid kernel live snapshot format')
    conversationLives[live.conversationId] = live
  }
  const conversationDetails: Record<number, ConversationDetail> = {}
  const previousById = conversationIndex(previous.conversations)
  const conversations = snapshot.conversations.map((conv) => {
    const old = previousById.get(conv.id)
    return old && isStructurallyEqual(old, conv) ? old : conv
  }).sort(compareSummaries)
  const unchanged = conversations.length === previous.conversations.length && conversations.every((c, i) => c === previous.conversations[i])
  for (const conv of conversations) {
    const prev = previous.conversationDetails[conv.id]
    if (prev) {
      conversationDetails[conv.id] = withAuthoritativeSummaryFlags({
        ...prev, ...conv, stateChangeSeq: prev.stateChangeSeq, lastEntryId: prev.lastEntryId,
        ...(conv.contextUsage === undefined && prev.contextUsage !== undefined ? { contextUsage: prev.contextUsage } : {}),
      }, conv)
    }
  }
  const inactive = new Set(snapshot.plugins.filter((p) => !isPluginSummaryActive(p)).map((p) => p.id))
  const pluginDocs: Record<string, unknown> = {}
  for (const doc of snapshot.pluginDocs ?? []) {
    if (!doc || typeof doc !== 'object' || typeof doc.pluginId !== 'string' || typeof doc.name !== 'string') throw new Error('Invalid kernel live snapshot format')
    if (!inactive.has(doc.pluginId)) pluginDocs[`${doc.pluginId}/${doc.name}`] = doc.value
  }
  const hasNodes = Array.isArray(snapshot.nodes)
  return {
    ...emptyLiveState(), seq: snapshot.seq, conversations: unchanged ? previous.conversations : conversations,
    conversationDetails, conversationLives, pendingAsks: snapshot.pendingAsks, plugins: snapshot.plugins,
    uiContributions: snapshot.ui.filter((i) => !inactive.has(i.pluginId)), pluginDocs,
    nodes: hasNodes ? sortNodes(snapshot.nodes!) : [], nodesLoaded: hasNodes,
  }
}

export interface MergeConversationDetailOptions {
  /** The page was fetched with the current head cursor and is older than the window. */
  readonly olderPage?: boolean
  readonly newerPage?: boolean
  readonly replaceWindow?: boolean
  /** Cursor the page was fetched with (recorded so head trims keep `nextCursor` exact). */
  readonly cursor?: string
}

const compareEntries = (a: ConversationEntry, b: ConversationEntry): number => a.id - b.id

const sortEntries = (entries: ReadonlyArray<ConversationEntry>): ConversationEntry[] => [...entries].sort(compareEntries)

const omitPendingOverflow = (overflow: ReadonlySet<number>, id: number): ReadonlySet<number> => {
  if (!overflow.has(id)) return overflow
  const next = new Set(overflow)
  next.delete(id)
  return next
}

export function mergeConversationDetail(state: LiveState, detail: ConversationDetail, opts: MergeConversationDetailOptions = {}): LiveState {
  const olderPage = opts.olderPage === true
  const current = state.conversationDetails[detail.id]
  const pending = detail.newerCursor || opts.replaceWindow ? [] : state.pendingEntries[detail.id] ?? []
  const pendingOverflow = state.pendingEntryOverflow.has(detail.id)
  const prevWindow = readEntryWindow(current)
  const detailIds = new Set(detail.entries.map((e) => e.id))
  const preserveWindow = !opts.replaceWindow && (olderPage || opts.newerPage === true
    || (current !== undefined && current.entries.some((e) => detailIds.has(e.id)) && detail.nextCursor !== undefined))
  const pageEntries = new Map<number, ConversationEntry>()
  for (const e of [...detail.entries, ...pending]) pageEntries.set(e.id, e)
  const entries = new Map<number, ConversationEntry>()
  for (const e of preserveWindow ? [...detail.entries, ...(current?.entries ?? []), ...pending] : pageEntries.values()) entries.set(e.id, e)
  const sorted = sortEntries([...entries.values()])
  let nextEntries = sorted
  if (current) {
    const byId = new Map(current.entries.map((e) => [e.id, e]))
    const stabilized = sorted.map((e) => { const ex = byId.get(e.id); return ex && isStructurallyEqual(ex, e) ? ex : e })
    nextEntries = stabilized.length === current.entries.length && stabilized.every((e, i) => e === current.entries[i]) ? current.entries : stabilized
  }
  // Window bookkeeping: remember the fetched page, then enforce the entry/byte budget.
  const pageAnchor: EntryWindowAnchor | undefined = detail.entries.length > 0
    ? { first: detail.entries[0]!.id, before: olderPage ? opts.cursor : undefined, after: detail.nextCursor }
    : undefined
  const anchors = pageAnchor !== undefined ? recordPageAnchor(preserveWindow ? prevWindow.anchors : [], pageAnchor) : preserveWindow ? prevWindow.anchors : []
  const fit = fitEntryWindow({
    entries: nextEntries, pageEntries: sortEntries([...pageEntries.values()]), anchors, pageAnchor, pageCursor: detail.nextCursor, olderPage,
    newerTrimmed: preserveWindow && prevWindow.newerTrimmed, pendingOverflow: pendingOverflow && !opts.replaceWindow,
    headFallbackCursor: !olderPage && preserveWindow && current !== undefined ? current.nextCursor : detail.nextCursor,
  })
  nextEntries = fit.entries as ConversationEntry[]
  const tailWasTrimmed = olderPage && nextEntries.at(-1)?.id !== sorted.at(-1)?.id
  const newerCursor = olderPage ? (tailWasTrimmed ? undefined : current?.newerCursor) : detail.newerCursor
  const summary = conversationIndex(state.conversations).get(detail.id)
  const usage = summary?.contextUsage ?? detail.contextUsage
  const conversations = summary && usage !== undefined && summary.contextUsage === undefined
    ? changeSummary(state.conversations, summary.id, { ...summary, contextUsage: usage })
    : state.conversations
  const candidate = withAuthoritativeSummaryFlags({
    ...detail, ...(summary ?? {}),
    stateChangeSeq: olderPage && current ? current.stateChangeSeq : detail.stateChangeSeq,
    lastEntryId: olderPage && current ? current.lastEntryId : detail.lastEntryId,
    ...(usage !== undefined ? { contextUsage: usage } : {}),
    entries: nextEntries,
    nextCursor: fit.nextCursor,
    newerCursor,
  }, summary ?? detail)
  const windowState: EntryWindowState = { anchors: fit.anchors, bytes: fit.bytes, newerTrimmed: fit.newerTrimmed || newerCursor !== undefined, overflow: fit.overflow }
  const withWindow = withEntryWindow(candidate, windowState)
  const nextDetail = current && nextEntries === current.entries && isStructurallyEqual(current, withWindow) ? current : withWindow
  const hadPending = Object.hasOwn(state.pendingEntries, String(detail.id))
  if (conversations === state.conversations && !hadPending && !pendingOverflow && nextDetail === current) return state
  return {
    ...state, conversations,
    pendingEntries: hadPending ? omit(state.pendingEntries, String(detail.id)) : state.pendingEntries,
    pendingEntryOverflow: omitPendingOverflow(state.pendingEntryOverflow, detail.id),
    conversationDetails: nextDetail === current ? state.conversationDetails : { ...state.conversationDetails, [detail.id]: nextDetail },
  }
}

function upsertEntryStable(entries: ConversationEntry[], entry: ConversationEntry): ConversationEntry[] {
  const idx = entries.findIndex((i) => i.id === entry.id)
  if (idx < 0) return [...entries, entry]
  if (entries[idx] === entry) return entries
  const next = entries.slice()
  next[idx] = entry
  return next
}

function withLiveWindow(detail: ConversationDetail, entries: ReadonlyArray<ConversationEntry>, prev: EntryWindowState): ConversationDetail {
  const fit = fitLiveEntryWindow(entries, prev.anchors)
  const next: ConversationDetail = { ...detail, entries: fit.entries as ConversationEntry[], nextCursor: resolveHeadCursor(fit.anchors, fit.entries, detail.nextCursor) }
  return withEntryWindow(next, { anchors: fit.anchors, bytes: fit.bytes, newerTrimmed: prev.newerTrimmed, overflow: fit.overflow })
}

/**
 * Live entry append / in-place update. Once deep paging trimmed the live end (`newerTrimmed`)
 * only in-place updates land: newer entries belong to the unloaded side and come back through
 * a latest-page reload. Growth beyond the budget trims the head; an un-trimmable head flags
 * `overflow` so the store re-fetches the latest page.
 */
export function applyConversationEntry(state: LiveState, conversationId: number, entry: ConversationEntry, opts?: { bufferIfMissing?: boolean }): LiveState {
  const detail = state.conversationDetails[conversationId]
  if (detail) {
    const window = readEntryWindow(detail)
    const idx = detail.entries.findIndex((i) => i.id === entry.id)
    const known = idx >= 0
    if (!known && window.newerTrimmed) {
      return entry.kind !== 'pi.reset' ? state : { ...state, conversationDetails: {
        ...state.conversationDetails, [conversationId]: { ...detail, latestResetEntryId: entry.id },
      } }
    }
    if (known && detail.entries[idx] === entry) return state
    const next = withLiveWindow(detail, known ? detail.entries.map((e, i) => (i === idx ? entry : e)) : [...detail.entries, entry], window)
    return { ...state, conversationDetails: { ...state.conversationDetails, [conversationId]: next } }
  }
  if (opts?.bufferIfMissing !== true) return state
  const existing = state.pendingEntries[conversationId]
  if (existing !== undefined && existing.length >= PENDING_ENTRIES_LIMIT && !existing.some((e) => e.id === entry.id)) {
    // Keep the buffer bounded while the detail request hangs; the merge then marks the live end as unloaded.
    return state.pendingEntryOverflow.has(conversationId) ? state : { ...state, pendingEntryOverflow: new Set(state.pendingEntryOverflow).add(conversationId) }
  }
  const pending = existing ? upsertEntryStable(existing, entry) : [entry]
  return pending === existing ? state : { ...state, pendingEntries: { ...state.pendingEntries, [conversationId]: pending } }
}

export const clearPendingEntries = (state: LiveState, id: number): LiveState => {
  const hadPending = Object.hasOwn(state.pendingEntries, id)
  const hadOverflow = state.pendingEntryOverflow.has(id)
  if (!hadPending && !hadOverflow) return state
  return { ...state, ...(hadPending ? { pendingEntries: omit(state.pendingEntries, String(id)) } : {}), ...(hadOverflow ? { pendingEntryOverflow: omitPendingOverflow(state.pendingEntryOverflow, id) } : {}) }
}

export function evictConversationDetails(state: LiveState, conversationIds: Iterable<number>): LiveState {
  const drop = new Set<number>()
  for (const id of conversationIds) if (Object.hasOwn(state.conversationDetails, id) || Object.hasOwn(state.pendingEntries, id) || state.pendingEntryOverflow.has(id)) drop.add(id)
  if (drop.size === 0) return state
  const filterNum = <T>(src: Record<number, T>): { next: Record<number, T>; changed: boolean } => {
    const next: Record<number, T> = {}
    let changed = false
    for (const [k, v] of Object.entries(src)) { const n = Number(k); if (drop.has(n)) changed = true; else next[n] = v }
    return { next, changed }
  }
  const d = filterNum(state.conversationDetails)
  const p = filterNum(state.pendingEntries)
  const overflow = [...drop].reduce((set, id) => omitPendingOverflow(set, id), state.pendingEntryOverflow)
  return {
    ...state,
    ...(d.changed ? { conversationDetails: d.next } : {}),
    ...(p.changed ? { pendingEntries: p.next } : {}),
    ...(overflow !== state.pendingEntryOverflow ? { pendingEntryOverflow: overflow } : {}),
  }
}

export function applyTransientLiveFrame(state: LiveState, frame: HelmxTransientLiveFrame): LiveState {
  if (!frame || typeof frame !== 'object' || !isLiveShape((frame as { live?: unknown }).live)) throw new Error('Invalid transient conversation.live frame format')
  return { ...state, conversationLives: { ...state.conversationLives, [frame.live.conversationId]: frame.live } }
}

export function applyTransientLiveDeltaFrame(state: LiveState, frame: HelmxTransientLiveDeltaFrame): LiveState {
  const delta = frame && typeof frame === 'object' ? (frame as { delta?: unknown }).delta : undefined
  if (!delta || typeof delta !== 'object' || typeof (delta as { conversationId?: unknown }).conversationId !== 'number') {
    throw new Error('Invalid transient conversation.live.delta frame format')
  }
  const id = (delta as { conversationId: number }).conversationId
  return { ...state, conversationLives: { ...state.conversationLives, [id]: applyConversationLiveDelta(state.conversationLives[id], delta) } }
}

export function parseResumedConversationLives(frame: HelmxResumedFrame): Record<number, ConversationLive> | null {
  if (!frame || typeof frame !== 'object') throw new Error('Invalid kernel live resumed format')
  if (frame.conversationLives === undefined) return null
  if (!Array.isArray(frame.conversationLives)) throw new Error('Invalid kernel live resumed format')
  const lives: Record<number, ConversationLive> = {}
  for (const live of frame.conversationLives) {
    if (!isLiveShape(live)) throw new Error('Invalid kernel live resumed format')
    lives[live.conversationId] = live
  }
  return lives
}

export const applyResumedConversationLives = (state: LiveState, conversationLives: Record<number, ConversationLive>): LiveState =>
  Object.keys(conversationLives).length === 0 && Object.keys(state.conversationLives).length === 0 ? state : { ...state, conversationLives }

export interface ApplyEventOptions { readonly pendingDetailIds?: ReadonlySet<number> }

export function applyEventFrame(state: LiveState, frame: HelmxEventFrame, opts?: ApplyEventOptions): LiveState {
  if (!Number.isSafeInteger(frame.seq) || !frame.event || typeof frame.event.type !== 'string') throw new Error('Invalid live event format')
  if (frame.seq <= state.seq) return state
  if (state.seq < 0 || frame.seq !== state.seq + 1) throw new Error('Live event sequence gap; re-syncing')
  const next = { ...state, seq: frame.seq }
  const event = frame.event
  switch (event.type) {
    case 'conversation.upsert':
      if ('conversation' in event) {
        const conv = event.conversation
        next.conversations = changeSummary(state.conversations, conv.id, conv)
        const existingDetail = state.conversationDetails[conv.id]
        if (existingDetail) {
          next.conversationDetails = {
            ...state.conversationDetails,
            [conv.id]: withAuthoritativeSummaryFlags({ ...existingDetail, ...conv, stateChangeSeq: existingDetail.stateChangeSeq, lastEntryId: existingDetail.lastEntryId }, conv),
          }
        }
        if (conv.status !== 'working' && conv.status !== 'blocked') {
          const live = state.conversationLives[conv.id]
          next.conversationLives = live && (live.queuedInputs?.length ?? 0) > 0
            ? { ...state.conversationLives, [conv.id]: queueOnlyLive(live) }
            : omit(state.conversationLives, String(conv.id))
        }
      }
      break
    case 'conversation.deleted':
      if ('conversationId' in event) {
        const id = event.conversationId
        next.conversations = changeSummary(state.conversations, id)
        next.conversationDetails = omit(state.conversationDetails, String(id))
        next.pendingEntries = omit(state.pendingEntries, String(id))
        next.pendingEntryOverflow = omitPendingOverflow(state.pendingEntryOverflow, id)
        next.conversationLives = omit(state.conversationLives, String(id))
        next.pendingAsks = state.pendingAsks.filter((a) => a.conversationId !== id)
      }
      break
    case 'conversation.entry':
      if ('entry' in event) return applyConversationEntry(next, event.conversationId, event.entry, { bufferIfMissing: opts?.pendingDetailIds?.has(event.conversationId) === true })
      break
    case 'ask.upsert':
      if ('ask' in event) next.pendingAsks = event.ask.status === 'pending' ? upsert(state.pendingAsks, event.ask) : state.pendingAsks.filter((a) => a.id !== event.ask.id)
      break
    case 'ask.resolved':
      if ('askId' in event) next.pendingAsks = state.pendingAsks.filter((a) => a.id !== event.askId)
      break
    case 'plugin.changed':
      if ('plugin' in event) {
        const pid = event.plugin.id
        const prevPlugin = state.plugins.find((p) => p.id === pid)
        const prevUi = state.uiContributions.filter((i) => i.pluginId === pid)
        const nextUi = Array.isArray(event.ui) ? event.ui : []
        const configOnly = Array.isArray(event.ui) && isConfigOnlyPluginChange(prevPlugin, prevUi, event.plugin, nextUi)
        const active = isPluginSummaryActive(event.plugin)
        next.plugins = upsert(state.plugins, event.plugin)
        if (!active || !configOnly) {
          next.uiContributions = active ? [...state.uiContributions.filter((i) => i.pluginId !== pid), ...nextUi] : state.uiContributions.filter((i) => i.pluginId !== pid)
          next.pluginDocs = Object.fromEntries(Object.entries(state.pluginDocs).filter(([k]) => !k.startsWith(`${pid}/`)))
        }
      }
      break
    case 'plugin.doc.updated':
      if ('doc' in event && state.plugins.some((p) => p.id === event.doc.pluginId && isPluginSummaryActive(p))) {
        next.pluginDocs = { ...state.pluginDocs, [`${event.doc.pluginId}/${event.doc.name}`]: event.doc.value }
      }
      break
    case 'node.changed':
      if ('node' in event) {
        next.nodes = event.removed === true ? state.nodes.filter((i) => i.id !== event.node.id) : sortNodes(upsert(state.nodes, event.node))
        next.nodesLoaded = true
      }
      break
  }
  return next
}

export interface SseCursor { bootId: string; seq: number }
export interface SseMessage { event: string; data: string }

export class SseParser {
  private buffer = ''
  private scanFrom = 0
  private eventName = 'message'
  private data: string[] = []
  private dataBytes = 0
  constructor(private readonly onMessage: (message: SseMessage) => void) {}
  push(chunk: string): void {
    if (!chunk) return
    this.buffer += chunk
    let cursor = 0
    let idx = this.buffer.indexOf('\n', this.scanFrom)
    while (idx >= 0) {
      const end = idx > cursor && this.buffer.charCodeAt(idx - 1) === 13 ? idx - 1 : idx
      if (end - cursor + this.dataBytes > 4 * 1024 * 1024) throw new Error('Live events exceeded the client receive limit')
      const line = this.buffer.slice(cursor, end)
      cursor = idx + 1
      if (line === '') {
        if (this.data.length) this.onMessage({ event: this.eventName, data: this.data.join('\n') })
        this.eventName = 'message'; this.data = []; this.dataBytes = 0
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':')
        const name = colon < 0 ? line : line.slice(0, colon)
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
        if (name === 'event') this.eventName = value
        else if (name === 'data') { this.data.push(value); this.dataBytes += Math.max(16, value.length + 1) }
      }
      idx = this.buffer.indexOf('\n', cursor)
    }
    if (cursor > 0) this.buffer = this.buffer.slice(cursor)
    if (this.buffer.length + this.dataBytes > 4 * 1024 * 1024) throw new Error('Live events exceeded the client receive limit')
    this.scanFrom = this.buffer.length
  }
}

export const sseClientTimings = { idleTimeoutMs: 30_000, staleWakeupMs: 20_000, reconnectBaseMs: 1_000, reconnectCapMs: 10_000, reconnectJitterMs: 250 }
const DEFAULT_SSE_CLIENT_TIMINGS = { ...sseClientTimings }
export const patchSseClientTimings = (patch: Partial<typeof sseClientTimings>): void => { Object.assign(sseClientTimings, patch) }
export const resetSseClientTimings = (): void => { Object.assign(sseClientTimings, DEFAULT_SSE_CLIENT_TIMINGS) }

export type SseIdleRead = { kind: 'chunk'; chunk: ReadableStreamReadResult<Uint8Array> } | { kind: 'idle' }

export async function readSseChunkWithDeadline(reader: ReadableStreamDefaultReader<Uint8Array>, idleTimeoutMs: number, signal?: AbortSignal): Promise<SseIdleRead> {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const racers: Array<Promise<SseIdleRead>> = [
      reader.read().then((chunk): SseIdleRead => ({ kind: 'chunk', chunk })),
      new Promise<SseIdleRead>((resolve) => { timer = setTimeout(() => resolve({ kind: 'idle' }), idleTimeoutMs) }),
    ]
    if (signal) {
      racers.push(new Promise<SseIdleRead>((_, reject) => {
        onAbort = () => reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
        signal.addEventListener('abort', onAbort, { once: true })
      }))
    }
    return await Promise.race(racers)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}
