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
import type { ConversationDetail, ConversationEntry } from '@helmx/protocol/browser'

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
  readonly first: string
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

/** Entry kinds that start a new turn; head/tail trims snap to them so the window never splits a turn. */
export const isTurnBoundaryKind = (kind: string): boolean =>
  kind === 'helmx.input' || kind === 'pi.user' || kind === 'pi.reset' || kind === 'pi.compaction'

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

export const isEntryWindowOverBudget = (entryCount: number, bytes: number): boolean =>
  entryCount > ENTRY_WINDOW_MAX_ENTRIES || bytes > ENTRY_WINDOW_MAX_BYTES

const compareEntryIds = (a: string, b: string): number => {
  const na = Number(a), nb = Number(b)
  if (Number.isSafeInteger(na) && Number.isSafeInteger(nb)) return na - nb
  return a < b ? -1 : a > b ? 1 : 0
}

const indexOfEntryId = (entries: ReadonlyArray<ConversationEntry>, id: string): number => entries.findIndex((e) => e.id === id)

/** Anchor of the page segment containing `id` (the newest anchor whose `first` is not newer than `id`). */
const anchorAt = (anchors: ReadonlyArray<EntryWindowAnchor>, id: string): EntryWindowAnchor | undefined => {
  let found: EntryWindowAnchor | undefined
  for (const anchor of anchors) {
    if (compareEntryIds(anchor.first, id) > 0) break
    found = anchor
  }
  return found
}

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
  if (anchors.some((a) => a.first === anchor.first)) return anchors
  const next = [...anchors]
  let at = next.length
  while (at > 0 && compareEntryIds(next[at - 1]!.first, anchor.first) > 0) at -= 1
  next.splice(at, 0, anchor)
  return next
}

/** Smallest head cut that brings the tail inside the trim target; `undefined` when within budget. */
const planHeadCut = (entries: ReadonlyArray<ConversationEntry>): number | undefined => {
  const bytes = sumEntryBytes(entries)
  if (!isEntryWindowOverBudget(entries.length, bytes)) return undefined
  const targetCount = Math.floor(ENTRY_WINDOW_MAX_ENTRIES * ENTRY_WINDOW_TRIM_RATIO)
  const targetBytes = Math.floor(ENTRY_WINDOW_MAX_BYTES * ENTRY_WINDOW_TRIM_RATIO)
  let cut = Math.max(0, entries.length - targetCount)
  let tailBytes = 0
  for (let i = entries.length - 1; i >= cut; i -= 1) {
    tailBytes += estimateEntryBytes(entries[i]!)
    if (tailBytes > targetBytes) { cut = i + 1; break }
  }
  cut = Math.min(cut, entries.length - 1)
  return cut > 0 ? cut : undefined
}

/** Largest tail cut that keeps the head inside the trim target; `undefined` when within budget. */
const planTailCut = (entries: ReadonlyArray<ConversationEntry>): number | undefined => {
  const bytes = sumEntryBytes(entries)
  if (!isEntryWindowOverBudget(entries.length, bytes)) return undefined
  const targetCount = Math.floor(ENTRY_WINDOW_MAX_ENTRIES * ENTRY_WINDOW_TRIM_RATIO)
  const targetBytes = Math.floor(ENTRY_WINDOW_MAX_BYTES * ENTRY_WINDOW_TRIM_RATIO)
  let cut = Math.min(entries.length, targetCount)
  let headBytes = 0
  for (let i = 0; i < cut; i += 1) {
    headBytes += estimateEntryBytes(entries[i]!)
    if (headBytes > targetBytes) { cut = i; break }
  }
  cut = Math.max(1, cut)
  return cut < entries.length ? cut : undefined
}

const snapForwardToTurnStart = (entries: ReadonlyArray<ConversationEntry>, cut: number): number => {
  let i = cut
  while (i < entries.length - 1 && !isTurnBoundaryKind(entries[i]!.kind) && i - cut < BOUNDARY_SCAN_LIMIT) i += 1
  return i
}

const snapBackwardToTurnStart = (entries: ReadonlyArray<ConversationEntry>, cut: number): number => {
  let i = cut
  while (i > 0 && !isTurnBoundaryKind(entries[i]!.kind) && cut - i < BOUNDARY_SCAN_LIMIT) i -= 1
  return i > 0 && isTurnBoundaryKind(entries[i]!.kind) ? i : cut
}

/**
 * Drop the oldest turns of a live-growing window. A head is only valid inside a page fetched
 * with a cursor (`before`) or at a page start, so the cut backs off to the newest page start
 * when it lands in live-only entries or inside a latest-page segment; `undefined` means the
 * head cannot be trimmed at all.
 */
const trimHead = (entries: ReadonlyArray<ConversationEntry>, anchors: ReadonlyArray<EntryWindowAnchor>): { entries: ConversationEntry[]; anchors: ReadonlyArray<EntryWindowAnchor> } | undefined => {
  const planned = planHeadCut(entries)
  if (planned === undefined) return undefined
  let cut = snapForwardToTurnStart(entries, planned)
  const segment = anchorAt(anchors, entries[cut]!.id)
  if (segment === undefined) {
    const newestPage = anchors.at(-1)
    if (newestPage === undefined) return undefined
    const pageStart = indexOfEntryId(entries, newestPage.first)
    if (pageStart <= 0) return undefined
    cut = pageStart
  } else if (segment.before === undefined && segment.first !== entries[cut]!.id) {
    const pageStart = indexOfEntryId(entries, segment.first)
    if (pageStart <= 0) return undefined
    cut = pageStart
  }
  const headId = entries[cut]!.id
  const headSegment = anchorAt(anchors, headId)
  return {
    entries: entries.slice(cut),
    anchors: anchors.filter((a) => a === headSegment || compareEntryIds(a.first, headId) >= 0),
  }
}

/** Drop the newest turns so deep paging keeps the head the user is reading. */
const trimTail = (entries: ReadonlyArray<ConversationEntry>): ConversationEntry[] | undefined => {
  const planned = planTailCut(entries)
  if (planned === undefined) return undefined
  return entries.slice(0, snapBackwardToTurnStart(entries, planned))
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
  if (!isEntryWindowOverBudget(entries.length, bytes)) return { entries, anchors, bytes, overflow: false }
  const trimmed = trimHead(entries, anchors)
  if (trimmed === undefined) return { entries, anchors, bytes, overflow: true }
  const trimmedBytes = sumEntryBytes(trimmed.entries)
  return { ...trimmed, bytes: trimmedBytes, overflow: isEntryWindowOverBudget(trimmed.entries.length, trimmedBytes) }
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
    const trimmed = trimTail(input.entries)
    const entries = trimmed ?? input.entries
    const bytes = sumEntryBytes(entries)
    // A page without visible entries still advances past its (empty) range so the cursor never stalls.
    const nextCursor = input.pageAnchor !== undefined ? resolveHeadCursor(input.anchors, entries, input.pageCursor) : input.pageCursor
    return { entries, anchors: input.anchors, bytes, nextCursor, newerTrimmed: input.newerTrimmed || trimmed !== undefined, overflow: false }
  }
  const live = fitLiveEntryWindow(input.entries, input.anchors)
  if (!live.overflow) {
    return { ...live, nextCursor: resolveHeadCursor(live.anchors, live.entries, input.headFallbackCursor), newerTrimmed: input.pendingOverflow }
  }
  const anchors = input.pageAnchor !== undefined ? [input.pageAnchor] : []
  const rebased = fitLiveEntryWindow(input.pageEntries, anchors)
  return { entries: rebased.entries, anchors, bytes: rebased.bytes, overflow: false, nextCursor: resolveHeadCursor(anchors, rebased.entries, input.pageCursor), newerTrimmed: input.pendingOverflow }
}
