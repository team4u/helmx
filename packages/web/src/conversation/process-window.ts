import type { ConversationEntry } from '@helmx/protocol/browser'
import { inProcessRange } from './timeline-entries.js'
import { buildTimelineItems, type ProcessRange } from './timeline-model.js'
import { turnRecords, type ProcessRecord } from './turn-presentation.js'
import { isStepPlacement } from './tool-placement.js'

export const PROCESS_PAGE_SIZE = 24
const MAX_PAGES = 3
type Direction = 'older' | 'newer'
type Bounds = Pick<ProcessRange, 'fromEntryId' | 'throughEntryId'>
export interface ProcessRequest extends Bounds {
  direction?: Direction
  cursor?: string
  aroundEntryId?: number
}
interface ProcessPage extends Bounds {
  entries: ConversationEntry[]
  nextCursor?: string
  newerCursor?: string
}

export function processRequest({ fromEntryId, throughEntryId }: Bounds, aroundEntryId?: number): ProcessRequest {
  return { fromEntryId, throughEntryId, aroundEntryId }
}

export type LoadedPage = ProcessPage & { order: number }

export function extendPages(pages: readonly LoadedPage[], page: ProcessPage, direction?: Direction) {
  const loaded = { ...page, order: Math.max(0, ...pages.map(item => item.order)) + 1 }
  if (!direction) return [loaded]
  return direction === 'older' ? [loaded, ...pages].slice(0, MAX_PAGES) : [...pages, loaded].slice(-MAX_PAGES)
}

function adjacentPage(ranges: readonly ProcessRange[], page: ProcessPage, direction: Direction) {
  const index = ranges.findIndex(range => range.fromEntryId === page.fromEntryId)
  const cursor = direction === 'older' ? page.nextCursor : page.newerCursor
  // A live range can grow while its original cursor is still in use. Keep that cursor scoped
  // to the original bounds and bridge to the extended range only when the reader asks.
  if (cursor) return { ...processRequest(page), direction, cursor }
  const range = ranges[index]!
  if (direction === 'newer' && range.throughEntryId > page.throughEntryId) {
    return { ...processRequest(range, page.throughEntryId), direction }
  }
  const adjacent = ranges[index + (direction === 'older' ? -1 : 1)]
  if (adjacent) return { ...processRequest(adjacent, direction === 'newer' ? adjacent.fromEntryId : undefined), direction }
}

export function processRecordMatches(record: ProcessRecord, entryId: number) {
  switch (record.kind) {
    case 'range': return inProcessRange(record, entryId)
    case 'tool': return record.tool.inputEntryId === entryId || record.tool.resultEntryId === entryId
    case 'text': case 'thinking': return record.entryId === entryId
    case 'failure': return record.attempts.some(a => a.entryId === entryId)
  }
}

// Reassemble adjacent pages together. A tool call and its receipt can straddle the cursor.
// Entry-local ordinals keep a selected thought stable while earlier pages are prepended.
type VisibleRecord = Exclude<ProcessRecord, ProcessRange>
function expandRange(entries: ConversationEntry[], order: Map<number, number>, toolViews: ProcessRange['toolViews']) {
  const records: VisibleRecord[] = []
  const ordinals = new Map<string, number>()
  const items = buildTimelineItems(entries, { toolViews })
  for (const item of items) {
    if (item.kind !== 'assistant') continue
    for (const record of turnRecords(item)) {
      // The dialogue already owns the answer, cards and retry notices in mixed entries.
      if (record.kind === 'range' || record.kind === 'failure') continue
      if (record.kind === 'tool' && !isStepPlacement(record.placement) && record.placement !== 'process') continue
      if (record.kind === 'text' && record.response.state !== 'tool') continue
      // Use whichever half was loaded first. The call ID alone may be reused by later tasks.
      let id: number | undefined
      if (record.kind === 'tool') {
        const { inputEntryId, resultEntryId } = record.tool
        id = inputEntryId && resultEntryId && order.get(inputEntryId)! < order.get(resultEntryId)!
          ? inputEntryId : resultEntryId ?? inputEntryId
      } else id = record.entryId
      const prefix = `process:${id}:${record.kind}`
      const ordinal = ordinals.get(prefix) ?? 0
      ordinals.set(prefix, ordinal + 1)
      const key = `${prefix}:${ordinal}`
      if (record.kind === 'tool') {
        const placement = isStepPlacement(record.placement) ? record.placement : 'process'
        records.push({ ...record, placement, key, tool: { ...record.tool, key } })
      } else if (record.kind === 'thinking') records.push({ ...record, key, thinking: { ...record.thinking, key } })
      else if (record.text.trim()) records.push({ ...record, key })
    }
  }
  return records
}

export function expandPages(pages: readonly LoadedPage[], toolViews: ProcessRange['toolViews']) {
  const expanded = new Map<number, VisibleRecord[]>()
  for (const from of new Set(pages.map(page => page.fromEntryId))) {
    const entries = new Map<number, ConversationEntry>()
    const order = new Map<number, number>()
    for (const page of pages) {
      if (page.fromEntryId !== from) continue
      for (const entry of page.entries) {
        entries.set(entry.id, entry)
        order.set(entry.id, Math.min(order.get(entry.id) ?? Infinity, page.order))
      }
    }
    expanded.set(from, expandRange([...entries.values()].sort((a, b) => a.id - b.id), order, toolViews))
  }
  return expanded
}

interface PageBoundary { index: number; request: ProcessRequest }

export function projectProcess(
  records: readonly ProcessRecord[], ranges: readonly ProcessRange[], pages: readonly ProcessPage[], expanded: ReturnType<typeof expandPages>,
) {
  const visible: VisibleRecord[] = []
  const first = pages[0], last = pages.at(-1)
  let older: PageBoundary | undefined, newer: PageBoundary | undefined
  let through = 0
  for (const record of records) {
    // File receipts retained for the footer are read in full from their process page.
    if (record.kind === 'tool' && record.tool.inputEntryId && record.tool.inputEntryId <= through) continue
    if (record.kind !== 'range') { visible.push(record); continue }
    through = record.throughEntryId
    if (!first || !last || record.fromEntryId < first.fromEntryId || record.fromEntryId > last.fromEntryId) continue
    if (first.fromEntryId === record.fromEntryId) {
      const request = adjacentPage(ranges, first, 'older')
      if (request) older = { index: visible.length, request }
    }
    visible.push(...expanded.get(record.fromEntryId) ?? [])
    if (last.fromEntryId === record.fromEntryId) {
      const request = adjacentPage(ranges, last, 'newer')
      if (request) newer = { index: visible.length, request }
    }
  }
  return { records: visible, older, newer }
}
