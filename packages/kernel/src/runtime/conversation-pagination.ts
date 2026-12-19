/**
 * Descending conversation detail pagination primitives and 3-state turn-boundary state machine.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Harness } from '@earendil-works/pi-durable'
import { coveredByRewind, rewindIntervalOf, type RewindInterval } from './conversation-service/input-rewind.js'
import { scanSdkEntries } from './sdk-ids.js'

export const TURN_SOFT_ENTRY_BUDGET = 200
export const TURN_HARD_ENTRY_CAP = 500
const TURN_SCAN_BATCH_SIZE = 100
const TURN_LOOKAHEAD_BATCH_SIZE = 20

export type DetailConversationHandle = NonNullable<Awaited<ReturnType<Harness['conversation']>>>
export interface RawDetailEntry { readonly id: number; readonly kind: string; readonly model?: readonly unknown[]; readonly data?: unknown }
export interface PageEntriesResult { readonly collected: RawDetailEntry[]; readonly nextCursor: unknown }
export type DescendingEntryVisibility = 'hidden' | 'rewind_marker' | 'displayable'
export type TurnScanPhase = 'trailing' | 'body' | 'head'
export type TurnEntryDecision = 'collect' | 'stop_before'

export function classifyDescendingEntry(raw: RawDetailEntry, rewindCuts: RewindInterval[], collectRewindsInline: boolean): DescendingEntryVisibility {
  if (raw.kind === 'helmx.rewind') {
    if (collectRewindsInline) {
      const iv = rewindIntervalOf(raw)
      if (iv !== undefined) rewindCuts.push(iv)
    }
    return 'rewind_marker'
  }
  if (raw.kind === 'pi.system' || coveredByRewind(raw.id, rewindCuts)) return 'hidden'
  return 'displayable'
}

export class TurnBoundaryTracker {
  private phase: TurnScanPhase = 'trailing'
  private completedTurns = 0

  constructor(private readonly targetTurns: number, private readonly softEntryBudget: number = TURN_SOFT_ENTRY_BUDGET) {}

  get currentPhase(): TurnScanPhase { return this.phase }
  get turnsCompleted(): number { return this.completedTurns }

  consume(kind: string, collectedCount: number): TurnEntryDecision {
    if (kind === 'helmx.input' || kind === 'pi.user') {
      if (this.phase !== 'head') { this.completedTurns += 1; this.phase = 'head' }
      return 'collect'
    }
    if (kind === 'pi.reset' || kind === 'pi.compaction') {
      if (this.phase === 'body') { this.completedTurns += 1; this.phase = 'head' }
      return 'collect'
    }
    if (this.phase === 'head' && (this.completedTurns >= this.targetTurns || (collectedCount >= this.softEntryBudget && this.completedTurns >= 1))) {
      return 'stop_before'
    }
    this.phase = 'body'
    return 'collect'
  }
}

export async function pageVisibleEntries(
  conversation: DetailConversationHandle, limit: number, initialCursor: unknown, rewindCuts: RewindInterval[], collectRewindsInline = false,
): Promise<PageEntriesResult> {
  const collected: RawDetailEntry[] = []
  for (let sdkCursor = initialCursor; ;) {
    const page = await scanSdkEntries(conversation, 'descending', limit - collected.length, sdkCursor, BACKGROUND_CONTEXT)
    for (const raw of page.items) {
      if (classifyDescendingEntry(raw, rewindCuts, collectRewindsInline) !== 'hidden') collected.push(raw)
    }
    if (page.next === undefined) return { collected, nextCursor: undefined }
    if (collected.length >= limit) return { collected, nextCursor: page.next }
    sdkCursor = page.next
  }
}

export async function pageVisibleTurns(
  conversation: DetailConversationHandle, targetTurns: number, initialCursor: unknown, rewindCuts: RewindInterval[], collectRewindsInline = false,
): Promise<PageEntriesResult> {
  const collected: RawDetailEntry[] = []
  const tracker = new TurnBoundaryTracker(targetTurns, TURN_SOFT_ENTRY_BUDGET)
  let sdkCursor = initialCursor
  let resumeAfterId: number | undefined
  let lookingAhead = false
  let seenRewindInLookahead = false

  for (;;) {
    const page = await scanSdkEntries(conversation, 'descending', lookingAhead ? TURN_LOOKAHEAD_BATCH_SIZE : TURN_SCAN_BATCH_SIZE, sdkCursor, BACKGROUND_CONTEXT)
    for (const raw of page.items) {
      const numericId = raw.id
      const visibility = classifyDescendingEntry(raw, rewindCuts, collectRewindsInline)
      if (lookingAhead) {
        if (visibility === 'rewind_marker') { seenRewindInLookahead = true; continue }
        if (visibility === 'hidden') { if (!seenRewindInLookahead) resumeAfterId = numericId; continue }
        return { collected, nextCursor: { after: resumeAfterId!, order: 'descending' } }
      }
      if (visibility === 'hidden') { if (collected.length > 0) resumeAfterId = numericId; continue }
      if (visibility === 'displayable' && tracker.consume(raw.kind, collected.length) === 'stop_before') {
        return { collected, nextCursor: { after: resumeAfterId!, order: 'descending' } }
      }
      collected.push(raw)
      resumeAfterId = numericId
      if (collected.length >= TURN_HARD_ENTRY_CAP) lookingAhead = true
    }
    if (page.next === undefined) break
    sdkCursor = page.next
  }
  return { collected, nextCursor: undefined }
}

/** The forward page starts just after its cursor. Its first run of entries may complete the preceding turn. */
export async function pageNewerEntries(
  conversation: DetailConversationHandle, cursor: DetailCursor, rewindCuts: RewindInterval[],
  options: { limit: number; turns?: number },
): Promise<PageEntriesResult> {
  const collected: RawDetailEntry[] = []
  let turns = 0
  let inHead = false
  let sdkCursor: unknown = cursor
  for (;;) {
    const page = await scanSdkEntries(conversation, 'ascending', TURN_SCAN_BATCH_SIZE, sdkCursor, BACKGROUND_CONTEXT)
    for (const raw of page.items) {
      if (classifyDescendingEntry(raw, rewindCuts, false) === 'hidden') continue
      const head = raw.kind === 'helmx.input' || raw.kind === 'pi.user' || raw.kind === 'pi.reset' || raw.kind === 'pi.compaction'
      if (collected.length >= options.limit || (head && !inHead && options.turns !== undefined && turns >= options.turns)) {
        return { collected, nextCursor: { after: collected.at(-1)?.id ?? cursor.after, order: 'ascending' } }
      }
      if (head && !inHead) turns += 1
      inHead = head
      collected.push(raw)
    }
    if (page.next === undefined) return { collected, nextCursor: undefined }
    sdkCursor = page.next
  }
}

export type DetailCursor = { after: number; order: 'ascending' | 'descending' }
