import type { ConversationSummaryState } from '@helmx/plugin-client'
import { CoreRpcError, type ConversationSummary } from '@helmx/protocol/browser'
import { coreRpc } from '../api.js'
import { conversationIndex } from '../conversation-index.js'
import { errorText } from '../error-text.js'
import type { HelmxExternalStore } from '../helmx-store.js'
import { sseClientTimings, type SseCursor } from '../live-state.js'

const BATCH_SIZE = 32
const MISSING: ConversationSummaryState = { missing: true }

function batches(ids: readonly number[]) {
  return Array.from({ length: Math.ceil(ids.length / BATCH_SIZE) }, (_, i) => ids.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE))
}

function covers(watermark: SseCursor, cursor: SseCursor) {
  return watermark.bootId === cursor.bootId && watermark.seq >= cursor.seq
}

type Listener = () => void
interface Subscription {
  listeners: Set<Listener>
  published?: ConversationSummaryState
  cold?: { state: ConversationSummaryState; watermark: SseCursor }
  loadError?: ConversationSummaryState
  frame?: { seq: number; deleted: boolean }
}
interface Verification {
  signal: AbortSignal
  apply: (id: number, summary: ConversationSummary | undefined, seq: number) => void
}
interface Batch {
  controller: AbortController
  ids: Set<number>
  verifying: boolean
}

export function createConversationSummaryCache(store: HelmxExternalStore) {
  const subscriptions = new Map<number, Subscription>()
  const pending = new Map<number, Batch>()
  const liveStates = new WeakMap<ConversationSummary, ConversationSummaryState>()
  let session = new AbortController()
  let scheduled = false
  let observed = false

  async function readPage(ids: number[], ...signals: AbortSignal[]) {
    const signal = AbortSignal.any([session.signal, AbortSignal.timeout(sseClientTimings.idleTimeoutMs), ...signals])
    const expected = store.sseCursor ?? store.getConversationSnapshotCursor()
    signal.throwIfAborted()
    const page = await coreRpc.call('conversations.list', { conversationIds: ids, limit: ids.length, withWatermark: true }, { signal })
    signal.throwIfAborted()
    const watermark = page?.watermark
    if (!watermark || typeof watermark.bootId !== 'string' || !watermark.bootId || !Number.isSafeInteger(watermark.seq) ||
        watermark.seq < 0 || !Array.isArray(page.conversations) || page.nextCursor !== undefined) {
      throw new CoreRpcError('invalid_response', 'Invalid scoped conversation summary page or watermark', 502)
    }
    const bootId = store.sseCursor?.bootId ?? store.getAuthSlice().kernelBootId
    if (!store.getAuthenticated() || (bootId !== null && bootId !== watermark.bootId) || (expected && !covers(watermark, expected))) {
      throw new CoreRpcError('conversation_query_rows_changed', 'The connection changed while reading conversation summaries', 409)
    }
    const byId = new Map(page.conversations.map(summary => [summary.id, summary]))
    if (byId.size !== page.conversations.length || [...byId.keys()].some(id => !ids.includes(id))) {
      throw new CoreRpcError('invalid_response', 'Unexpected result for a scoped conversation summary read', 502)
    }
    return { byId, watermark }
  }

  async function readConversationSummaries(ids: readonly number[]): Promise<ReadonlyMap<number, ConversationSummary>> {
    // Mutations need a fresh read, even when a view is retaining an older result.
    const { signal } = session
    const pages = []
    for (const batch of batches([...new Set(ids)])) {
      pages.push(await readPage(batch))
      signal.throwIfAborted()
    }
    const summaries = new Map<number, ConversationSummary>()
    for (const { byId, watermark } of pages) {
      for (const [id, summary] of byId) if (!store.isConversationQueryRowObsolete(id, watermark)) summaries.set(id, summary)
    }
    return summaries
  }

  const summaryState = (id: number, list: boolean): ConversationSummaryState | undefined => {
    if (session.signal.aborted || !store.getAuthenticated()) return
    const entry = subscriptions.get(id)
    if (entry && (entry.frame?.deleted || store.isConversationKnownDeleted(id))) return MISSING
    if (entry?.cold) return entry.cold.state
    const summary = list ? conversationIndex(store.getState().conversationList).get(id) : store.getConversationSummary(id)
    if (!summary) return entry?.loadError
    let state = liveStates.get(summary)
    if (!state) liveStates.set(summary, state = { summary })
    return state
  }

  const getConversationSummaryState = (id: number) => summaryState(id, false)

  function publish(id: number, entry: Subscription): void {
    if (!entry.listeners.size) return
    const state = getConversationSummaryState(id)
    if (!state && !pending.has(id)) scheduleRead()
    if (state === entry.published) return
    entry.published = state
    for (const listener of entry.listeners) listener()
  }

  function cancel(id: number): void {
    const batch = pending.get(id)
    if (!batch) return
    pending.delete(id)
    batch.ids.delete(id)
    if (!batch.ids.size) batch.controller.abort()
  }

  async function load(ids: number[], verification?: Verification) {
    const batch: Batch = { controller: new AbortController(), ids: new Set(ids), verifying: !!verification }
    for (const id of ids) pending.set(id, batch)
    const { signal } = session
    const signals = verification ? [verification.signal, batch.controller.signal] : [batch.controller.signal]
    const result = await readPage(ids, ...signals).catch(error => ({ loadError: errorText(error) }))
    if (signal.aborted) return
    store.runInBatch(() => {
      const retained = verification && store.collectConversationSnapshotTargets()
      for (const id of batch.ids) {
        pending.delete(id)
        if (verification?.signal.aborted) continue
        const entry = subscriptions.get(id)
        if ('loadError' in result) {
          // A failed snapshot check leaves subscribers unresolved. publish() schedules their own read once.
          if (!verification && entry && !getConversationSummaryState(id)) entry.loadError = result
        } else {
          const { watermark, byId } = result
          const summary = byId.get(id)
          const latest = entry?.cold && covers(entry.cold.watermark, watermark)
            ? entry.cold : { watermark, state: summary ? { summary } : MISSING }
          if (entry && (entry.frame?.seq ?? -1) <= latest.watermark.seq) entry.cold = latest
          if (retained?.has(id)) verification?.apply(id, latest.state.summary, latest.watermark.seq)
        }
      }
    })
    // A multi-ID subscriber must see the entire page on its first notification.
    for (const id of batch.ids) {
      const entry = subscriptions.get(id)
      if (entry) publish(id, entry)
    }
  }

  function scheduleRead(): void {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      const { authenticated, ssePhase } = store.getAuthSlice()
      if (session.signal.aborted || !authenticated || ssePhase === 'reconnecting' || ssePhase === 'connecting') return
      const ids = [...subscriptions].filter(([id, entry]) => entry.listeners.size && !pending.has(id) && !getConversationSummaryState(id)).map(([id]) => id)
      for (const batch of batches(ids)) void load(batch)
    })
  }

  const verifySnapshot = (ids: number[], signal: AbortSignal, apply: Verification['apply']) =>
    Promise.all(batches(ids).map(batch => load(batch, { signal, apply })))
  const cancelSnapshotVerification = (id: number): void => { if (pending.get(id)?.verifying) cancel(id) }

  // Even an identical upsert advances the watermark for this ID.
  function observeFrame(id: number, seq: number, deleted: boolean): void {
    cancelSnapshotVerification(id)
    const entry = subscriptions.get(id)
    if (!entry) return
    observed = true
    entry.frame = { seq, deleted }
    if (entry.cold && (deleted || entry.cold.watermark.seq < seq)) entry.cold = undefined
    entry.loadError = undefined
  }

  function reset(scope: 'snapshot' | 'logout' | 'reconnecting', snapshot?: SseCursor) {
    session.abort()
    if (scope !== 'logout') session = new AbortController()
    pending.clear()
    observed = true
    for (const [id, entry] of subscriptions) {
      entry.loadError = undefined
      if (scope === 'reconnecting') continue
      if (!snapshot || !entry.cold || !covers(entry.cold.watermark, snapshot)) entry.cold = undefined
      entry.frame = undefined
      if (scope === 'logout') publish(id, entry)
    }
  }
  store.requests.onSessionReset = reset
  store.zustand.subscribe(({ auth, summaryById }, previous) => {
    if (!observed && auth === previous.auth && summaryById === previous.summaryById) return
    if (auth.authenticated !== previous.auth.authenticated) {
      if (auth.authenticated) session = new AbortController()
      else if (!session.signal.aborted) reset('logout')
    } else if (auth.ssePhase === 'reconnecting' && previous.auth.ssePhase !== 'reconnecting') reset('reconnecting')
    observed = false
    for (const [id, entry] of subscriptions) publish(id, entry)
  })

  function subscribeConversationSummaryState(id: number, listener: Listener): () => void {
    const entry = subscriptions.get(id) ?? { listeners: new Set<Listener>(), published: getConversationSummaryState(id) }
    subscriptions.set(id, entry)
    const notify = () => listener()
    entry.listeners.add(notify)
    if (!pending.has(id) && !getConversationSummaryState(id)) scheduleRead()
    return () => {
      if (!entry.listeners.delete(notify) || entry.listeners.size) return
      // A changed ID set can re-subscribe to the same ID during this React commit.
      queueMicrotask(() => {
        if (entry.listeners.size || subscriptions.get(id) !== entry) return
        subscriptions.delete(id)
        if (!pending.get(id)?.verifying) cancel(id)
      })
    }
  }

  function reloadConversationSummary(id: number): void {
    const entry = subscriptions.get(id)
    if (!entry || pending.has(id) || store.getConversationSummary(id)) return
    entry.cold = undefined
    entry.loadError = undefined
    publish(id, entry)
  }

  const getColdWatermark = (id: number) => subscriptions.get(id)?.cold?.watermark
  const list = { getConversationSummaryState: (id: number) => summaryState(id, true), subscribeConversationSummaryState, reloadConversationSummary }
  return { list, getConversationSummaryState, getColdWatermark, subscribeConversationSummaryState, reloadConversationSummary, readConversationSummaries,
    observeFrame, verifySnapshot, cancelSnapshotVerification }
}
