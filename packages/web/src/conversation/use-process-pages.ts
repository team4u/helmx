import type { ConversationEntry } from '@helmx/protocol/browser'
import { useEffect, useMemo, useState } from 'react'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { inProcessRange } from './timeline-entries.js'
import { expandPages, extendPages, processRecordMatches, processRequest, projectProcess, PROCESS_PAGE_SIZE, type LoadedPage, type ProcessRequest } from './process-window.js'
import type { ProcessRecord } from './turn-presentation.js'

interface Reader {
  conversationId: number
  open: boolean
  pages: LoadedPage[]
  request?: ProcessRequest
  error?: string
  target?: number
  lastTarget?: number
}

export type ProcessPages = ReturnType<typeof useProcessPages>

export function useProcessPages(conversationId: number, records: readonly ProcessRecord[], processEntryId?: number) {
  const ranges = useMemo(() => records.filter(record => record.kind === 'range'), [records])
  const [reader, setReader] = useState<Reader>({ conversationId, open: false, pages: [] })
  const { request, pages, open, error, target } = reader
  function reset(expand: boolean, anchor?: number) {
    const range = (anchor !== undefined ? ranges.find(item => inProcessRange(item, anchor)) : undefined) ?? ranges.at(-1)
    setReader({ conversationId, open: expand, lastTarget: processEntryId, target: anchor, pages: [],
      request: expand && range ? processRequest(range, anchor !== undefined && inProcessRange(range, anchor) ? anchor : undefined) : undefined })
  }
  // A transient highlight can clear before the request completes. Only a new destination supersedes it.
  const stale = (page: ProcessRequest) => !ranges.some(range => range.fromEntryId === page.fromEntryId && range.throughEntryId >= page.throughEntryId)
  if (reader.conversationId !== conversationId) {
    reset(processEntryId !== undefined, processEntryId)
  } else if (reader.lastTarget !== processEntryId && processEntryId !== undefined) {
    if (pages.some(page => page.entries.some(entry => entry.id === processEntryId))) {
      setReader({ ...reader, target: processEntryId, lastTarget: processEntryId, request: undefined, error: undefined })
    } else reset(true, processEntryId)
  } else if (open && ((request && stale(request)) || pages.some(stale) || (ranges.length && !request && !pages.length))) {
    reset(true, target && records.some(record => processRecordMatches(record, target)) ? target : undefined)
  } else if (reader.lastTarget !== processEntryId) setReader({ ...reader, lastTarget: processEntryId })

  useEffect(() => {
    if (!request || error !== undefined) return
    const controller = new AbortController()
    const { signal } = controller
    const { fromEntryId, throughEntryId, cursor, aroundEntryId, direction } = request
    const options = { view: 'process' as const, fromEntryId, throughEntryId, limit: PROCESS_PAGE_SIZE, cursor, aroundEntryId, signal }
    void conversationsApi.getDetail(conversationId, options).then(({ id, entries, nextCursor, newerCursor }) => {
      if (signal.aborted) return
      if (id !== conversationId || !entries.length || entries.some(entry => entry.kind === 'helmx.process' || !inProcessRange(request, entry.id)) ||
          (aroundEntryId !== undefined && !entries.some(entry => entry.id === aroundEntryId))) {
        throw new Error(`Invalid process page for conversation ${conversationId}, entries ${fromEntryId}–${throughEntryId}`)
      }
      const page = { fromEntryId, throughEntryId, entries, nextCursor, newerCursor }
      setReader(current => current.request !== request ? current : {
        ...current, request: undefined, pages: extendPages(current.pages, page, direction),
      })
    }).catch((err: unknown) => {
      if (!signal.aborted) setReader(current => current.request !== request ? current : { ...current, error: errorText(err) })
    })
    return () => controller.abort()
  }, [conversationId, error, request])

  // Streaming updates replace the live tail, but do not change the downloaded pages.
  const toolViews = ranges[0]?.toolViews
  const expanded = useMemo(() => expandPages(pages, toolViews), [pages, toolViews])
  const view = useMemo(() => projectProcess(records, ranges, pages, expanded), [records, ranges, pages, expanded])
  return {
    ...view, open, request, error, target, hasRanges: ranges.length > 0,
    // A fetched full receipt belongs to its page. Closing the process releases both together.
    backfillFor: (entryId?: number) => !pages.some(page => page.entries.some(e => e.id === entryId)) ? undefined
      : (id: number, entry: ConversationEntry) => setReader(current => {
        if (current.conversationId !== id || !current.open) return current
        return { ...current, pages: current.pages.map(page => ({ ...page,
          entries: page.entries.map(e => e.id === entry.id ? entry : e),
        })) }
      }),
    toggle: () => reset(!open),
    load: (next: ProcessRequest) => setReader(current => current.request && !current.error ? current : {
      ...current, error: undefined, request: { ...next }, target: next.direction ? undefined : next.aroundEntryId,
    }),
  }
}
