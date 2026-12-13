/**
 * Pure actionable attention-center helpers for ConversationOverview:
 * - Direct jump targets for errored conversations and unread final results
 * - Batch mark-read and error-acknowledgement via existing `PATCH /api/conversations/:id`
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { conversationsApi } from '../lib/api.js'
import type { ToastNotice } from '../lib/types.js'

export interface ConversationOpenRequest {
  conversationId: number
  highlightEntryId?: string
}

/** Build the open-target request for jumping directly to a conversation's latest error point. */
export function resolveErrorJumpTarget(
  conv: Pick<ConversationSummary, 'id' | 'lastEntryId'>,
): ConversationOpenRequest {
  return {
    conversationId: conv.id,
    ...(typeof conv.lastEntryId === 'number' && Number.isSafeInteger(conv.lastEntryId) && conv.lastEntryId > 0
      ? { highlightEntryId: String(conv.lastEntryId) }
      : {}),
  }
}

/** Build the open-target request for jumping directly to an unread conversation's final result. */
export function resolveUnreadFinalResultTarget(
  conv: Pick<ConversationSummary, 'id' | 'lastEntryId'>,
): ConversationOpenRequest {
  return {
    conversationId: conv.id,
    ...(typeof conv.lastEntryId === 'number' && Number.isSafeInteger(conv.lastEntryId) && conv.lastEntryId > 0
      ? { highlightEntryId: String(conv.lastEntryId) }
      : {}),
  }
}

export interface BatchMutationOutcome {
  attempted: number
  fulfilled: number
  rejected: number
  firstError?: string
}

export type OverviewBatchNotice = Omit<ToastNotice, 'id' | 'createdAt'>

async function runBatchPatch(
  targets: ReadonlyArray<Pick<ConversationSummary, 'id'>>,
  patch: { unread?: boolean; clearError?: boolean },
): Promise<BatchMutationOutcome> {
  if (targets.length === 0) return { attempted: 0, fulfilled: 0, rejected: 0 }
  const results = await Promise.allSettled(
    targets.map((conv) => conversationsApi.patch(conv.id, patch)),
  )
  let fulfilled = 0
  let rejected = 0
  let firstError: string | undefined
  for (const res of results) {
    if (res.status === 'fulfilled') {
      fulfilled += 1
      continue
    }
    rejected += 1
    if (firstError === undefined) {
      firstError = res.reason instanceof Error ? res.reason.message : String(res.reason)
    }
  }
  return { attempted: targets.length, fulfilled, rejected, ...(firstError !== undefined ? { firstError } : {}) }
}

/** Mark unread conversations as read (`unread: false`), aggregating partial failures honestly. */
export async function markConversationsRead(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'unread'>>,
): Promise<BatchMutationOutcome> {
  const targets = conversations.filter((c) => c.unread)
  return runBatchPatch(targets, { unread: false })
}

/** Acknowledge latest turn failures (`clearError: true`) for errored conversations. */
export async function acknowledgeConversationErrors(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'status'>>,
): Promise<BatchMutationOutcome> {
  const targets = conversations.filter((c) => c.status === 'error')
  return runBatchPatch(targets, { clearError: true })
}

export function markReadBatchNotice(
  outcome: BatchMutationOutcome,
  t: WebMessageTranslator,
): OverviewBatchNotice {
  if (outcome.rejected === 0) {
    return {
      type: 'notification',
      level: 'info',
      title: t('shell.overview.markReadCompletedTitle'),
      body: t('shell.overview.markReadCompletedBody', { count: outcome.fulfilled }),
    }
  }
  const suffix = outcome.firstError !== undefined ? t('shell.archive.errorSuffix', { error: outcome.firstError }) : ''
  if (outcome.fulfilled === 0) {
    return {
      type: 'notification',
      level: 'error',
      title: t('shell.overview.markReadFailedTitle'),
      body: t('shell.overview.markReadFailedBody', { count: outcome.rejected }) + suffix,
    }
  }
  return {
    type: 'notification',
    level: 'warning',
    title: t('shell.overview.markReadPartialTitle'),
    body: t('shell.overview.markReadPartialBody', { fulfilled: outcome.fulfilled, rejected: outcome.rejected }) + suffix,
  }
}

export function clearErrorBatchNotice(
  outcome: BatchMutationOutcome,
  t: WebMessageTranslator,
): OverviewBatchNotice {
  const suffix = outcome.firstError !== undefined ? t('shell.archive.errorSuffix', { error: outcome.firstError }) : ''
  if (outcome.fulfilled === 0) {
    return {
      type: 'notification',
      level: 'error',
      title: t('shell.overview.clearErrorFailedTitle'),
      body: t('shell.overview.clearErrorFailedBody', { count: outcome.rejected }) + suffix,
    }
  }
  return {
    type: 'notification',
    level: 'warning',
    title: t('shell.overview.clearErrorPartialTitle'),
    body: t('shell.overview.markReadPartialBody', { fulfilled: outcome.fulfilled, rejected: outcome.rejected }) + suffix,
  }
}
