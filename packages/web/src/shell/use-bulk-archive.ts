import { useCallback, useContext, useMemo, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { HelmxExternalStoreContext, useHelmxSelector } from '../lib/store-context.js'
import type { ToastNotice } from '../lib/types.js'
import {
  archiveBatchNotice,
  patchConversationsArchivedDetailed,
  resolveUndoSnapshot,
} from './archive-ops.js'
import { isConversationArchivable, isConversationBulkSelectable } from './sidebar-model.js'
import { useBatchConversationDelete, type UseBatchConversationDeleteResult } from './use-batch-conversation-delete.js'

export interface UseBulkArchiveOptions {
  renderedRoots: ReadonlyArray<ConversationSummary>
  archiveSourceRoots?: ReadonlyArray<ConversationSummary>
  targetArchived: boolean
  checkScope?: (ids: readonly number[]) => string | undefined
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
  checkScope,
  pushNotice,
  t,
}: UseBulkArchiveOptions): UseBulkArchiveResult {
  const externalStore = useContext(HelmxExternalStoreContext)
  const [archiving, setArchiving] = useState(false)

  const selectableIds = useMemo(
    () => renderedRoots.filter(isConversationBulkSelectable).map((c) => c.id),
    [renderedRoots],
  )
  const archivedView = !targetArchived
  const needsConnection = archivedView || !!checkScope
  const deleteDisabled = useHelmxSelector(state => needsConnection && !state.auth.sseConnected, () => needsConnection)
  const canSend = useCallback(() => externalStore?.getAuthSlice().sseConnected === true, [externalStore])
  const batch = useBatchConversationDelete({
    selectableIds, pushNotice, t, busy: archiving, expectedArchived: archivedView,
    deleteDisabled, checkScope, canSend: needsConnection ? canSend : undefined,
  })
  const effectiveArchivableSelectedIds = useMemo(
    () => renderedRoots.filter((c) => batch.selectedIds.has(c.id) && isConversationArchivable(c)).map((c) => c.id),
    [renderedRoots, batch.selectedIds],
  )

  const executeBatchArchive = useCallback(async (): Promise<void> => {
    if (effectiveArchivableSelectedIds.length === 0 || archiving || batch.deleting) return
    const error = checkScope?.(effectiveArchivableSelectedIds)
    if (error) { pushNotice({ type: 'notification', level: 'error', title: error }); return }
    setArchiving(true)
    try {
      const idSet = new Set(effectiveArchivableSelectedIds)
      const convs = (archiveSourceRoots ?? renderedRoots).filter((c) => idSet.has(c.id) && isConversationArchivable(c))
      if (convs.length === 0) return
      const undoHistory = externalStore?.archiveUndoHistory
      for (const conv of convs) undoHistory?.track(conv)
      const { outcome, succeeded } = await patchConversationsArchivedDetailed(convs, targetArchived)
      for (const item of succeeded) undoHistory?.recordMutation(item, externalStore?.getConversationSummary(item.id))
      let undone = false
      const undoAction =
        outcome.fulfilled > 0 && succeeded.length > 0
          ? {
              label: t('common.undo'),
              onAction: async () => {
                if (undone) return
                undone = true
                const eligible: ConversationSummary[] = []
                let skipped = 0
                for (const item of succeeded) {
                  const live = resolveUndoSnapshot(
                    externalStore !== null ? externalStore.getConversationSummary(item.id) : item,
                    item,
                  )
                  if (live === undefined || isConversationArchived(live) !== targetArchived || undoHistory?.supersedes(item)) skipped += 1
                  else eligible.push(live)
                }
                if (eligible.length === 0) {
                  pushNotice({
                    type: 'notification',
                    level: 'warning',
                    title: t('shell.archive.undoMissingTitle'),
                    body: t('shell.archive.undoBatchNothingLeft'),
                  })
                  return
                }
                const undoRes = await patchConversationsArchivedDetailed(eligible, !targetArchived, { useExpectedStateSeq: true })
                for (const item of undoRes.succeeded) undoHistory?.recordMutation(item, externalStore?.getConversationSummary(item.id))
                const base = archiveBatchNotice(!targetArchived, undoRes.outcome, t)
                pushNotice({
                  ...base,
                  ...(skipped > 0 ? {
                    level: base.level === 'success' ? 'warning' : base.level,
                    body: [base.body, t('shell.archive.undoBatchSkipped', { skipped })].filter(Boolean).join('\n'),
                  } : {}),
                })
              },
            }
          : undefined
      pushNotice(archiveBatchNotice(targetArchived, outcome, t, undoAction))
      batch.exitBatchMode()
    } finally {
      setArchiving(false)
    }
  }, [effectiveArchivableSelectedIds, archiving, batch, archiveSourceRoots, renderedRoots, targetArchived, externalStore, pushNotice, t, checkScope])

  return { ...batch, selectableIds, archiving, effectiveArchivableSelectedIds, executeBatchArchive }
}
