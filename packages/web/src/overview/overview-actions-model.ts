/**
 * Pure actionable attention-center helpers for ConversationOverview:
 * - Direct jump targets for errored conversations and unread final results
 * - Batch mark-read and error-acknowledgement via existing `PATCH /api/conversations/:id`
 */
import type { ConversationDetail, ConversationEntry, ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { conversationsApi } from '../lib/api.js'
import type { ToastNotice } from '../lib/types.js'

export const OVERVIEW_BATCH_PATCH_CONCURRENCY = 6

export interface ConversationOpenRequest {
  conversationId: number
  highlightEntryId?: string
}

export interface UnreadResultOpenRequest extends ConversationOpenRequest {
  /** Whether the resolved jump target points to a completed assistant reply rather than a non-assistant tail entry. */
  hasAssistantResult: boolean
}

const NON_EXECUTION_TAIL_KINDS = new Set([
  'helmx.input',
  'pi.reset',
  'pi.compaction',
  'helmx.rewind',
])

function resolveActiveSliceAfterReset(entries: ReadonlyArray<ConversationEntry>): ReadonlyArray<ConversationEntry> {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.kind === 'pi.reset') {
      return entries.slice(i + 1)
    }
  }
  return entries
}

function findEntryByLastId(
  entries: ReadonlyArray<ConversationEntry>,
  lastEntryId: number | undefined,
): ConversationEntry | undefined {
  if (typeof lastEntryId === 'number' && Number.isSafeInteger(lastEntryId) && lastEntryId > 0) {
    const idText = String(lastEntryId)
    const matched = entries.find((e) => e.id === idText)
    if (matched !== undefined) return matched
  }
  return entries.at(-1)
}

function findLatestAssistantInActiveRound(entries: ReadonlyArray<ConversationEntry>): ConversationEntry | undefined {
  const afterReset = resolveActiveSliceAfterReset(entries)
  for (let i = afterReset.length - 1; i >= 0; i -= 1) {
    const entry = afterReset[i]!
    if (entry.kind === 'pi.assistant') return entry
    if (entry.kind === 'helmx.input') return undefined
  }
  return undefined
}

/**
 * Build the open-target request for jumping directly to a conversation's latest error point.
 * When detail entries are already cached and show the tail entry is a non-execution marker
 * (e.g. human input / compaction / reset before any assistant failure turn), omit
 * `highlightEntryId` so the timeline falls through to the bottom `TurnErrorNotice`.
 */
export function resolveErrorJumpTarget(
  conv: Pick<ConversationSummary, 'id' | 'lastEntryId'>,
  detail?: Pick<ConversationDetail, 'entries'>,
): ConversationOpenRequest {
  const hasLastEntryId =
    typeof conv.lastEntryId === 'number' && Number.isSafeInteger(conv.lastEntryId) && conv.lastEntryId > 0
  if (!hasLastEntryId) {
    return { conversationId: conv.id }
  }
  if (detail !== undefined && detail.entries.length > 0) {
    const tail = findEntryByLastId(detail.entries, conv.lastEntryId)
    if (tail !== undefined && NON_EXECUTION_TAIL_KINDS.has(tail.kind)) {
      return { conversationId: conv.id }
    }
  }
  return {
    conversationId: conv.id,
    highlightEntryId: String(conv.lastEntryId),
  }
}

/**
 * Build the open-target request for jumping to an unread conversation's final result.
 * When detail entries are cached, prefers the latest `pi.assistant` reply in the active
 * turn instead of a trailing non-assistant entry, and marks `hasAssistantResult: false`
 * whenever the target is errored or has no assistant reply so UI copy stays honest.
 */
export function resolveUnreadFinalResultTarget(
  conv: Pick<ConversationSummary, 'id' | 'lastEntryId' | 'status'>,
  detail?: Pick<ConversationDetail, 'entries'>,
): UnreadResultOpenRequest {
  const hasLastEntryId =
    typeof conv.lastEntryId === 'number' && Number.isSafeInteger(conv.lastEntryId) && conv.lastEntryId > 0
  if (conv.status === 'error') {
    return {
      conversationId: conv.id,
      ...(hasLastEntryId ? { highlightEntryId: String(conv.lastEntryId) } : {}),
      hasAssistantResult: false,
    }
  }
  if (detail !== undefined && detail.entries.length > 0) {
    const tail = findEntryByLastId(detail.entries, conv.lastEntryId)
    if (tail !== undefined && tail.kind === 'pi.assistant') {
      return {
        conversationId: conv.id,
        highlightEntryId: tail.id,
        hasAssistantResult: true,
      }
    }
    const latestAssistant = findLatestAssistantInActiveRound(detail.entries)
    if (latestAssistant !== undefined) {
      return {
        conversationId: conv.id,
        highlightEntryId: latestAssistant.id,
        hasAssistantResult: true,
      }
    }
    return {
      conversationId: conv.id,
      ...(hasLastEntryId ? { highlightEntryId: String(conv.lastEntryId) } : {}),
      hasAssistantResult: false,
    }
  }
  return {
    conversationId: conv.id,
    ...(hasLastEntryId ? { highlightEntryId: String(conv.lastEntryId) } : {}),
    hasAssistantResult: hasLastEntryId,
  }
}

export interface BatchMutationOutcome {
  attempted: number
  fulfilled: number
  rejected: number
  firstError?: string
}

export type OverviewBatchNotice = Omit<ToastNotice, 'id' | 'createdAt'>

type BatchPatchTarget = Pick<ConversationSummary, 'id'> & { stateChangeSeq?: number }

function withOptionalExpectedStateSeq<T extends { unread?: boolean; clearError?: boolean }>(
  conv: BatchPatchTarget,
  patch: T,
): T & { expectedStateSeq?: number } {
  return typeof conv.stateChangeSeq === 'number' && Number.isSafeInteger(conv.stateChangeSeq)
    ? { ...patch, expectedStateSeq: conv.stateChangeSeq }
    : patch
}

async function runBatchPatch<T extends BatchPatchTarget>(
  targets: ReadonlyArray<T>,
  patch: { unread?: boolean; clearError?: boolean },
  concurrency = OVERVIEW_BATCH_PATCH_CONCURRENCY,
): Promise<BatchMutationOutcome> {
  if (targets.length === 0) return { attempted: 0, fulfilled: 0, rejected: 0 }
  const limit = Math.max(1, Math.min(concurrency, targets.length))
  const settled: Array<PromiseSettledResult<ConversationSummary>> = new Array(targets.length)
  let nextIndex = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = nextIndex
      nextIndex += 1
      if (idx >= targets.length) return
      const conv = targets[idx]!
      try {
        const value = await conversationsApi.patch(conv.id, withOptionalExpectedStateSeq(conv, patch))
        settled[idx] = { status: 'fulfilled', value }
      } catch (reason) {
        settled[idx] = { status: 'rejected', reason }
      }
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()))

  let fulfilled = 0
  let rejected = 0
  let firstError: string | undefined
  for (const res of settled) {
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

/** Mark unread conversations as read (`unread: false` with CAS watermark), aggregating partial failures honestly. */
export async function markConversationsRead(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'unread'> & { stateChangeSeq?: number }>,
): Promise<BatchMutationOutcome> {
  const targets = conversations.filter((c) => c.unread)
  return runBatchPatch(targets, { unread: false })
}

/** Acknowledge latest turn failures (`clearError: true` with CAS watermark) for errored conversations. */
export async function acknowledgeConversationErrors(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'status'> & { stateChangeSeq?: number }>,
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
  if (outcome.rejected === 0) {
    return {
      type: 'notification',
      level: 'info',
      title: t('shell.overview.clearErrorCompletedTitle'),
      body: t('shell.overview.clearErrorCompletedBody', { count: outcome.fulfilled }),
    }
  }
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
    body: t('shell.overview.clearErrorPartialBody', { fulfilled: outcome.fulfilled, rejected: outcome.rejected }) + suffix,
  }
}
