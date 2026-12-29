import { isQuiet } from './quiet-turn.js'
import {
  applyConversationLiveDelta,
  collectBackgroundBadgePanels,
  conversationTrackingCandidates,
  conversationWorkingSetTargets,
  createPluginBackgroundActivityProjection,
  OVERVIEW_CARD_META_SLOT,
  parsePluginUiContribution,
  RECENT_CONVERSATION_ROOTS,
  sameJsonValue,
  selectConversationWorkingSet,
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
  entryEnd,
  PENDING_ENTRIES_LIMIT,
  ENTRY_WINDOW_MAX_BYTES, estimateEntryBytes, sumEntryBytes,
  readEntryWindow,
  recordPageAnchor,
  resolveHeadCursor,
  withEntryWindow,
  type EntryWindowAnchor,
  type EntryWindowState,
} from '../conversation/entry-window-model.js'
import { filterRewoundEntries } from '../conversation/timeline-entries.js'
import { compactLiveProcess } from '../conversation/live-process-window.js'
import { changeSummary, compareSummaries, conversationIndex, summaryChange } from './conversation-index.js'
import { sameRecord } from './structural-equal.js'

export { isPluginSummaryActive, type PluginActivityLike }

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

export function retainConversationWorkingSet(state: LiveState, retained: ReadonlySet<number>): LiveState {
  if (state.conversations.length <= RECENT_CONVERSATION_ROOTS) return state
  const byId = conversationIndex(state.conversations)
  const trackingDocs = state.uiContributions.flatMap(raw => {
    if (raw.surface !== 'plugin.slot') return []
    const slot = parsePluginUiContribution(raw)
    return slot?.surface === 'plugin.slot' && slot.spec.target === OVERVIEW_CARD_META_SLOT && slot.spec.trackingDoc
      ? [state.pluginDocs[`${slot.pluginId}/${slot.spec.trackingDoc}`]] : []
  })
  const background = createPluginBackgroundActivityProjection({ panels: collectBackgroundBadgePanels(state.uiContributions), pluginDocs: state.pluginDocs })
  const changed = summaryChange(state.conversations)?.after?.id
  const ids = selectConversationWorkingSet({
    ordered: state.conversations, read: id => byId.get(id), targets: conversationWorkingSetTargets(state.uiContributions),
    required: [...retained, ...conversationTrackingCandidates(trackingDocs), ...(changed === undefined ? [] : [changed])],
    isActive: summary => summary.status === 'working' || summary.status === 'blocked' || summary.status === 'error' ||
      summary.pendingAskCount > 0 || summary.contextUsage?.compacting === true || background.has(summary),
    hasGroupMembership: summary => summary.hasGroupMembership === true,
  })
  return ids.size === state.conversations.length ? state : { ...state, conversations: state.conversations.filter(summary => ids.has(summary.id)) }
}

export const emptyLiveState = (): LiveState => ({
  seq: -1, conversations: [], conversationDetails: {}, pendingEntries: {}, pendingEntryOverflow: EMPTY_PENDING_OVERFLOW, conversationLives: {},
  pendingAsks: [], plugins: [], uiContributions: [], pluginDocs: {}, nodes: [], nodesLoaded: false,
})

export const sortNodes = (list: NodeInfo[]): NodeInfo[] =>
  [...list].sort((a, b) => Number(b.id === 'local') - Number(a.id === 'local') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

const upsert = <T extends { id: string | number }>(list: T[], item: T): T[] => [...list.filter((v) => v.id !== item.id), item]
// Keep unaffected maps referentially stable across snapshots, event frames and cache eviction.
export function withoutKeys<K extends string | number, T>(source: Record<K, T>, keys: Iterable<K>): Record<K, T> {
  let next: Record<K, T> | undefined
  for (const key of keys) {
    if (!Object.hasOwn(source, key)) continue
    next ??= { ...source }
    delete next[key]
  }
  return next ?? source
}

export function sameClientHashes(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  if (a === b) return true
  return !!a && !!b && sameRecord(a, b)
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
  return withoutKeys(prev, Object.keys(prev).filter(key => {
    const id = extractDocErrorPluginId(key)
    return id !== undefined && pluginIds.has(id)
  }))
}

export interface PluginChanges {
  inactivePluginIds: Set<string>
  invalidatedDocPluginIds: Set<string>
  activePluginIds: Set<string>
}

// A snapshot replaces global documents. A catalog refresh has only metadata and must detect
// structural changes itself, keeping cached documents on config-only updates.
export function pluginChanges(
  previous: ReadonlyMap<string, PluginSummary>, plugins: readonly PluginSummary[], source: 'snapshot' | 'catalog',
): PluginChanges {
  const activePluginIds = new Set<string>()
  const inactivePluginIds = new Set(previous.keys())
  const invalidatedDocPluginIds = new Set<string>()
  for (const plugin of plugins) {
    const { id } = plugin
    if (!isPluginSummaryActive(plugin)) { inactivePluginIds.add(id); continue }
    activePluginIds.add(id)
    inactivePluginIds.delete(id)
    const old = previous.get(id)
    if (!old || !isPluginSummaryActive(old) || !sameClientHashes(old.clientHashes, plugin.clientHashes) ||
        (source === 'catalog' && old !== plugin && !sameNonConfigPluginMetadata(old, plugin))) invalidatedDocPluginIds.add(id)
  }
  for (const id of inactivePluginIds) invalidatedDocPluginIds.add(id)
  return { activePluginIds, inactivePluginIds, invalidatedDocPluginIds }
}

export function reconcilePluginsState(state: LiveState, nextPlugins: readonly PluginSummary[]) {
  const previous = new Map(state.plugins.map(p => [p.id, p]))
  const merged = nextPlugins.map(incoming => {
    const old = previous.get(incoming.id)
    return old && sameJsonValue(old, incoming) ? old : incoming
  })
  const changes = pluginChanges(previous, merged, 'catalog')
  const isInactive = (id: string) => {
    if (changes.activePluginIds.has(id)) return false
    // A plugin may already have disappeared from the list while its docs or UI are still cached.
    changes.inactivePluginIds.add(id)
    changes.invalidatedDocPluginIds.add(id)
    return true
  }
  const ui = state.uiContributions.filter(item => !isInactive(item.pluginId))
  const pluginDocs = withoutKeys(state.pluginDocs, Object.keys(state.pluginDocs).filter(key => {
    const id = key.slice(0, Math.max(0, key.lastIndexOf('/')))
    return !id || isInactive(id) || changes.invalidatedDocPluginIds.has(id)
  }))
  const plugins = merged.length === state.plugins.length && merged.every((p, i) => p === state.plugins[i]) ? state.plugins : merged
  const uiContributions = ui.length === state.uiContributions.length ? state.uiContributions : ui
  const unchanged = plugins === state.plugins && uiContributions === state.uiContributions && pluginDocs === state.pluginDocs
  return { state: unchanged ? state : { ...state, plugins, uiContributions, pluginDocs }, ...changes }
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
  if ('quiet' in next && !isQuiet(summary)) { const { quiet: _, ...rest } = next; next = rest }
  if (summary.runtimeModelOverride === true) { if (next.runtimeModelOverride !== true) next = { ...next, runtimeModelOverride: true } }
  else if (Object.hasOwn(next, 'runtimeModelOverride')) { const { runtimeModelOverride: _, ...rest } = next; next = rest }
  if (typeof summary.effectiveModelRef === 'string' && summary.effectiveModelRef !== '') {
    if (next.effectiveModelRef !== summary.effectiveModelRef) next = { ...next, effectiveModelRef: summary.effectiveModelRef }
  } else if (Object.hasOwn(next, 'effectiveModelRef')) { const { effectiveModelRef: _, ...rest } = next; next = rest }
  return next
}

export function applySnapshot(previous: LiveState, snapshot: HelmxSnapshot): LiveState {
  if (
    !snapshot || typeof snapshot.bootId !== 'string' || !snapshot.bootId || !Number.isSafeInteger(snapshot.seq) || snapshot.seq < 0 ||
    !Array.isArray(snapshot.conversations) || !Array.isArray(snapshot.pendingAsks) || !Array.isArray(snapshot.plugins) || !Array.isArray(snapshot.ui) ||
    (snapshot.conversationLives !== undefined && !Array.isArray(snapshot.conversationLives)) ||
    (snapshot.pluginDocs !== undefined && !Array.isArray(snapshot.pluginDocs))
  ) throw new Error('Invalid kernel live snapshot format')
  const conversationLives = indexLives(snapshot.conversationLives ?? [], 'Invalid kernel live snapshot format')
  const conversationDetails: Record<number, ConversationDetail> = snapshot.conversationCoverage === 'sparse' ? { ...previous.conversationDetails } : {}
  const previousById = conversationIndex(previous.conversations)
  const conversations = snapshot.conversations.map((conv) => {
    const old = previousById.get(conv.id)
    return old && sameJsonValue(old, conv) ? old : conv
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
  readonly reading?: boolean
  readonly requestTailId?: number
  /** Cursor the page was fetched with (recorded so head trims keep `nextCursor` exact). */
  readonly cursor?: string
}

const compareEntries = (a: ConversationEntry, b: ConversationEntry): number => a.id - b.id

const sortEntries = (entries: ReadonlyArray<ConversationEntry>): ConversationEntry[] => [...entries].sort(compareEntries)

export function mergeConversationDetail(state: LiveState, detail: ConversationDetail, opts: MergeConversationDetailOptions = {}): LiveState {
  const olderPage = opts.olderPage === true
  const current = state.conversationDetails[detail.id]
  const pending = olderPage || detail.newerCursor ? [] : state.pendingEntries[detail.id] ?? []
  const pendingOverflow = state.pendingEntryOverflow.has(detail.id)
  const prevWindow = readEntryWindow(current)
  const detailIds = new Set(detail.entries.map((e) => e.id))
  const preserveWindow = !opts.replaceWindow && (olderPage || opts.newerPage === true
    || (current !== undefined && current.entries.some((e) => detailIds.has(e.id)) && detail.nextCursor !== undefined))
  // HTTP is authoritative for every ID covered by a projection, including the steps
  // omitted inside each process range. Only keep events received beyond its watermark.
  const first = detail.entries[0]?.id
  let through = 0
  const pageEntries = new Map<number, ConversationEntry>()
  for (const e of detail.entries) {
    through = Math.max(through, entryEnd(e))
    pageEntries.set(e.id, e)
  }
  for (const e of pending) if (e.id > through) pageEntries.set(e.id, e)
  // A refresh can be overtaken by SSE, even when the server returned its entire history.
  // Keep a local process range intact when it crosses the page watermark.
  if (current && !olderPage && !detail.newerCursor && !prevWindow.newerTrimmed) {
    for (const entry of current.entries) {
      if (entryEnd(entry) <= through) continue
      if (entry.id <= through) {
        for (const id of pageEntries.keys()) if (id >= entry.id && id <= through) pageEntries.delete(id)
      } else if (entry.id <= (opts.requestTailId ?? Infinity)) continue
      pageEntries.set(entry.id, entry)
    }
  }
  const entries = new Map(pageEntries)
  if (preserveWindow && current) {
    for (const e of current.entries) {
      if (first === undefined || entryEnd(e) < first || e.id > through ||
          (olderPage && e.kind === 'pi.tool-result' && entries.get(e.id)?.kind === e.kind)) entries.set(e.id, e)
    }
  }
  const sorted = sortEntries([...entries.values()])
  let nextEntries = sorted
  if (current) {
    const byId = new Map(current.entries.map((e) => [e.id, e]))
    const stabilized = sorted.map((e) => { const ex = byId.get(e.id); return ex && sameJsonValue(ex, e) ? ex : e })
    nextEntries = stabilized.length === current.entries.length && stabilized.every((e, i) => e === current.entries[i]) ? current.entries : stabilized
  }
  // Window bookkeeping: remember the fetched page, then enforce the entry/byte budget.
  const pageAnchor: EntryWindowAnchor | undefined = detail.entries.length > 0
    ? { first: detail.entries[0]!.id, before: olderPage ? opts.cursor : undefined, after: detail.nextCursor }
    : undefined
  const anchors = pageAnchor !== undefined ? recordPageAnchor(preserveWindow ? prevWindow.anchors : [], pageAnchor) : preserveWindow ? prevWindow.anchors : []
  const fit = fitEntryWindow({
    entries: nextEntries, pageEntries: sortEntries([...pageEntries.values()]), anchors, pageAnchor, pageCursor: detail.nextCursor, olderPage,
    newerTrimmed: preserveWindow && prevWindow.newerTrimmed, pendingOverflow,
    headFallbackCursor: !olderPage && preserveWindow && current !== undefined ? current.nextCursor : detail.nextCursor,
  })
  nextEntries = fit.entries as ConversationEntry[]
  const head = current?.entries[0]
  if (opts.reading && current && head && !nextEntries.some(e => e.id === head.id) &&
      (detail.latestResetEntryId ?? 0) <= (current.latestResetEntryId ?? 0) && !detail.entries.some(e => e.kind === 'helmx.rewind')) {
    const frozen = withEntryWindow(current, { ...prevWindow, newerTrimmed: true, overflow: false })
    return { ...clearPendingEntries(state, detail.id), conversationDetails: { ...state.conversationDetails, [detail.id]: frozen } }
  }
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
  const nextDetail = current && nextEntries === current.entries && sameJsonValue(current, withWindow) ? current : withWindow
  const cleared = clearPendingEntries(state, detail.id)
  if (conversations === state.conversations && nextDetail === current) return cleared
  return {
    ...cleared, conversations,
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

function withLiveWindow(detail: ConversationDetail, entries: readonly ConversationEntry[], prev: EntryWindowState, reading = false): ConversationDetail {
  const fit = fitLiveEntryWindow(entries, prev.anchors)
  if (fit.overflow || (reading && fit.entries[0] !== entries[0])) {
    // Freeze even if the rebase stalls. Only follow the live end when nobody is reading history.
    return withEntryWindow(detail, { ...prev, newerTrimmed: true, overflow: !reading })
  }
  const next: ConversationDetail = { ...detail, entries: fit.entries as ConversationEntry[], nextCursor: resolveHeadCursor(fit.anchors, fit.entries, detail.nextCursor) }
  return withEntryWindow(next, { anchors: fit.anchors, bytes: fit.bytes, newerTrimmed: prev.newerTrimmed, overflow: fit.overflow })
}

/**
 * Live entry append / in-place update. Once deep paging trimmed the live end (`newerTrimmed`)
 * only in-place updates land: newer entries belong to the unloaded side and come back through
 * a latest-page reload. Growth beyond the budget trims the head; an un-trimmable head flags
 * `overflow` so the store re-fetches the latest page.
 */
export function applyConversationEntry(state: LiveState, conversationId: number, entry: ConversationEntry, opts?: { detailPending?: boolean; reading?: boolean }): LiveState {
  const detail = state.conversationDetails[conversationId]
  if (detail) {
    const window = readEntryWindow(detail)
    const idx = detail.entries.findIndex((i) => i.id === entry.id)
    const known = idx >= 0
    if (entry.kind === 'helmx.rewind') {
      // A late HTTP page must never resurrect a rewritten range.
      const kept = filterRewoundEntries([...detail.entries, entry])
      const changed = withLiveWindow(detail, kept, window)
      return { ...state, conversationDetails: { ...state.conversationDetails, [conversationId]: changed } }
    }
    if (!known && window.newerTrimmed) {
      if (entry.kind === 'pi.reset') return { ...state, conversationDetails: {
        ...state.conversationDetails, [conversationId]: { ...detail, latestResetEntryId: entry.id },
      } }
      return opts?.detailPending ? bufferEntry(state, conversationId, entry) : state
    }
    if (known && detail.entries[idx] === entry) return state
    const tail = detail.entries.at(-1)
    if (known && detail.entries[idx]!.kind === 'helmx.process') return state
    if (!known && tail && entry.id <= entryEnd(tail)) return state
    const appended = known ? detail.entries.toSpliced(idx, 1, entry) : [...detail.entries, entry]
    // Keep incoming records individually mergeable until the dialogue watermark is known.
    const entries = entry.kind === 'pi.tool-result' && !known && !opts?.reading && !opts?.detailPending
      ? compactLiveProcess(appended, state.uiContributions) : appended
    const next = withLiveWindow(detail, entries, window, opts?.reading)
    return { ...state, conversationDetails: { ...state.conversationDetails, [conversationId]: next } }
  }
  return opts?.detailPending ? bufferEntry(state, conversationId, entry) : state
}

function bufferEntry(state: LiveState, conversationId: number, entry: ConversationEntry) {
  const existing = state.pendingEntries[conversationId]
  if (state.pendingEntryOverflow.has(conversationId)) return state
  if ((existing && existing.length >= PENDING_ENTRIES_LIMIT && !existing.some(e => e.id === entry.id)) ||
      sumEntryBytes(existing ?? []) + estimateEntryBytes(entry) > ENTRY_WINDOW_MAX_BYTES) {
    // Keep the buffer bounded while the detail request hangs; the merge then marks the live end as unloaded.
    return { ...state, pendingEntryOverflow: new Set(state.pendingEntryOverflow).add(conversationId) }
  }
  const pending = existing ? upsertEntryStable(existing, entry) : [entry]
  return pending === existing ? state : { ...state, pendingEntries: { ...state.pendingEntries, [conversationId]: pending } }
}

function discardEntries(state: LiveState, ids: readonly number[], evict: boolean): LiveState {
  const conversationDetails = evict ? withoutKeys(state.conversationDetails, ids) : state.conversationDetails
  const pendingEntries = withoutKeys(state.pendingEntries, ids)
  const overflow = state.pendingEntryOverflow
  const pendingEntryOverflow = ids.some(id => overflow.has(id)) ? new Set(overflow) : undefined
  if (!pendingEntryOverflow && conversationDetails === state.conversationDetails && pendingEntries === state.pendingEntries) return state
  if (pendingEntryOverflow) for (const id of ids) pendingEntryOverflow.delete(id)
  return { ...state, conversationDetails, pendingEntries, pendingEntryOverflow: pendingEntryOverflow ?? overflow }
}

export const clearPendingEntries = (state: LiveState, id: number): LiveState => discardEntries(state, [id], false)
export const evictConversationDetails = (state: LiveState, ids: Iterable<number>): LiveState => discardEntries(state, [...ids], true)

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
  return indexLives(frame.conversationLives, 'Invalid kernel live resumed format')
}

function indexLives(items: readonly ConversationLive[], error: string) {
  const lives: Record<number, ConversationLive> = {}
  for (const live of items) {
    if (!isLiveShape(live)) throw new Error(error)
    lives[live.conversationId] = live
  }
  return lives
}

export const applyResumedConversationLives = (state: LiveState, conversationLives: Record<number, ConversationLive>): LiveState =>
  Object.keys(conversationLives).length === 0 && Object.keys(state.conversationLives).length === 0 ? state : { ...state, conversationLives }

export function removeConversation(state: LiveState, id: number): LiveState {
  return evictConversationDetails({
    ...state,
    conversations: changeSummary(state.conversations, id),
    conversationLives: withoutKeys(state.conversationLives, [id]),
    pendingAsks: state.pendingAsks.filter(ask => ask.conversationId !== id),
  }, [id])
}

export interface ApplyEventOptions { readonly pendingDetailIds?: Pick<ReadonlySet<number>, 'has'>; readonly reading?: boolean }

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
            : withoutKeys(state.conversationLives, [conv.id])
        }
      }
      break
    case 'conversation.deleted':
      if ('conversationId' in event) return removeConversation(next, event.conversationId)
      break
    case 'conversation.entry':
      if ('entry' in event) return applyConversationEntry(next, event.conversationId, event.entry, { detailPending: opts?.pendingDetailIds?.has(event.conversationId) === true, reading: opts?.reading })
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
