/**
 * Shared bulk conversation delete + archive/restore hook used by
 * ConversationOverview and SidebarConversationList.
 */
import { useCallback, useContext, useMemo, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { HelmxExternalStoreContext } from '../lib/store-context.js'
import type { ToastNotice } from '../lib/types.js'
import {
  ARCHIVE_BATCH_NOTICE_TAG,
  archiveBatchNotice,
  patchConversationsArchivedDetailed,
  resolveUndoSnapshot,
} from './archive-ops.js'
import { isConversationArchivable, isConversationBulkSelectable } from './sidebar-model.js'
import { useBatchConversationDelete, type UseBatchConversationDeleteResult } from './use-batch-conversation-delete.js'

export interface UseBulkArchiveOptions {
  /** Currently rendered cards whose selectable items belong in the bulk action set. */
  renderedRoots: ReadonlyArray<ConversationSummary>
  /** Pool of roots to pull archive targets from (falls back to `renderedRoots` when omitted). */
  archiveSourceRoots?: ReadonlyArray<ConversationSummary>
  targetArchived: boolean
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  t: WebMessageTranslator
}

export interface UseBulkArchiveResult extends UseBatchConversationDeleteResult {
  selectableIds: number[]
  archiving: boolean
  effectiveArchivableSelectedIds: number[]
  executeBatchArchive: () => Promise<void>
}

export function useBulkArchive({
  renderedRoots,
  archiveSourceRoots,
  targetArchived,
  pushNotice,
  t,
}: UseBulkArchiveOptions): UseBulkArchiveResult {
  const externalStore = useContext(HelmxExternalStoreContext)
  const [archiving, setArchiving] = useState(false)

  const selectableIds = useMemo(
    () => renderedRoots.filter((conv) => isConversationBulkSelectable(conv)).map((conv) => conv.id),
    [renderedRoots],
  )

  const batch = useBatchConversationDelete({
    selectableIds,
    pushNotice,
    t,
    busy: archiving,
  })

  const effectiveArchivableSelectedIds = useMemo(
    () =>
      renderedRoots
        .filter((conv) => batch.selectedIds.has(conv.id) && isConversationArchivable(conv))
        .map((conv) => conv.id),
    [renderedRoots, batch.selectedIds],
  )

  const executeBatchArchive = useCallback(async (): Promise<void> => {
    if (effectiveArchivableSelectedIds.length === 0 || archiving || batch.deleting) return
    setArchiving(true)
    try {
      const archivableSet = new Set(effectiveArchivableSelectedIds)
      const pool = archiveSourceRoots ?? renderedRoots
      const convs = pool.filter((conv) => archivableSet.has(conv.id) && isConversationArchivable(conv))
      if (convs.length === 0) return
      const { outcome, succeeded } = await patchConversationsArchivedDetailed(convs, targetArchived)
      let undone = false
      const undoAction =
        outcome.fulfilled > 0 && succeeded.length > 0
          ? {
              label: t('common.undo'),
              icon: 'rotate-ccw',
              onAction: async () => {
                if (undone) return
                undone = true
                const eligible: ConversationSummary[] = []
                let skipped = 0
                for (const item of succeeded) {
                  const liveRaw = externalStore !== null ? externalStore.getConversationSummary(item.id) : item
                  const live = resolveUndoSnapshot(liveRaw, item)
                  if (live === undefined || isConversationArchived(live) !== targetArchived) {
                    skipped += 1
                    continue
                  }
                  eligible.push(live)
                }
                if (eligible.length === 0) {
                  pushNotice({
                    type: 'notification',
                    level: 'warning',
                    tag: ARCHIVE_BATCH_NOTICE_TAG,
                    title: t('shell.archive.undoMissingTitle'),
                    body: t('shell.archive.undoBatchNothingLeft'),
                  })
                  return
                }
                const undoResult = await patchConversationsArchivedDetailed(eligible, !targetArchived, {
                  useExpectedStateSeq: true,
                })
                const baseNotice = archiveBatchNotice(!targetArchived, undoResult.outcome, t)
                const skippedSuffix = skipped > 0 ? t('shell.archive.undoBatchSkippedSuffix', { skipped }) : ''
                pushNotice({
                  ...baseNotice,
                  tag: ARCHIVE_BATCH_NOTICE_TAG,
                  body: baseNotice.body + skippedSuffix,
                })
              },
            }
          : undefined
      pushNotice(archiveBatchNotice(targetArchived, outcome, t, undoAction))
      batch.exitBatchMode()
    } finally {
      setArchiving(false)
    }
  }, [
    effectiveArchivableSelectedIds,
    archiving,
    batch,
    archiveSourceRoots,
    renderedRoots,
    targetArchived,
    externalStore,
    pushNotice,
    t,
  ])

  return {
    ...batch,
    selectableIds,
    archiving,
    effectiveArchivableSelectedIds,
    executeBatchArchive,
  }
}
