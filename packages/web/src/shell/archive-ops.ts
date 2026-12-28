import { batchResultNotice, type BatchResultCounts } from '../lib/batch-result-notice.js'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import type { ToastNotice, ToastNoticeAction } from '../lib/types.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import {
  archiveConversationTags,
  isConversationArchived,
  restoreConversationTags,
  type ArchiveUndoHistory,
} from '../conversation/archive-model.js'

export const ARCHIVE_UNDO_DURATION_MS = 7000

export const resolveUndoSnapshot = (
  live: ConversationSummary | undefined,
  acked: ConversationSummary,
): ConversationSummary | undefined => (live === undefined ? undefined : live.stateChangeSeq >= acked.stateChangeSeq ? live : acked)

export async function patchConversationArchived(
  conv: Pick<ConversationSummary, 'id' | 'tags'>,
  archived: boolean,
  opts?: { expectedStateSeq?: number; expectedScope?: string },
): Promise<ConversationSummary> {
  const tags = archived ? archiveConversationTags(conv.tags) : restoreConversationTags(conv.tags)
  return conversationsApi.patch(conv.id, { tags,
    ...(opts?.expectedStateSeq !== undefined && { expectedStateSeq: opts.expectedStateSeq }),
    ...(opts?.expectedScope !== undefined && { expectedScope: opts.expectedScope }),
  })
}

export interface SingleArchiveWithUndoOptions {
  conversation: Pick<ConversationSummary, 'id' | 'tags' | 'stateChangeSeq'>
  targetArchived: boolean
  expectedScope?: string
  getConversation?: (id: number) => ConversationSummary | undefined
  readConversations?: (ids: readonly number[]) => Promise<ReadonlyMap<number, ConversationSummary>>
  undoHistory?: ArchiveUndoHistory
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  t: WebMessageTranslator
}

type ArchiveContext = Omit<SingleArchiveWithUndoOptions, 'conversation'>

export function archiveUndoContext(store: HelmxExternalStore | null, allowColdRead = store?.hasSparseConversationSnapshot() === true) {
  return {
    getConversation: store?.getConversationSummary,
    readConversations: allowColdRead ? store?.requestActions.conversationSummaries.readConversationSummaries : undefined,
    undoHistory: store?.archiveUndoHistory,
  }
}

export async function executeSingleArchiveWithUndo({ conversation, ...ctx }: SingleArchiveWithUndoOptions): Promise<void> {
  const { targetArchived, getConversation, undoHistory, pushNotice, t } = ctx
  const live = getConversation?.(conversation.id)
  const before = live && live.stateChangeSeq >= conversation.stateChangeSeq ? live : conversation
  if (isConversationArchived(before) === targetArchived) return
  undoHistory?.track(before)
  const updated = await patchConversationArchived(before, targetArchived, { expectedStateSeq: before.stateChangeSeq, expectedScope: ctx.expectedScope })
  const tag = `archive-single:${conversation.id}`
  pushNotice({
    type: 'notification', level: 'success', tag, durationMs: ARCHIVE_UNDO_DURATION_MS,
    title: t(targetArchived ? 'shell.archive.archivedOne' : 'shell.archive.restoredOne', { id: conversation.id }),
    action: archiveUndo([updated], ctx, tag),
  })
}

// Only acknowledged changes belong to the undo snapshot. Read current tags and version at click time.
export function archiveUndo(succeeded: ConversationSummary[], ctx: ArchiveContext, tag?: string): ToastNoticeAction {
  const { getConversation, readConversations, undoHistory, targetArchived, t, pushNotice } = ctx
  const record = (item: ConversationSummary) => undoHistory?.recordMutation(item, getConversation?.(item.id))
  succeeded.forEach(record)
  let undone = false
  return {
    label: t('common.undo'),
    onAction: async () => {
      if (undone) return
      undone = true
      const missingIds = getConversation && readConversations ? succeeded.filter(item => !getConversation(item.id)).map(item => item.id) : []
      const cold = missingIds.length ? await readConversations?.(missingIds) : undefined
      const eligible: ConversationSummary[] = []
      let missing = false
      for (const item of succeeded) {
        const live = resolveUndoSnapshot(getConversation ? getConversation(item.id) ?? cold?.get(item.id) : item, item)
        if (!live) missing = true
        else if (isConversationArchived(live) === targetArchived && !undoHistory?.supersedes(item, live)) eligible.push(live)
      }
      if (!eligible.length) {
        const warning = { type: 'notification', level: 'warning', title: t('shell.archive.undoMissingTitle') } as const
        if (!tag) return pushNotice({ ...warning, body: t('shell.archive.undoBatchNothingLeft') })
        const { id } = succeeded[0]!
        if (missing) return pushNotice({ ...warning, tag, body: t('shell.archive.undoMissingBody', { id }) })
        return pushNotice({ ...warning, tag, title: t('shell.archive.undoAlreadyChangedTitle'),
          body: t('shell.archive.undoAlreadyChangedBody', { id }), target: { kind: 'conversation', conversationId: id } })
      }
      const { outcome, succeeded: reverted } = await patchConversationsArchivedDetailed(eligible, !targetArchived, { useExpectedStateSeq: true, expectedScope: ctx.expectedScope })
      reverted.forEach(record)
      if (tag) {
        const { id } = eligible[0]!
        return pushNotice(outcome.rejected ? {
          type: 'notification', level: 'error', tag, title: t('shell.archive.undoFailedTitle'),
          body: t('conv.row.errorBody', { id, error: outcome.firstError! }), target: { kind: 'conversation', conversationId: id },
        } : {
          type: 'notification', level: 'success', tag,
          title: t(targetArchived ? 'shell.archive.undoArchiveCompleted' : 'shell.archive.undoRestoreCompleted', { id }),
        })
      }
      const base = archiveBatchNotice(!targetArchived, outcome, t)
      const skipped = succeeded.length - eligible.length
      pushNotice(!skipped ? base : {
        ...base, level: base.level === 'success' ? 'warning' : base.level,
        body: [base.body, t('shell.archive.undoBatchSkipped', { skipped })].filter(Boolean).join('\n'),
      })
    },
  }
}

export interface BatchArchiveOutcome extends BatchResultCounts { attempted: number }

export interface BatchArchiveDetailedResult {
  outcome: BatchArchiveOutcome
  succeeded: ConversationSummary[]
}

export async function patchConversationsArchivedDetailed(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'tags' | 'stateChangeSeq'>>,
  archived: boolean,
  opts?: { useExpectedStateSeq?: boolean; expectedScope?: string },
): Promise<BatchArchiveDetailedResult> {
  const results = await Promise.allSettled(conversations.map(c =>
    patchConversationArchived(c, archived, { expectedStateSeq: opts?.useExpectedStateSeq ? c.stateChangeSeq : undefined, expectedScope: opts?.expectedScope })))
  const succeeded: ConversationSummary[] = []
  let firstError: string | undefined
  for (const result of results) {
    if (result.status === 'fulfilled') succeeded.push(result.value)
    else firstError ??= errorText(result.reason)
  }
  const fulfilled = succeeded.length
  return { outcome: { attempted: results.length, fulfilled, rejected: results.length - fulfilled, firstError }, succeeded }
}

export function archiveBatchNotice(
  archived: boolean,
  outcome: BatchArchiveOutcome,
  t: WebMessageTranslator,
  action?: ToastNoticeAction,
): Omit<ToastNotice, 'id' | 'createdAt'> {
  const verb = archived ? t('shell.archive.verbArchive') : t('shell.archive.verbRestore')
  const success = outcome.fulfilled === 1
    ? t(archived ? 'shell.archive.archivedOneInBatch' : 'shell.archive.restoredOneInBatch')
    : t(archived ? 'shell.archive.archivedMany' : 'shell.archive.restoredMany', { count: outcome.fulfilled })
  const notice = batchResultNotice(t, outcome, {
    success,
    partial: t('shell.archive.partialTitle', { verb }),
    failure: t('shell.archive.failedTitle', { verb }),
  })
  return action !== undefined && outcome.fulfilled > 0
    ? { ...notice, action, ...(notice.level === 'success' ? { durationMs: ARCHIVE_UNDO_DURATION_MS } : {}) }
    : notice
}
