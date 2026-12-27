/**
 * Bounded conversation entry window for cached `ConversationDetail` objects.
 *
 * The window is one contiguous run of visible entries with a per-conversation entry/byte
 * budget. Every fetched page records the cursor it was fetched with (`before`) and the
 * cursor it returned (`after`), so trimming the head keeps `nextCursor` exact and "Load
 * earlier" re-fetches exactly what was dropped. Deep paging that exceeds the budget trims
 * the live end instead and marks `newerTrimmed`, so the timeline offers "Jump to latest"
 * instead of pretending the window is the whole conversation. A head that cannot be
 * trimmed (latest-page segment) flags `overflow`; the store then re-fetches the latest
 * page and the merge rebases the window onto it.
 */
import { defaultConversationDetailTurns } from '../lib/types.js'
import { isJsonObject, type ConversationDetail, type ConversationEntry } from '@helmx/protocol/browser'

export function entryEnd(entry: ConversationEntry): number {
  if (entry.kind === 'helmx.process' && isJsonObject(entry.data) && typeof entry.data.throughEntryId === 'number') return entry.data.throughEntryId
  return entry.process?.throughEntryId ?? entry.id
}

export function hasDialogueEntry(entries: readonly ConversationEntry[] | undefined, id: number) {
  return entries?.some(entry => entry.id === id || (entry.id < id && entryEnd(entry) >= id)) ?? false
}

export const ENTRY_WINDOW_MAX_ENTRIES = 1500
export const ENTRY_WINDOW_MAX_BYTES = 8 * 1024 * 1024
/** Trim below the budget so steady streaming does not re-trim on every entry. */
export const ENTRY_WINDOW_TRIM_RATIO = 0.75
/** Live entries buffered per conversation while its detail request is in flight. */
export const PENDING_ENTRIES_LIMIT = 500
const BOUNDARY_SCAN_LIMIT = 200

const WINDOW_KEY = 'entryWindow'

export interface EntryWindowAnchor {
  /** Oldest entry id of the fetched page. */
  readonly first: number
  /** Cursor the page was fetched with; `undefined` for latest-page fetches (no cursor). */
  readonly before: string | undefined
  /** `nextCursor` the page returned (reaches everything older than `first`). */
  readonly after: string | undefined
}

export interface EntryWindowState {
  /** Fetched pages still (partially) held, oldest first. */
  readonly anchors: ReadonlyArray<EntryWindowAnchor>
  /** Approximate retained bytes (UTF-16 JSON length × 2). */
  readonly bytes: number
  /** Newer entries exist past the window tail (deep paging trimmed the live end). */
  readonly newerTrimmed: boolean
  /** Over budget with an un-trimmable head: the store must re-fetch the latest page. */
  readonly overflow: boolean
}

export type WindowedConversationDetail = ConversationDetail & { readonly entryWindow?: EntryWindowState }

const DEFAULT_WINDOW: EntryWindowState = { anchors: [], bytes: 0, newerTrimmed: false, overflow: false }

export const readEntryWindow = (detail: ConversationDetail | undefined): EntryWindowState =>
  detail !== undefined && Object.hasOwn(detail, WINDOW_KEY) ? (detail as WindowedConversationDetail).entryWindow! : DEFAULT_WINDOW

export const withEntryWindow = <T extends ConversationDetail>(detail: T, window: EntryWindowState): T =>
  ({ ...detail, [WINDOW_KEY]: window }) as T

/** The window ends before the live tail; newer entries are only reachable via "Jump to latest". */
export const isConversationTailTrimmed = (detail: ConversationDetail | undefined): boolean => readEntryWindow(detail).newerTrimmed

function isBoundary(entries: readonly ConversationEntry[], index: number) {
  const current = entries[index]!
  if (current.readingTurnId !== undefined) return current.readingTurnId !== entries[index - 1]?.readingTurnId
  return current.kind === 'helmx.input' || current.kind === 'pi.user' || current.kind === 'pi.reset'
}

const entryBytesCache = new WeakMap<object, number>()

export const estimateEntryBytes = (entry: ConversationEntry): number => {
  const cached = entryBytesCache.get(entry)
  if (cached !== undefined) return cached
  let bytes: number
  try { bytes = JSON.stringify(entry).length * 2 } catch { bytes = 4096 }
  entryBytesCache.set(entry, bytes)
  return bytes
}

export const sumEntryBytes = (entries: ReadonlyArray<ConversationEntry>): number => {
  let total = 0
  for (const entry of entries) total += estimateEntryBytes(entry)
  return total
}

// Allow three screens of conversation pages. The count and byte limits also cover
// ungrouped live events and exceptionally large turns.
function overBudget(entries: readonly ConversationEntry[], bytes: number) {
  if (entries.length > ENTRY_WINDOW_MAX_ENTRIES || bytes > ENTRY_WINDOW_MAX_BYTES) return true
  const limit = defaultConversationDetailTurns() * 3
  if (entries.length <= limit) return false
  let groups = 0
  for (const entry of entries) if (entry.readingTurnId === entry.id && ++groups > limit) return true
  return false
}

/** Anchor of the page segment containing `id` (the newest anchor whose `first` is not newer than `id`). */
const anchorAt = (anchors: readonly EntryWindowAnchor[], id: number) => anchors.findLast(anchor => anchor.first <= id)

/**
 * Cursor reaching the entries immediately older than the window head. Heads outside every
 * recorded page (windows hydrated without anchors) keep the cursor they already carried.
 */
export const resolveHeadCursor = (anchors: ReadonlyArray<EntryWindowAnchor>, entries: ReadonlyArray<ConversationEntry>, fallback: string | undefined = undefined): string | undefined => {
  const head = entries[0]
  if (head === undefined) return fallback
  const segment = anchorAt(anchors, head.id)
  if (segment === undefined) return fallback
  return segment.first === head.id ? segment.after : (segment.before ?? segment.after)
}

/** Keep one anchor per fetched page, oldest first; re-fetching a known page keeps its record. */
export const recordPageAnchor = (anchors: ReadonlyArray<EntryWindowAnchor>, anchor: EntryWindowAnchor): ReadonlyArray<EntryWindowAnchor> => {
  const index = anchors.findIndex(page => page.first >= anchor.first)
  if (index < 0) return [...anchors, anchor]
  return anchors[index]!.first === anchor.first ? anchors : anchors.toSpliced(index, 0, anchor)
}

/** Keep as many entries as fit from the reading end, always retaining at least one. */
function planCut(entries: readonly ConversationEntry[], drop: 'head' | 'tail'): number | undefined {
  const limit = Math.min(entries.length, Math.floor(ENTRY_WINDOW_MAX_ENTRIES * ENTRY_WINDOW_TRIM_RATIO))
  const targetBytes = Math.floor(ENTRY_WINDOW_MAX_BYTES * ENTRY_WINDOW_TRIM_RATIO)
  let bytes = 0
  let kept = 0
  const turns = defaultConversationDetailTurns() * 2
  let count = 0
  while (kept < limit) {
    const index = drop === 'head' ? entries.length - 1 - kept : kept
    const entry = entries[index]!
    if (entry.readingTurnId !== undefined && (drop === 'head'
      ? entry.readingTurnId !== entries[index + 1]?.readingTurnId : entry.readingTurnId === entry.id) && ++count > turns) break
    bytes += estimateEntryBytes(entry)
    if (bytes > targetBytes) break
    kept++
  }
  kept = Math.max(1, kept)
  if (kept >= entries.length) return undefined
  const cut = drop === 'head' ? entries.length - kept : kept
  const direction = drop === 'head' ? 1 : -1
  let i = cut
  while (i > 0 && i < entries.length && Math.abs(i - cut) < BOUNDARY_SCAN_LIMIT && !isBoundary(entries, i)) {
    i += direction
  }
  // At the live end keep at least one entry. History prefers the original cut to an empty page.
  if (drop === 'head') return Math.min(i, entries.length - 1)
  return i > 0 && isBoundary(entries, i) ? i : cut
}

/**
 * Drop the oldest turns of a live-growing window. A head is only valid inside a page fetched
 * with a cursor (`before`) or at a page start, so the cut backs off to the newest page start
 * when it lands in live-only entries or inside a latest-page segment; `undefined` means the
 * head cannot be trimmed at all.
 */
const trimHead = (entries: ReadonlyArray<ConversationEntry>, anchors: ReadonlyArray<EntryWindowAnchor>): { entries: ConversationEntry[]; anchors: ReadonlyArray<EntryWindowAnchor> } | undefined => {
  let cut = planCut(entries, 'head')
  if (cut === undefined) return undefined
  const segment = anchorAt(anchors, entries[cut]!.id)
  if (!segment || (segment.before === undefined && segment.first !== entries[cut]!.id)) {
    const page = segment ?? anchors.at(-1)
    if (!page) return undefined
    cut = entries.findIndex(entry => entry.id === page.first)
    if (cut <= 0) return undefined
  }
  const headId = entries[cut]!.id
  const headSegment = anchorAt(anchors, headId)
  return {
    entries: entries.slice(cut),
    anchors: anchors.filter((a) => a === headSegment || a.first >= headId),
  }
}

export interface LiveWindowFit {
  readonly entries: ReadonlyArray<ConversationEntry>
  readonly anchors: ReadonlyArray<EntryWindowAnchor>
  readonly bytes: number
  readonly overflow: boolean
}

/** Enforce the budget on a window whose tail is the live end. */
export const fitLiveEntryWindow = (entries: ReadonlyArray<ConversationEntry>, anchors: ReadonlyArray<EntryWindowAnchor>): LiveWindowFit => {
  const bytes = sumEntryBytes(entries)
  if (!overBudget(entries, bytes)) return { entries, anchors, bytes, overflow: false }
  const trimmed = trimHead(entries, anchors)
  if (trimmed === undefined) return { entries, anchors, bytes, overflow: true }
  const trimmedBytes = sumEntryBytes(trimmed.entries)
  return { ...trimmed, bytes: trimmedBytes, overflow: overBudget(trimmed.entries, trimmedBytes) }
}

export interface FitEntryWindowInput {
  /** Merged window (existing entries kept). */
  readonly entries: ReadonlyArray<ConversationEntry>
  /** The fetched page alone (plus buffered live entries): the rebase candidate. */
  readonly pageEntries: ReadonlyArray<ConversationEntry>
  readonly anchors: ReadonlyArray<EntryWindowAnchor>
  readonly pageAnchor: EntryWindowAnchor | undefined
  /** `nextCursor` returned by the merged page (rebase fallback). */
  readonly pageCursor: string | undefined
  /** The page was prepended as older history. */
  readonly olderPage: boolean
  readonly newerTrimmed: boolean
  /** Buffered live entries were dropped while the detail request was in flight. */
  readonly pendingOverflow: boolean
  /** Cursor to keep when a preserved latest-page merge leaves the head outside every recorded page. */
  readonly headFallbackCursor: string | undefined
}

export interface FitEntryWindowResult extends LiveWindowFit {
  readonly nextCursor: string | undefined
  readonly newerTrimmed: boolean
}

/**
 * Apply the budget after a page merge. Older pages trim the live end (`newerTrimmed`); a
 * latest page bridges or replaces that gap, then trims the head, and finally rebases onto
 * the page when the head cannot be trimmed (the page alone is the floor, so it never
 * re-flags `overflow`).
 */
export function fitEntryWindow(input: FitEntryWindowInput): FitEntryWindowResult {
  if (input.olderPage) {
    // Drop the newest turns so deep paging keeps the head the user is reading.
    const total = sumEntryBytes(input.entries)
    const cut = overBudget(input.entries, total) ? planCut(input.entries, 'tail') : undefined
    const entries = cut === undefined ? input.entries : input.entries.slice(0, cut)
    const bytes = cut === undefined ? total : sumEntryBytes(entries)
    // A page without visible entries still advances past its (empty) range so the cursor never stalls.
    const nextCursor = input.pageAnchor !== undefined ? resolveHeadCursor(input.anchors, entries, input.pageCursor) : input.pageCursor
    const anchors = cut !== undefined ? input.anchors.filter((anchor) => anchor.first <= entries.at(-1)!.id) : input.anchors
    return { entries, anchors, bytes, nextCursor, newerTrimmed: input.newerTrimmed || cut !== undefined, overflow: false }
  }
  const live = fitLiveEntryWindow(input.entries, input.anchors)
  if (!live.overflow) {
    return { ...live, nextCursor: resolveHeadCursor(live.anchors, live.entries, input.headFallbackCursor), newerTrimmed: input.pendingOverflow }
  }
  const anchors = input.pageAnchor !== undefined ? [input.pageAnchor] : []
  const rebased = fitLiveEntryWindow(input.pageEntries, anchors)
  return { entries: rebased.entries, anchors, bytes: rebased.bytes, overflow: false, nextCursor: resolveHeadCursor(anchors, rebased.entries, input.pageCursor), newerTrimmed: input.pendingOverflow }
}
