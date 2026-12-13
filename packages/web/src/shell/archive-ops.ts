/**
 * Human-initiated conversation archive operations (pure logic + the existing
 * conversation PATCH channel, zero React):
 *
 * - Archiving is a Web host policy: the host-namespace tag is persisted through
 *   the existing `PATCH /api/conversations/:id`, adding no protocol field, no
 *   plugin-ID special-casing, and never handing the tag to plugin
 *   sidebar.section dynamic rules (plugin disable/cleanup stays unaffected);
 * - Single and batch flows share the same tag computation (idempotent:
 *   re-archiving does not re-append, restoring keeps the other tags); batches
 *   PATCH per conversation and aggregate with allSettled — partial failures
 *   never mask successes and are never silently swallowed;
 * - Archive/restore does not delete the conversation — archived conversations
 *   stay openable, so restore never navigates. Archiving the conversation
 *   currently shown in the primary or split pane jumps to the owning agent's
 *   standby (new-conversation) page; that navigation lives in the SSE
 *   conversation.upsert handler (single source of truth, mirroring the delete
 *   fallback pipeline) so every archive surface (pane menu, sidebar rows) and
 *   even another client's archive follows the same rule; the sidebar list
 *   updates purely via conversation.upsert.
 */
import type { ConversationPatch, ConversationSummary } from '@helmx/protocol/browser'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import type { ToastNotice, ToastNoticeAction } from '../lib/types.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import {
  archiveConversationTags,
  isConversationArchived,
  restoreConversationTags,
} from '../conversation/archive-model.js'

export const ARCHIVE_UNDO_DURATION_MS = 7000
export const ARCHIVE_BATCH_NOTICE_TAG = 'archive-batch'

export function archiveSingleNoticeTag(conversationId: number): string {
  return `archive-single:${conversationId}`
}

/** Archive/restore PATCH for one conversation (idempotent; failures propagate for the caller to notice). */
export async function patchConversationArchived(
  conv: Pick<ConversationSummary, 'id' | 'tags'>,
  archived: boolean,
  opts?: { expectedStateSeq?: number },
): Promise<ConversationSummary> {
  const tags = archived ? archiveConversationTags(conv.tags) : restoreConversationTags(conv.tags)
  const patch: ConversationPatch & { expectedStateSeq?: number } =
    opts?.expectedStateSeq !== undefined ? { tags, expectedStateSeq: opts.expectedStateSeq } : { tags }
  return conversationsApi.patch(conv.id, patch)
}

export interface SingleArchiveWithUndoOptions {
  conversation: Pick<ConversationSummary, 'id' | 'tags' | 'stateChangeSeq'>
  targetArchived: boolean
  /** Live lookup used at execution & undo time so concurrent tag edits are preserved. */
  getConversation?: (id: number) => ConversationSummary | undefined
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  t: WebMessageTranslator
}

/**
 * Single-conversation archive/restore with an Undo toast:
 * - Reads the latest conversation snapshot at forward & undo time so concurrent
 *   non-archive tag edits are preserved;
 * - Passes CAS `expectedStateSeq` on undo so concurrent mutations never get
 *   silently clobbered;
 * - Guards against duplicate undo clicks and missing/already-changed targets.
 */
export async function executeSingleArchiveWithUndo({
  conversation,
  targetArchived,
  getConversation,
  pushNotice,
  t,
}: SingleArchiveWithUndoOptions): Promise<ConversationSummary> {
  const liveBefore = getConversation?.(conversation.id) ?? conversation
  const updated = await patchConversationArchived(liveBefore, targetArchived)
  const undoVerb = targetArchived ? t('shell.archive.verbArchive') : t('shell.archive.verbRestore')
  let undone = false

  pushNotice({
    type: 'notification',
    level: 'info',
    tag: archiveSingleNoticeTag(conversation.id),
    durationMs: ARCHIVE_UNDO_DURATION_MS,
    title: targetArchived ? t('conv.pane.archived') : t('conv.pane.restored'),
    body: targetArchived
      ? t('conv.row.archivedBody', { id: conversation.id })
      : t('conv.row.restoredBody', { id: conversation.id }),
    action: {
      label: t('common.undo'),
      icon: 'rotate-ccw',
      onAction: async () => {
        if (undone) return
        undone = true
        const liveNow = getConversation !== undefined ? getConversation(conversation.id) : updated
        if (liveNow === undefined) {
          pushNotice({
            type: 'notification',
            level: 'warning',
            tag: archiveSingleNoticeTag(conversation.id),
            title: t('shell.archive.undoMissingTitle'),
            body: t('shell.archive.undoMissingBody', { id: conversation.id }),
          })
          return
        }
        if (isConversationArchived(liveNow) !== targetArchived) {
          pushNotice({
            type: 'notification',
            level: 'warning',
            tag: archiveSingleNoticeTag(conversation.id),
            title: t('shell.archive.undoAlreadyChangedTitle'),
            body: t('shell.archive.undoAlreadyChangedBody', { id: conversation.id }),
            target: { kind: 'conversation', conversationId: conversation.id },
          })
          return
        }
        try {
          await patchConversationArchived(liveNow, !targetArchived, {
            expectedStateSeq: liveNow.stateChangeSeq,
          })
          pushNotice({
            type: 'notification',
            level: 'info',
            tag: archiveSingleNoticeTag(conversation.id),
            title: t('shell.archive.undoCompletedTitle', { verb: undoVerb }),
            body: targetArchived
              ? t('shell.archive.undoCompletedSingleBody', { id: conversation.id })
              : t('shell.archive.undoReArchivedSingleBody', { id: conversation.id }),
            target: { kind: 'conversation', conversationId: conversation.id },
          })
        } catch (err) {
          pushNotice({
            type: 'notification',
            level: 'error',
            tag: archiveSingleNoticeTag(conversation.id),
            title: t('shell.archive.undoFailedTitle'),
            body: t('conv.row.errorBody', { id: conversation.id, error: errorText(err) }),
            target: { kind: 'conversation', conversationId: conversation.id },
          })
        }
      },
    },
  })

  return updated
}

/** Batch archive/restore outcome: per-item counts + the first error summary (for notice copy). */
export interface BatchArchiveOutcome {
  attempted: number
  fulfilled: number
  rejected: number
  firstError?: string
}

export interface BatchArchiveDetailedResult {
  outcome: BatchArchiveOutcome
  succeeded: ConversationSummary[]
}

/**
 * Detailed batch archive/restore returning both aggregate outcome and the
 * updated ConversationSummary list for Undo tracking.
 */
export async function patchConversationsArchivedDetailed(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'tags' | 'stateChangeSeq'>>,
  archived: boolean,
  opts?: { useExpectedStateSeq?: boolean },
): Promise<BatchArchiveDetailedResult> {
  const snapshots = [...conversations]
  const results = await Promise.allSettled(
    snapshots.map((conv) =>
      patchConversationArchived(
        conv,
        archived,
        opts?.useExpectedStateSeq ? { expectedStateSeq: conv.stateChangeSeq } : undefined,
      ),
    ),
  )
  let fulfilled = 0
  let rejected = 0
  let firstError: string | undefined
  const succeeded: ConversationSummary[] = []
  for (const result of results) {
    if (result.status === 'fulfilled') {
      fulfilled += 1
      succeeded.push(result.value)
      continue
    }
    rejected += 1
    if (firstError === undefined) {
      firstError = result.reason instanceof Error ? result.reason.message : String(result.reason)
    }
  }
  return {
    outcome: { attempted: snapshots.length, fulfilled, rejected, firstError },
    succeeded,
  }
}

/**
 * Batch archive/restore: PATCH per conversation from the snapshot taken at call
 * time (allSettled aggregation, never silently swallowing errors). The caller
 * supplies the conversation snapshot as of execution (queried live from the
 * store); ids that no longer exist are simply skipped (the delete flow's own
 * notice already covers their fate).
 */
export async function patchConversationsArchived(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'tags'>>,
  archived: boolean,
): Promise<BatchArchiveOutcome> {
  const { outcome } = await patchConversationsArchivedDetailed(
    conversations.map((conv) => ({ ...conv, stateChangeSeq: 0 })),
    archived,
  )
  return outcome
}

export type ArchiveBatchNotice = {
  type: 'notification'
  level: 'info' | 'warning' | 'error'
  title: string
  body: string
  tag?: string
  durationMs?: number
  action?: ToastNoticeAction
}

/** Batch archive/restore outcome → notice (success / partial / total failure, with the first error summary). */
export function archiveBatchNotice(
  archived: boolean,
  outcome: BatchArchiveOutcome,
  t: WebMessageTranslator,
  action?: ToastNoticeAction,
): ArchiveBatchNotice {
  const verb = archived ? t('shell.archive.verbArchive') : t('shell.archive.verbRestore')
  const actionExtra =
    action !== undefined
      ? { tag: ARCHIVE_BATCH_NOTICE_TAG, durationMs: ARCHIVE_UNDO_DURATION_MS, action }
      : {}
  if (outcome.rejected === 0) {
    return {
      type: 'notification',
      level: 'info',
      title: t('shell.archive.completedTitle', { verb }),
      body: t('shell.archive.completedBody', { verb, count: outcome.fulfilled }),
      ...actionExtra,
    }
  }
  // The first error stays verbatim (server/execution text); only the joining
  // punctuation is locale copy.
  const suffix = outcome.firstError !== undefined ? t('shell.archive.errorSuffix', { error: outcome.firstError }) : ''
  if (outcome.fulfilled === 0) {
    return {
      type: 'notification',
      level: 'error',
      title: t('shell.archive.failedTitle', { verb }),
      body: t('shell.archive.failedBody', { verb, count: outcome.rejected }) + suffix,
    }
  }
  return {
    type: 'notification',
    level: 'warning',
    title: t('shell.archive.partialTitle', { verb }),
    body: t('shell.archive.partialBody', { fulfilled: outcome.fulfilled, rejected: outcome.rejected }) + suffix,
    ...actionExtra,
  }
}
