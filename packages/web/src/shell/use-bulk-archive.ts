import { useCallback, useContext, useMemo, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { HelmxExternalStoreContext, useHelmxSelector } from '../lib/store-context.js'
import type { ToastNotice } from '../lib/types.js'
import {
  archiveBatchNotice,
  patchConversationsArchivedDetailed,
  archiveUndo,
} from './archive-ops.js'
import { isConversationArchivable, isConversationBulkSelectable } from './sidebar-model.js'
import { useBatchConversationDelete } from './use-batch-conversation-delete.js'

export interface UseBulkArchiveOptions {
  renderedRoots: ReadonlyArray<ConversationSummary>
  targetArchived: boolean
  settling?: boolean
  checkScope?: (ids: readonly number[]) => string | undefined
  checkSelection?: () => Promise<boolean>
  selectionVersion?: object
  subtreeRevisions?: ReadonlyMap<number, string>
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  t: WebMessageTranslator
}

export type UseBulkArchiveResult = ReturnType<typeof useBulkArchive>

export function useBulkArchive({
  renderedRoots,
  targetArchived,
  settling = false,
  checkScope,
  checkSelection,
  selectionVersion,
  subtreeRevisions,
  pushNotice,
  t,
}: UseBulkArchiveOptions) {
  const externalStore = useContext(HelmxExternalStoreContext)
  const [archiving, setArchiving] = useState(false)

  const selectableIds = useMemo(
    () => renderedRoots.filter(isConversationBulkSelectable).map((c) => c.id),
    [renderedRoots],
  )
  const archivedView = !targetArchived
  const needsConnection = subtreeRevisions !== undefined || archivedView || !!checkScope
  const deleteDisabled = useHelmxSelector(state => needsConnection && !state.auth.sseConnected, () => needsConnection)
  const canSend = useCallback(() => externalStore?.getAuthSlice().sseConnected === true, [externalStore])
  const batch = useBatchConversationDelete({
    selectableIds, pushNotice, t, busy: settling || archiving, expectedArchived: archivedView,
    deleteDisabled, checkScope, checkSelection, selectionVersion, canSend: needsConnection ? canSend : undefined, subtreeRevisions,
  })
  const selected = useMemo(() => batch.selectedIds.size ? renderedRoots.filter(root => batch.selectedIds.has(root.id)) : [],
    [renderedRoots, batch.selectedIds])
  const archivable = useMemo(() => selected.filter(isConversationArchivable), [selected])
  const effectiveArchivableSelectedIds = useMemo(() => archivable.map(c => c.id), [archivable])
  const executeBatchArchive = useCallback(async (): Promise<void> => {
    if (effectiveArchivableSelectedIds.length === 0 || settling || archiving || batch.deleting) return
    const error = checkScope?.(effectiveArchivableSelectedIds)
    if (error) { pushNotice({ type: 'notification', level: 'error', title: error }); return }
    setArchiving(true)
    try {
      const undoHistory = externalStore?.archiveUndoHistory
      for (const conv of archivable) undoHistory?.track(conv)
      const { outcome, succeeded } = await patchConversationsArchivedDetailed(archivable, targetArchived, { useExpectedStateSeq: true })
      const undoAction = succeeded.length ? archiveUndo(succeeded, {
        targetArchived, undoHistory, getConversation: externalStore?.getConversationSummary, pushNotice, t,
      }) : undefined
      pushNotice(archiveBatchNotice(targetArchived, outcome, t, undoAction))
      batch.exitBatchMode()
    } finally {
      setArchiving(false)
    }
  }, [effectiveArchivableSelectedIds, settling, archiving, batch, archivable, targetArchived, externalStore, pushNotice, t, checkScope])

  return { ...batch, selected, archivable, selectableIds, archiving, effectiveArchivableSelectedIds, executeBatchArchive }
}
