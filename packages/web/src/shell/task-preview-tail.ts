import { useEffect, useMemo, useState } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol/browser'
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

async function fetchTail(id: number, signal: AbortSignal, quiet: boolean, lastEntryId?: number) {
  // A long internal review can fill the entire compact window after the last public reply.
  const detail = await coreRpc.call('conversations.get', quiet
    ? { conversationId: id, view: 'dialogue', turns: 1 }
    : { conversationId: id, limit: ENTRY_LIMIT, view: 'compact' }, { signal })
  if (!('entries' in detail)) throw new Error('Expected a conversation timeline')
  if (quiet && (detail.lastEntryId !== lastEntryId || detail.newerCursor)) return EMPTY
  return detail.entries
}

export function useTaskPreviewTail(id: number | undefined, card?: ConversationSummary) {
  const store = useHelmxExternalStore()
  const summary = useConversationSummary(id) ?? card
  const quiet = summary?.quiet === true
  const cached = useHelmxSelector((state) => id === undefined ? undefined : state.live.conversationDetails[id])
  const current = !quiet && cached && !isConversationTailTrimmed(cached) && cached.lastEntryId === summary?.lastEntryId && cached.completionSeq === summary?.completionSeq
  const tail = useMemo(() => current ? cached.entries.slice(-ENTRY_LIMIT) : undefined, [current, cached])
  const key = summary?.lastEntryId && !current ? `${id}:${summary.lastEntryId}:${summary.completionSeq}:${quiet}` : undefined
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
      request = { controller, readers: 0, result: fetchTail(id, controller.signal, quiet, summary?.lastEntryId) }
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
  }, [store, id, key, quiet, summary?.lastEntryId])
  if (tail) return tail
  return snapshot && snapshot.key === key ? snapshot.entries : EMPTY
}
