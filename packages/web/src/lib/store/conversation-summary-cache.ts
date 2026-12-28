import type { ConversationSummaryState } from '@helmx/plugin-client'
import { CoreRpcError, type ConversationSummary } from '@helmx/protocol/browser'
import { coreRpc } from '../api.js'
import { errorText } from '../error-text.js'
import type { HelmxExternalStore } from '../helmx-store.js'

const BATCH_SIZE = 32
const MISSING: ConversationSummaryState = { missing: true }

type Listener = () => void
interface Subscription {
  listeners: Set<Listener>
  stopLive: () => void
  cold?: ConversationSummaryState
  batch?: SummaryBatch
  deleted?: boolean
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
  let scheduled = false
  let loggedOut = false

  const getConversationSummaryState = (id: number): ConversationSummaryState | undefined => {
    if (loggedOut || !store.getAuthenticated()) return
    const entry = subscriptions.get(id)
    if (entry?.deleted) return MISSING
    const summary = store.getConversationSummary(id)
    if (!summary) return entry?.cold
    let state = liveStates.get(summary)
    if (!state) liveStates.set(summary, state = { summary })
    return state
  }

  const notify = (entry: Subscription) => { for (const listener of entry.listeners) listener() }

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
    const finish = (result: (id: number) => ConversationSummaryState) => {
      for (const [id, entry] of batch.pending) {
        batch.pending.delete(id)
        entry.batch = undefined
        if (entry.listeners.size === 0 || store.getConversationSummary(id)) continue
        entry.cold = result(id)
        notify(entry)
      }
    }
    void requests.runControlled({
      key: batch.key,
      exec: async ({ signal, isStale }) => {
        const page = await coreRpc.call('conversations.list', { conversationIds: ids, limit: ids.length }, { signal })
        if (isStale()) return
        const byId = new Map(page.conversations.map(summary => [summary.id, summary]))
        if (page.nextCursor || byId.size !== page.conversations.length || [...byId.keys()].some(id => !ids.includes(id))) {
          throw new CoreRpcError('invalid_response', 'Unexpected result for a scoped conversation summary read', 502)
        }
        finish(id => {
          const summary = byId.get(id)
          return summary ? { summary } : MISSING
        })
      },
      onError: error => {
        const state: ConversationSummaryState = { loadError: errorText(error) }
        finish(() => state)
      },
      onSettled: () => finish(() => ({ loadError: 'Conversation summary read was interrupted' })),
    })
  }

  function scheduleRead(): void {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      const { authenticated, ssePhase } = store.getAuthSlice()
      if (loggedOut || !authenticated || ssePhase === 'reconnecting') return
      // Coalesce subscriptions and let all SSE frames in the current store batch settle first.
      const ids = [...subscriptions]
        .filter(([id, entry]) => entry.listeners.size > 0 && !entry.batch && !getConversationSummaryState(id))
        .map(([id]) => id)
      for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) readBatch(ids.slice(offset, offset + BATCH_SIZE))
    })
  }

  function invalidateAll(clearDeleted: boolean): void {
    for (const [id, entry] of subscriptions) {
      cancelRead(id, entry)
      entry.cold = undefined
      if (clearDeleted) entry.deleted = undefined
      notify(entry)
    }
  }

  requests.onConversationForgotten = id => {
    const entry = subscriptions.get(id)
    if (!entry) return
    cancelRead(id, entry)
    entry.cold = undefined
    entry.deleted = true
    notify(entry)
  }
  requests.onSessionReset = scope => {
    loggedOut = scope === 'logout'
    invalidateAll(true)
    if (!loggedOut) scheduleRead()
  }
  store.zustand.subscribe(s => s.auth, (auth, previous) => {
    if (auth.authenticated !== previous.authenticated) {
      if (!auth.authenticated) invalidateAll(true)
      else { loggedOut = false; scheduleRead() }
    } else if (auth.ssePhase !== previous.ssePhase) {
      if (auth.ssePhase === 'reconnecting') invalidateAll(false)
      else if (previous.ssePhase === 'reconnecting') scheduleRead()
    }
  })

  const subscribeConversationSummaryState = (id: number, listener: Listener): (() => void) => {
    let entry = subscriptions.get(id)
    if (!entry) {
      const current: Subscription = {
        listeners: new Set(),
        stopLive: store.subscribeConversationSummary(id, () => {
          cancelRead(id, current)
          current.cold = undefined
          if (store.getConversationSummary(id)) current.deleted = undefined
          else if (!current.deleted) scheduleRead()
          notify(current)
        }),
      }
      subscriptions.set(id, entry = current)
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
        retained.stopLive()
        cancelRead(id, retained)
      })
    }
  }

  const reloadConversationSummary = (id: number): void => {
    const entry = subscriptions.get(id)
    if (!entry || entry.deleted || entry.batch || store.getConversationSummary(id)) return
    entry.cold = undefined
    scheduleRead()
    notify(entry)
  }

  return { getConversationSummaryState, subscribeConversationSummaryState, reloadConversationSummary }
}
