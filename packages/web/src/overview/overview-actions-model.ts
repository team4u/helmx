import type { ConversationDetail, ConversationEntry, ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { conversationsApi } from '../lib/api.js'
import type { ToastNotice } from '../lib/types.js'

export const OVERVIEW_BATCH_PATCH_CONCURRENCY = 6

export interface ConversationOpenRequest {
  conversationId: number
  highlightEntryId?: string
}

export interface UnreadResultOpenRequest extends ConversationOpenRequest {
  hasAssistantResult: boolean
}

export interface BatchMutationOutcome {
  attempted: number
  fulfilled: number
  rejected: number
  firstError?: string
}

export type OverviewBatchNotice = Omit<ToastNotice, 'id' | 'createdAt'>

const NON_EXECUTION_TAIL_KINDS = new Set(['helmx.input', 'pi.reset', 'pi.compaction', 'helmx.rewind'])
const isPositiveSafeInt = (v: number | undefined): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

function findEntryByLastId(entries: ReadonlyArray<ConversationEntry>, lastEntryId: number | undefined): ConversationEntry | undefined {
  if (isPositiveSafeInt(lastEntryId)) {
    const matched = entries.find((e) => e.id === String(lastEntryId))
    if (matched) return matched
  }
  return entries.at(-1)
}

function findLatestAssistantInActiveRound(entries: ReadonlyArray<ConversationEntry>): ConversationEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!
    if (e.kind === 'pi.assistant') return e
    if (e.kind === 'helmx.input' || e.kind === 'pi.reset') return undefined
  }
  return undefined
}

export function resolveErrorJumpTarget(
  conv: Pick<ConversationSummary, 'id' | 'lastEntryId'>,
  detail?: Pick<ConversationDetail, 'entries'>,
): ConversationOpenRequest {
  if (!isPositiveSafeInt(conv.lastEntryId)) return { conversationId: conv.id }
  if (detail?.entries.length) {
    const tail = findEntryByLastId(detail.entries, conv.lastEntryId)
    if (tail && NON_EXECUTION_TAIL_KINDS.has(tail.kind)) return { conversationId: conv.id }
  }
  return { conversationId: conv.id, highlightEntryId: String(conv.lastEntryId) }
}

export function resolveUnreadFinalResultTarget(
  conv: Pick<ConversationSummary, 'id' | 'lastEntryId' | 'status'>,
  detail?: Pick<ConversationDetail, 'entries'>,
): UnreadResultOpenRequest {
  const lastId = isPositiveSafeInt(conv.lastEntryId) ? String(conv.lastEntryId) : undefined
  if (conv.status === 'error') return { conversationId: conv.id, ...(lastId ? { highlightEntryId: lastId } : {}), hasAssistantResult: false }
  if (detail?.entries.length) {
    const tail = findEntryByLastId(detail.entries, conv.lastEntryId)
    if (tail?.kind === 'pi.assistant') return { conversationId: conv.id, highlightEntryId: tail.id, hasAssistantResult: true }
    const latest = findLatestAssistantInActiveRound(detail.entries)
    if (latest) return { conversationId: conv.id, highlightEntryId: latest.id, hasAssistantResult: true }
    return { conversationId: conv.id, ...(lastId ? { highlightEntryId: lastId } : {}), hasAssistantResult: false }
  }
  return { conversationId: conv.id, ...(lastId ? { highlightEntryId: lastId } : {}), hasAssistantResult: lastId !== undefined }
}

type BatchPatchTarget = Pick<ConversationSummary, 'id'> & { stateChangeSeq?: number }

async function runBatchPatch<T extends BatchPatchTarget>(
  targets: ReadonlyArray<T>,
  patch: { unread?: boolean; clearError?: boolean },
  concurrency = OVERVIEW_BATCH_PATCH_CONCURRENCY,
): Promise<BatchMutationOutcome> {
  if (targets.length === 0) return { attempted: 0, fulfilled: 0, rejected: 0 }
  const settled: Array<PromiseSettledResult<ConversationSummary>> = new Array(targets.length)
  let nextIdx = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = nextIdx++
      if (idx >= targets.length) return
      const conv = targets[idx]!
      const body = typeof conv.stateChangeSeq === 'number' && Number.isSafeInteger(conv.stateChangeSeq) ? { ...patch, expectedStateSeq: conv.stateChangeSeq } : patch
      try { settled[idx] = { status: 'fulfilled', value: await conversationsApi.patch(conv.id, body) } }
      catch (reason) { settled[idx] = { status: 'rejected', reason } }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, targets.length)) }, worker))

  let fulfilled = 0
  let rejected = 0
  let firstError: string | undefined
  for (const res of settled) {
    if (res.status === 'fulfilled') fulfilled += 1
    else {
      rejected += 1
      if (firstError === undefined) firstError = res.reason instanceof Error ? res.reason.message : String(res.reason)
    }
  }
  return { attempted: targets.length, fulfilled, rejected, ...(firstError !== undefined ? { firstError } : {}) }
}

export const markConversationsRead = (
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'unread'> & { stateChangeSeq?: number }>,
): Promise<BatchMutationOutcome> => runBatchPatch(conversations.filter((c) => c.unread), { unread: false })

export const acknowledgeConversationErrors = (
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'status'> & { stateChangeSeq?: number }>,
): Promise<BatchMutationOutcome> => runBatchPatch(conversations.filter((c) => c.status === 'error'), { clearError: true })

function formatBatchNotice(
  outcome: BatchMutationOutcome,
  t: WebMessageTranslator,
  keys: { okTitle: WebMessageKey; okBody: WebMessageKey; failTitle: WebMessageKey; failBody: WebMessageKey; partialTitle: WebMessageKey; partialBody: WebMessageKey },
): OverviewBatchNotice {
  if (outcome.rejected === 0) {
    return { type: 'notification', level: 'info', title: t(keys.okTitle), body: t(keys.okBody, { count: outcome.fulfilled }) }
  }
  const suffix = outcome.firstError !== undefined ? t('shell.archive.errorSuffix', { error: outcome.firstError }) : ''
  return outcome.fulfilled === 0
    ? { type: 'notification', level: 'error', title: t(keys.failTitle), body: t(keys.failBody, { count: outcome.rejected }) + suffix }
    : { type: 'notification', level: 'warning', title: t(keys.partialTitle), body: t(keys.partialBody, { fulfilled: outcome.fulfilled, rejected: outcome.rejected }) + suffix }
}

export const markReadBatchNotice = (outcome: BatchMutationOutcome, t: WebMessageTranslator): OverviewBatchNotice =>
  formatBatchNotice(outcome, t, {
    okTitle: 'shell.overview.markReadCompletedTitle',
    okBody: 'shell.overview.markReadCompletedBody',
    failTitle: 'shell.overview.markReadFailedTitle',
    failBody: 'shell.overview.markReadFailedBody',
    partialTitle: 'shell.overview.markReadPartialTitle',
    partialBody: 'shell.overview.markReadPartialBody',
  })

export const clearErrorBatchNotice = (outcome: BatchMutationOutcome, t: WebMessageTranslator): OverviewBatchNotice =>
  formatBatchNotice(outcome, t, {
    okTitle: 'shell.overview.clearErrorCompletedTitle',
    okBody: 'shell.overview.clearErrorCompletedBody',
    failTitle: 'shell.overview.clearErrorFailedTitle',
    failBody: 'shell.overview.clearErrorFailedBody',
    partialTitle: 'shell.overview.clearErrorPartialTitle',
    partialBody: 'shell.overview.clearErrorPartialBody',
  })
