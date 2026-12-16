/** Live-clock gate shared by the per-conversation timing readouts (title meta popover); the waiting stopwatch itself lives on AssistantTurn. */
import type { ConversationStatus } from '@helmx/protocol/browser'

export interface ConversationDurationInput {
  status: ConversationStatus
  runDurationMs?: number
  runStartedAt?: number
  pendingAskSince?: number
  pendingAskCount?: number
  completionSeq?: number
  createdAt?: number
  updatedAt?: number
}

const isPos = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
const isNonNeg = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

export function conversationDurationNeedsLiveClock(conv: ConversationDurationInput): boolean {
  const hasPendingAsk = isPos(conv.pendingAskCount)
  const isBlocked = conv.status === 'blocked' || hasPendingAsk
  if (isBlocked && (conv.pendingAskCount === undefined || hasPendingAsk) && isNonNeg(conv.pendingAskSince)) return true
  return (conv.status === 'working' || (isBlocked && isNonNeg(conv.runStartedAt))) && isNonNeg(conv.runStartedAt)
}
