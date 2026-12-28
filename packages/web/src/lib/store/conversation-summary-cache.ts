import type { ConversationSummaryState } from '@helmx/plugin-client'
import { CoreRpcError, type ConversationSummary } from '@helmx/protocol/browser'
import { coreRpc } from '../api.js'
import { errorText } from '../error-text.js'
import type { HelmxExternalStore } from '../helmx-store.js'
import { sseClientTimings, type SseCursor } from '../live-state.js'

const BATCH_SIZE = 32
const MISSING: ConversationSummaryState = { missing: true }

async function readScopedSummaries(ids: number[], signal: AbortSignal) {
  const page = await coreRpc.call('conversations.list', { conversationIds: ids, limit: ids.length, withWatermark: true }, { signal })
  const watermark = page?.watermark
  if (!watermark || typeof watermark.bootId !== 'string' || !watermark.bootId ||
      !Number.isSafeInteger(watermark.seq) || watermark.seq < 0 || !Array.isArray(page.conversations)) {
    throw new CoreRpcError('invalid_response', 'Invalid event watermark or page for a scoped conversation summary read', 502)
  }
  const byId = new Map(page.conversations.map(summary => [summary.id, summary]))
  if (page.nextCursor !== undefined || byId.size !== page.conversations.length || [...byId.keys()].some(id => !ids.includes(id))) {
    throw new CoreRpcError('invalid_response', 'Unexpected result for a scoped conversation summary read', 502)
  }
  return { byId, watermark }
}

type Listener = () => void
interface Subscription {
  listeners: Set<Listener>
  published?: ConversationSummaryState
  cold?: { state: ConversationSummaryState; watermark: SseCursor }
  loadError?: ConversationSummaryState
  batch?: SummaryBatch
  frame?: { seq: number; deleted: boolean }
}
interface SummaryBatch {
  key: string
  pending: Map<number, Subscription>
}

export function createConversationSummaryCache(store: HelmxExternalStore) {
  const { requests } = store
  const subscriptions = new Map<number, Subscription>()
  const liveStates = new WeakMap<ConversationSummary, ConversationSummaryState>()
  let nextBatch = 0
  let verifyingIds: Set<number> | undefined
  let scheduled = false
  let hasPendingObservation = false
  let loggedOut = false

  const getConversationSummaryState = (id: number): ConversationSummaryState | undefined => {
    if (loggedOut || !store.getAuthenticated()) return
    const entry = subscriptions.get(id)
    if (entry && (entry.frame?.deleted || store.isConversationKnownDeleted(id))) return MISSING
    if (entry?.cold) return entry.cold.state
    const summary = store.getConversationSummary(id)
    if (!summary) return entry?.loadError
    let state = liveStates.get(summary)
    if (!state) liveStates.set(summary, state = { summary })
    return state
  }

  function publish(id: number, entry: Subscription): void {
    if (entry.listeners.size === 0) return
    const state = getConversationSummaryState(id)
    if (!state && !entry.batch) scheduleRead()
    if (state === entry.published) return
    entry.published = state
    for (const listener of entry.listeners) listener()
  }

  function cancelRead(id: number, entry: Subscription): void {
    const batch = entry.batch
    if (!batch) return
    entry.batch = undefined
    batch.pending.delete(id)
    if (batch.pending.size === 0) requests.abortRequestKey(batch.key)
  }

  function readBatch(ids: number[]): void {
    const batch: SummaryBatch = { key: `summaries:${++nextBatch}`, pending: new Map() }
    for (const id of ids) {
      const entry = subscriptions.get(id)!
      entry.batch = batch
      batch.pending.set(id, entry)
    }
    const finish = (apply: (id: number, entry: Subscription) => void) => {
      for (const [id, entry] of batch.pending) {
        batch.pending.delete(id)
        entry.batch = undefined
        if (entry.listeners.size === 0) continue
        apply(id, entry)
        publish(id, entry)
      }
    }
    const fail = (loadError: string) => {
      const state: ConversationSummaryState = { loadError }
      finish((id, entry) => { if (!getConversationSummaryState(id)) entry.loadError = state })
    }
    void requests.runControlled({
      key: batch.key,
      exec: async ({ signal, isStale }) => {
        const { byId, watermark } = await readScopedSummaries(ids, signal)
        if (isStale()) return
        const bootId = store.sseCursor?.bootId
        if (bootId !== undefined && bootId !== watermark.bootId) {
          throw new CoreRpcError('invalid_response', 'Invalid event watermark or page for a scoped conversation summary read', 502)
        }
        finish((id, entry) => {
          if (entry.frame && entry.frame.seq > watermark.seq) return
          const summary = byId.get(id)
          entry.cold = { watermark, state: summary ? { summary } : MISSING }
        })
      },
      onError: error => fail(errorText(error)),
      onSettled: () => fail('Conversation summary read was interrupted'),
    })
  }

  async function verifySnapshot(
    ids: number[], snapshot: SseCursor, streamSignal: AbortSignal,
    apply: (id: number, summary: ConversationSummary | undefined, seq: number) => void,
  ): Promise<void> {
    const pending = verifyingIds = new Set(ids)
    const deadline = AbortSignal.timeout(sseClientTimings.idleTimeoutMs)
    const reads: Array<Promise<unknown>> = []
    for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
      const batchIds = ids.slice(offset, offset + BATCH_SIZE)
      reads.push(requests.runControlled({
        key: `summaries:${++nextBatch}`,
        exec: async ({ signal, isStale }) => {
          const combined = AbortSignal.any([signal, streamSignal, deadline])
          const { byId, watermark } = await readScopedSummaries(batchIds, combined)
          if (combined.aborted || isStale() || !store.getAuthenticated() ||
              store.sseCursor?.bootId !== snapshot.bootId || watermark.bootId !== snapshot.bootId || watermark.seq < snapshot.seq) return
          store.runInBatch(() => {
            const retained = store.collectConversationSnapshotTargets()
            for (const id of batchIds) {
              if (pending.delete(id) && retained.has(id)) apply(id, byId.get(id), watermark.seq)
            }
          })
        },
      }))
    }
    await Promise.all(reads)
    if (verifyingIds === pending) {
      verifyingIds = undefined
      if (!streamSignal.aborted) scheduleRead()
    }
  }

  function scheduleRead(): void {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      const { authenticated, ssePhase } = store.getAuthSlice()
      if (loggedOut || !authenticated || ssePhase === 'reconnecting') return
      const ids = [...subscriptions]
        .filter(([id, entry]) => entry.listeners.size > 0 && !entry.batch && !verifyingIds?.has(id) && !getConversationSummaryState(id))
        .map(([id]) => id)
      for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) readBatch(ids.slice(offset, offset + BATCH_SIZE))
    })
  }

  const cancelSnapshotVerification = (id: number): void => { verifyingIds?.delete(id) }

  // Called for accepted frames inside the SSE batch. Even an identical upsert carries a new sequence.
  function observeFrame(id: number, seq: number, deleted: boolean): void {
    cancelSnapshotVerification(id)
    const entry = subscriptions.get(id)
    if (!entry) return
    hasPendingObservation = true
    entry.frame = { seq, deleted }
    if (entry.cold && (deleted || entry.cold.watermark.seq < seq)) entry.cold = undefined
    entry.loadError = undefined
  }

  requests.onSessionReset = (scope, snapshot) => {
    hasPendingObservation = true
    loggedOut = scope === 'logout'
    verifyingIds = undefined
    for (const [id, entry] of subscriptions) {
      cancelRead(id, entry)
      const watermark = entry.cold?.watermark
      if (!snapshot || watermark?.bootId !== snapshot.bootId || watermark.seq < snapshot.seq) entry.cold = undefined
      entry.frame = undefined
      entry.loadError = undefined
      if (loggedOut) publish(id, entry)
    }
  }
  store.zustand.subscribe(({ auth, summaryById }, previous) => {
    if (!hasPendingObservation && auth === previous.auth && summaryById === previous.summaryById) return
    hasPendingObservation = false
    if (auth.authenticated && !previous.auth.authenticated) loggedOut = false
    const lostAuth = !auth.authenticated && previous.auth.authenticated
    const reconnecting = auth.ssePhase === 'reconnecting' && previous.auth.ssePhase !== 'reconnecting'
    for (const [id, entry] of subscriptions) {
      if (lostAuth || reconnecting) {
        cancelRead(id, entry)
        entry.loadError = undefined
      }
      if (lostAuth) {
        entry.cold = undefined
        entry.frame = undefined
      }
      publish(id, entry)
    }
  })

  const subscribeConversationSummaryState = (id: number, listener: Listener): (() => void) => {
    let entry = subscriptions.get(id)
    if (!entry) {
      entry = { listeners: new Set(), published: getConversationSummaryState(id) }
      subscriptions.set(id, entry)
    }
    const retained = entry
    // A caller may subscribe the same listener more than once.
    const notifyListener = () => listener()
    retained.listeners.add(notifyListener)
    if (!retained.batch && !getConversationSummaryState(id)) scheduleRead()
    return () => {
      if (!retained.listeners.delete(notifyListener) || retained.listeners.size > 0) return
      // A changed ID set can re-subscribe to the same ID during this React commit.
      queueMicrotask(() => {
        if (retained.listeners.size > 0 || subscriptions.get(id) !== retained) return
        subscriptions.delete(id)
        cancelRead(id, retained)
      })
    }
  }

  async function readConversationSummaries(ids: readonly number[]): Promise<ReadonlyMap<number, ConversationSummary>> {
    const summaries = new Map<number, ConversationSummary>()
    const expected = store.sseCursor
    const epoch = requests.sessionEpoch
    const bootId = expected?.bootId ?? store.getAuthSlice().kernelBootId
    const signal = AbortSignal.timeout(sseClientTimings.idleTimeoutMs)
    for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
      const batch = ids.slice(offset, offset + BATCH_SIZE)
      const { byId, watermark } = await readScopedSummaries(batch, signal)
      if (epoch !== requests.sessionEpoch || !store.getAuthenticated() || (bootId !== null && watermark.bootId !== bootId) ||
          (expected && watermark.seq < expected.seq)) {
        throw new CoreRpcError('conversation_query_rows_changed', 'The connection changed while reading conversation summaries', 409)
      }
      for (const [id, summary] of byId) {
        if (!store.isConversationQueryRowObsolete(id, watermark)) summaries.set(id, summary)
      }
    }
    return summaries
  }

  const reloadConversationSummary = (id: number): void => {
    const entry = subscriptions.get(id)
    if (!entry || entry.frame?.deleted || entry.batch || store.getConversationSummary(id)) return
    entry.cold = undefined
    entry.loadError = undefined
    publish(id, entry)
  }

  return { getConversationSummaryState, subscribeConversationSummaryState, reloadConversationSummary, readConversationSummaries,
    observeFrame, verifySnapshot, cancelSnapshotVerification }
}
