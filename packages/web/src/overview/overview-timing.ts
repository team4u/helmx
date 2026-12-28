import type { ConversationSummary } from '@helmx/protocol/browser'
import { isVisibleRun } from '../shell/conversation-status-model.js'
import type { OverviewCard, OverviewDescendant } from './overview-model.js'

export interface OverviewCardTiming {
  waitingMs?: number
  runningMs?: number
  settledRunMs?: number
}

/** Honest visual thresholds for flagging long-running turns and long-waiting approvals. */
export const OVERVIEW_LONG_RUNNING_THRESHOLD_MS = 120_000
export const OVERVIEW_LONG_WAITING_THRESHOLD_MS = 300_000

export const isOverviewLongRunning = (ms: number | undefined): boolean =>
  typeof ms === 'number' && Number.isFinite(ms) && ms >= OVERVIEW_LONG_RUNNING_THRESHOLD_MS

export const isOverviewLongWaiting = (ms: number | undefined): boolean =>
  typeof ms === 'number' && Number.isFinite(ms) && ms >= OVERVIEW_LONG_WAITING_THRESHOLD_MS

const isFiniteTime = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const hasPendingAsk = (c: Pick<ConversationSummary, 'pendingAskCount'>): boolean =>
  typeof c.pendingAskCount === 'number' && Number.isFinite(c.pendingAskCount) && c.pendingAskCount > 0

function waitingAnchorOf(conv: Pick<ConversationSummary, 'status' | 'pendingAskCount' | 'pendingAskSince'>): number | undefined {
  const pending = hasPendingAsk(conv)
  if (conv.status !== 'blocked' && !pending) return undefined
  if (conv.pendingAskCount !== undefined && !pending) return undefined
  return isFiniteTime(conv.pendingAskSince) ? conv.pendingAskSince : undefined
}

export function resolveOverviewCardWaitingSince(card: OverviewCard): number | undefined {
  if (card.bucket !== 'needs_attention' || !card.hasWaiting) return undefined
  if (card.waitingSince !== undefined) return card.waitingSince
  let earliest = waitingAnchorOf(card.root)
  for (const member of card.tree.members) {
    if (member.id === card.root.id) continue
    const anchor = waitingAnchorOf(member)
    if (anchor !== undefined) earliest = earliest === undefined ? anchor : Math.min(earliest, anchor)
  }
  return earliest
}

export function resolveOverviewCardRunStartedAt(card: OverviewCard): number | undefined {
  if (card.bucket !== 'running') return undefined
  if (card.runningSince !== undefined) return card.runningSince
  if (isVisibleRun(card.root) && isFiniteTime(card.root.runStartedAt)) return card.root.runStartedAt
  let earliest: number | undefined
  for (const member of card.tree.members) {
    if (member.id !== card.root.id && isVisibleRun(member) && isFiniteTime(member.runStartedAt)) {
      earliest = earliest === undefined ? member.runStartedAt : Math.min(earliest, member.runStartedAt)
    }
  }
  return earliest
}

export function resolveOverviewDescendantChipAnchor(
  descendant: OverviewDescendant,
): { kind: 'waiting' | 'running'; since: number } | undefined {
  const waitingSince = waitingAnchorOf(descendant.conv)
  if (waitingSince !== undefined) return { kind: 'waiting', since: waitingSince }
  if (isVisibleRun(descendant.conv) && isFiniteTime(descendant.conv.runStartedAt)) {
    return { kind: 'running', since: descendant.conv.runStartedAt }
  }
  return undefined
}

export function resolveOverviewCardTiming(card: OverviewCard, nowMs?: number): OverviewCardTiming {
  const hasNow = isFiniteTime(nowMs)
  if (card.bucket === 'needs_attention' && card.hasWaiting) {
    const since = resolveOverviewCardWaitingSince(card)
    return since !== undefined && hasNow ? { waitingMs: Math.max(0, nowMs - since) } : {}
  }
  if (card.bucket === 'running') {
    const since = resolveOverviewCardRunStartedAt(card)
    if (since !== undefined && hasNow) return { runningMs: Math.max(0, nowMs - since) }
    const ms = card.root.runDurationMs
    return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? { settledRunMs: ms } : {}
  }
  if (card.bucket === 'unread_done' || card.bucket === 'quiet' || card.bucket === 'archived') {
    const ms = card.root.runDurationMs
    return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? { settledRunMs: ms } : {}
  }
  return {}
}

export const DEFAULT_OVERVIEW_SEARCH_DEBOUNCE_MS = 180
let overviewSearchDebounceMs = DEFAULT_OVERVIEW_SEARCH_DEBOUNCE_MS
export const getOverviewSearchDebounceMs = (): number => overviewSearchDebounceMs
export const patchOverviewSearchDebounceMs = (ms: number): void => { overviewSearchDebounceMs = ms }
export const resetOverviewSearchDebounceMs = (): void => { overviewSearchDebounceMs = DEFAULT_OVERVIEW_SEARCH_DEBOUNCE_MS }
