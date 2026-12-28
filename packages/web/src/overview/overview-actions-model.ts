import { hasDialogueEntry } from '../conversation/entry-window-model.js'
import type { OverviewCard } from './overview-model.js'
import { isQuiet } from '../lib/quiet-turn.js'
import type { ConversationDetail, ConversationEntry, ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { errorText } from '../lib/error-text.js'
import { conversationsApi } from '../lib/api.js'
import { batchResultNotice, type BatchResultCounts } from '../lib/batch-result-notice.js'

export const OVERVIEW_BATCH_PATCH_CONCURRENCY = 6

export interface ConversationOpenRequest {
  conversationId: number
  highlightEntryId?: number
  askId?: string
}

export interface UnreadResultOpenRequest extends ConversationOpenRequest {
  hasAssistantResult: boolean
}

export interface BatchMutationOutcome extends BatchResultCounts {
  attempted: number
  failedIds: number[]
}

const NON_EXECUTION_TAIL_KINDS = new Set(['helmx.input', 'pi.reset', 'pi.compaction', 'helmx.rewind'])
const isPositiveSafeInt = (v: number | undefined): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

function findEntryByLastId(entries: ReadonlyArray<ConversationEntry>, lastEntryId: number | undefined): ConversationEntry | undefined {
  if (isPositiveSafeInt(lastEntryId)) {
    const matched = entries.find((e) => e.id === lastEntryId)
    if (matched) return matched
  }
  return entries.at(-1)
}

function findLatestAssistantInActiveRound(entries: ReadonlyArray<ConversationEntry>): ConversationEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!
    if (isQuiet(e)) continue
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
  return { conversationId: conv.id, highlightEntryId: conv.lastEntryId }
}

export function resolveUnreadFinalResultTarget(
  conv: Pick<ConversationSummary, 'id' | 'lastEntryId' | 'status'>,
  detail?: Pick<ConversationDetail, 'entries'>,
): UnreadResultOpenRequest {
  const lastId = isPositiveSafeInt(conv.lastEntryId) ? conv.lastEntryId : undefined
  if (conv.status === 'error') return { conversationId: conv.id, ...(lastId ? { highlightEntryId: lastId } : {}), hasAssistantResult: false }
  if (detail?.entries.length && (!lastId || hasDialogueEntry(detail.entries, lastId))) {
    const tail = findEntryByLastId(detail.entries, conv.lastEntryId)
    if (tail?.kind === 'pi.assistant' && !isQuiet(tail)) return { conversationId: conv.id, highlightEntryId: tail.id, hasAssistantResult: true }
    const latest = findLatestAssistantInActiveRound(detail.entries)
    if (latest) return { conversationId: conv.id, highlightEntryId: latest.id, hasAssistantResult: true }
    return { conversationId: conv.id, ...(lastId && !isQuiet(tail) ? { highlightEntryId: lastId } : {}), hasAssistantResult: false }
  }
  if (isQuiet(conv)) return { conversationId: conv.id, hasAssistantResult: false }
  return { conversationId: conv.id, ...(lastId ? { highlightEntryId: lastId } : {}), hasAssistantResult: lastId !== undefined }
}

type BatchPatchTarget = Pick<ConversationSummary, 'id'> & { stateChangeSeq?: number }
type ExpectedScope = string | string[] | ((id: number) => string | undefined)

async function runBatchPatch<T extends BatchPatchTarget>(
  targets: ReadonlyArray<T>,
  patch: { unread?: boolean; clearError?: boolean; pinned?: boolean },
  checkScope?: (ids: readonly number[]) => string | undefined,
  expectedScope?: ExpectedScope,
): Promise<BatchMutationOutcome> {
  if (!targets.length) return { attempted: 0, fulfilled: 0, rejected: 0, failedIds: [] }
  // Store failures by request index so completion order cannot change the first diagnostic.
  const failures: Array<{ id: number; reason: unknown }> = []
  let nextIdx = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = nextIdx++
      if (idx >= targets.length) return
      const conv = targets[idx]!
      const body = typeof conv.stateChangeSeq === 'number' && Number.isSafeInteger(conv.stateChangeSeq) ? { ...patch, expectedStateSeq: conv.stateChangeSeq } : patch
      try {
        const error = checkScope?.([conv.id])
        if (error) throw new Error(error)
        const scope = typeof expectedScope === 'function' ? expectedScope(conv.id) : expectedScope
        await conversationsApi.patch(conv.id, scope === undefined ? body : { ...body, expectedScope: scope })
      } catch (reason) {
        failures[idx] = { id: conv.id, reason }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(OVERVIEW_BATCH_PATCH_CONCURRENCY, targets.length) }, worker))

  const rejected = failures.filter(Boolean)
  const failedIds = rejected.map(({ id }) => id)
  const first = rejected[0]
  return {
    attempted: targets.length,
    fulfilled: targets.length - failedIds.length,
    rejected: failedIds.length,
    failedIds,
    ...(first && { firstError: errorText(first.reason) }),
  }
}

type ReadTarget = Pick<ConversationSummary, 'id' | 'status' | 'unread' | 'stateChangeSeq'>
type ResultCard<Root extends ReadTarget> = Pick<OverviewCard, 'childMatch'> & { root: Root; bucket: OverviewCard['bucket'] | null }
const unreadCompletion = (root: ReadTarget, viewed?: ReadonlySet<number>) => root.status === 'done' && root.unread && !viewed?.has(root.id)

// A tree can still have an unread root while a child runs or waits for an answer.
export function unreadResultTarget<Root extends ReadTarget>(card: ResultCard<Root>, viewed?: ReadonlySet<number>) {
  if (!card.childMatch && card.bucket === 'unread_done' && unreadCompletion(card.root, viewed)) return card.root
}

export function unreadResultTargets<Root extends ReadTarget>(cards: readonly ResultCard<Root>[]) {
  return cards.flatMap(card => unreadResultTarget(card) ?? [])
}

export const markConversationsRead = (
  conversations: readonly ReadTarget[],
  checkScope?: (ids: readonly number[]) => string | undefined,
  expectedScope?: ExpectedScope,
): Promise<BatchMutationOutcome> => runBatchPatch(conversations.filter(c => unreadCompletion(c)), { unread: false }, checkScope, expectedScope)

export const acknowledgeConversationErrors = (
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'status'> & { stateChangeSeq?: number }>,
  checkScope?: (ids: readonly number[]) => string | undefined,
  expectedScope?: string,
): Promise<BatchMutationOutcome> => runBatchPatch(conversations.filter((c) => c.status === 'error'), { clearError: true }, checkScope, expectedScope)

export const setConversationsPinned = (
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'pinned' | 'stateChangeSeq'>>,
  pinned: boolean,
  checkScope?: (ids: readonly number[]) => string | undefined,
  expectedScope?: string,
): Promise<BatchMutationOutcome> => runBatchPatch(conversations.filter((c) => Boolean(c.pinned) !== pinned), { pinned }, checkScope, expectedScope)

export const markReadBatchNotice = (outcome: BatchResultCounts, t: WebMessageTranslator) =>
  batchResultNotice(t, outcome, {
    success: t('shell.overview.markReadCompleted', { count: outcome.fulfilled }),
    partial: t('shell.overview.markReadPartialTitle'),
    failure: t('shell.overview.markReadFailedTitle'),
  })

export const clearErrorBatchNotice = (outcome: BatchResultCounts, t: WebMessageTranslator) =>
  batchResultNotice(t, outcome, {
    success: t('shell.overview.clearErrorCompleted', { count: outcome.fulfilled }),
    partial: t('shell.overview.clearErrorPartialTitle'),
    failure: t('shell.overview.clearErrorFailedTitle'),
  })
