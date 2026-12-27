import { useEffect, useMemo, useState } from 'react'
import type { ConversationEntry } from '@helmx/protocol/browser'
import { isConversationTailTrimmed } from '../conversation/entry-window-model.js'
import { coreRpc } from '../lib/api.js'
import { useConversationSummary, useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'

const ENTRY_LIMIT = 8
const EMPTY: ConversationEntry[] = []
interface TailRequest {
  controller: AbortController
  readers: number
  result: Promise<ConversationEntry[]>
}

// Keep previews out of the pane's detail cache and read receipts. Duplicate cards
// share one request until the last reader leaves, including during a live update.
const requests = new WeakMap<object, Map<string, TailRequest>>()

async function fetchTail(id: number, signal: AbortSignal) {
  const detail = await coreRpc.call('conversations.get', { conversationId: id, limit: ENTRY_LIMIT, view: 'compact' }, { signal })
  if (!('entries' in detail)) throw new Error('Expected a conversation timeline')
  return detail.entries
}

export function useTaskPreviewTail(id: number | undefined, fetchMissing = true) {
  const store = useHelmxExternalStore()
  const summary = useConversationSummary(id)
  const cached = useHelmxSelector((state) => id === undefined ? undefined : state.live.conversationDetails[id])
  const current = cached && !isConversationTailTrimmed(cached) && cached.lastEntryId === summary?.lastEntryId && cached.completionSeq === summary?.completionSeq
  const tail = useMemo(() => current ? cached.entries.slice(-ENTRY_LIMIT) : undefined, [current, cached])
  const key = fetchMissing && summary?.lastEntryId && !current ? `${id}:${summary.lastEntryId}:${summary.completionSeq}` : undefined
  const [snapshot, setSnapshot] = useState<{ key: string; entries: ConversationEntry[] }>()
  useEffect(() => {
    if (!store || !key || id === undefined) return
    let cache = requests.get(store)
    if (!cache) {
      cache = new Map()
      requests.set(store, cache)
    }
    let request = cache.get(key)
    if (!request) {
      const controller = new AbortController()
      request = { controller, readers: 0, result: fetchTail(id, controller.signal) }
      cache.set(key, request)
    }
    request.readers++
    let active = true
    void request.result.then((entries) => {
      if (active) setSnapshot({ key, entries })
    }, () => {
      if (active) setSnapshot({ key, entries: EMPTY })
    })
    return () => {
      active = false
      request.readers--
      // A grid reflow can reparent the same reader within this commit.
      if (!request.readers) queueMicrotask(() => {
        if (request.readers) return
        cache.delete(key)
        request.controller.abort()
      })
    }
  }, [store, id, key])
  if (tail) return tail
  return snapshot && snapshot.key === key ? snapshot.entries : EMPTY
}
