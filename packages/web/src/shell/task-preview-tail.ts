import { useEffect, useMemo, useState } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol/browser'
import { isConversationTailTrimmed } from '../conversation/entry-window-model.js'
import { coreRpc } from '../lib/api.js'
import { isQuiet } from '../lib/quiet-turn.js'
import { useConversationListSummary, useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'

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

async function fetchTail(id: number, signal: AbortSignal, quiet: boolean, lastEntryId?: number): Promise<ConversationEntry[]> {
  let hidden = EMPTY
  if (!quiet) {
    const page = await coreRpc.call('conversations.get', { conversationId: id, limit: ENTRY_LIMIT, view: 'compact' }, { signal })
    if (!('entries' in page)) throw new Error('Expected a conversation timeline')
    if ((page.lastEntryId ?? page.entries.at(-1)?.id) !== lastEntryId || page.newerCursor) return EMPTY
    if (!page.entries.length || !page.entries.every(isQuiet)) return page.entries
    // After a restart only entries may retain the quiet stamp. Keep the last ID for result validation.
    hidden = page.entries
  }
  const detail = await coreRpc.call('conversations.get', { conversationId: id, view: 'dialogue', turns: 1 }, { signal })
  if (!('entries' in detail)) throw new Error('Expected a conversation timeline')
  if (detail.lastEntryId !== lastEntryId || detail.newerCursor || !detail.entries.length) return EMPTY
  return hidden.length ? [...detail.entries, ...hidden] : detail.entries
}

export function useTaskPreviewTail(id: number | undefined, card?: ConversationSummary) {
  const store = useHelmxExternalStore()
  const live = useConversationListSummary(id)
  const summary = card && (!live || card.stateChangeSeq >= live.stateChangeSeq) ? card : live
  const quiet = summary?.quiet === true
  const cached = useHelmxSelector(state => {
    const detail = id === undefined || quiet ? undefined : state.live.conversationDetails[id]
    return detail && !isConversationTailTrimmed(detail) && detail.lastEntryId === summary?.lastEntryId && detail.completionSeq === summary?.completionSeq
      ? detail.entries : undefined
  })
  const tail = useMemo(() => {
    if (!cached) return
    const entries = cached.slice(-ENTRY_LIMIT)
    return entries.length && entries.every(isQuiet) ? undefined : entries
  }, [cached])
  const key = summary?.lastEntryId && !tail ? `${id}:${summary.lastEntryId}:${summary.completionSeq}:${quiet}` : undefined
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
