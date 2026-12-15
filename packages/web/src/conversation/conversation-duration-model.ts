/** Pure display model for the Composer waiting-approval duration readout. */
import type { ConversationStatus } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { formatStopwatchMs, resolveConversationTiming } from '../lib/format.js'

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

export function conversationDurationLabel(conv: ConversationDurationInput, nowMs: number | undefined, t: WebMessageTranslator): string | null {
  const timing = resolveConversationTiming(conv, nowMs)
  return timing.isBlocked && timing.waitingMs !== undefined
    ? t('composer.duration.waiting', { duration: formatStopwatchMs(timing.waitingMs) })
    : null
}
