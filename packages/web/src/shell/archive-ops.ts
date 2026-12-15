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
export const archiveSingleNoticeTag = (conversationId: number): string => `archive-single:${conversationId}`

export const resolveUndoSnapshot = (
  live: ConversationSummary | undefined,
  acked: ConversationSummary,
): ConversationSummary | undefined => (live === undefined ? undefined : live.stateChangeSeq >= acked.stateChangeSeq ? live : acked)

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
  getConversation?: (id: number) => ConversationSummary | undefined
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  t: WebMessageTranslator
}

export async function executeSingleArchiveWithUndo({
  conversation,
  targetArchived,
  getConversation,
  pushNotice,
  t,
}: SingleArchiveWithUndoOptions): Promise<ConversationSummary> {
  const updated = await patchConversationArchived(getConversation?.(conversation.id) ?? conversation, targetArchived)
  const tag = archiveSingleNoticeTag(conversation.id)
  const target = { kind: 'conversation' as const, conversationId: conversation.id }
  const undoVerb = targetArchived ? t('shell.archive.verbArchive') : t('shell.archive.verbRestore')
  let undone = false

  pushNotice({
    type: 'notification',
    level: 'info',
    tag,
    durationMs: ARCHIVE_UNDO_DURATION_MS,
    title: targetArchived ? t('conv.pane.archived') : t('conv.pane.restored'),
    body: targetArchived ? t('conv.row.archivedBody', { id: conversation.id }) : t('conv.row.restoredBody', { id: conversation.id }),
    action: {
      label: t('common.undo'),
      icon: 'rotate-ccw',
      onAction: async () => {
        if (undone) return
        undone = true
        const liveNow = resolveUndoSnapshot(getConversation !== undefined ? getConversation(conversation.id) : updated, updated)
        if (liveNow === undefined) {
          pushNotice({ type: 'notification', level: 'warning', tag, title: t('shell.archive.undoMissingTitle'), body: t('shell.archive.undoMissingBody', { id: conversation.id }) })
          return
        }
        if (isConversationArchived(liveNow) !== targetArchived) {
          pushNotice({ type: 'notification', level: 'warning', tag, title: t('shell.archive.undoAlreadyChangedTitle'), body: t('shell.archive.undoAlreadyChangedBody', { id: conversation.id }), target })
          return
        }
        try {
          await patchConversationArchived(liveNow, !targetArchived, { expectedStateSeq: liveNow.stateChangeSeq })
          pushNotice({
            type: 'notification',
            level: 'info',
            tag,
            title: t('shell.archive.undoCompletedTitle', { verb: undoVerb }),
            body: targetArchived
              ? t('shell.archive.undoCompletedSingleBody', { id: conversation.id })
              : t('shell.archive.undoReArchivedSingleBody', { id: conversation.id }),
            target,
          })
        } catch (err) {
          pushNotice({
            type: 'notification',
            level: 'error',
            tag,
            title: t('shell.archive.undoFailedTitle'),
            body: t('conv.row.errorBody', { id: conversation.id, error: errorText(err) }),
            target,
          })
        }
      },
    },
  })
  return updated
}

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

export async function patchConversationsArchivedDetailed(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'tags' | 'stateChangeSeq'>>,
  archived: boolean,
  opts?: { useExpectedStateSeq?: boolean },
): Promise<BatchArchiveDetailedResult> {
  const snapshots = [...conversations]
  const results = await Promise.allSettled(
    snapshots.map((c) => patchConversationArchived(c, archived, opts?.useExpectedStateSeq ? { expectedStateSeq: c.stateChangeSeq } : undefined)),
  )
  let fulfilled = 0
  let rejected = 0
  let firstError: string | undefined
  const succeeded: ConversationSummary[] = []
  for (const r of results) {
    if (r.status === 'fulfilled') {
      fulfilled += 1
      succeeded.push(r.value)
    } else {
      rejected += 1
      firstError ??= r.reason instanceof Error ? r.reason.message : String(r.reason)
    }
  }
  return { outcome: { attempted: snapshots.length, fulfilled, rejected, firstError }, succeeded }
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

export function archiveBatchNotice(
  archived: boolean,
  outcome: BatchArchiveOutcome,
  t: WebMessageTranslator,
  action?: ToastNoticeAction,
): ArchiveBatchNotice {
  const verb = archived ? t('shell.archive.verbArchive') : t('shell.archive.verbRestore')
  const actionExtra = action !== undefined ? { tag: ARCHIVE_BATCH_NOTICE_TAG, durationMs: ARCHIVE_UNDO_DURATION_MS, action } : {}
  if (outcome.rejected === 0) {
    return {
      type: 'notification',
      level: 'info',
      title: t('shell.archive.completedTitle', { verb }),
      body: t('shell.archive.completedBody', { verb, count: outcome.fulfilled }),
      ...actionExtra,
    }
  }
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
