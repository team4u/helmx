import { useCallback, useMemo, useRef, useState } from 'react'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ToastNotice } from '../lib/types.js'
import { bulkDeleteConversations, bulkDeleteNotice } from './bulk-delete-ops.js'

export interface UseBatchConversationDeleteOptions {
  selectableIds: ReadonlyArray<number>
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  t: WebMessageTranslator
  busy?: boolean
  expectedArchived?: boolean
  expectedScope?: string
  deleteDisabled?: boolean
  canSend?: () => boolean
  checkScope?: (ids: readonly number[]) => string | undefined
  checkSelection?: () => Promise<boolean>
  selectionVersion?: object
  subtreeRevisions?: ReadonlyMap<number, string>
}

export type UseBatchConversationDeleteResult = ReturnType<typeof useBatchConversationDelete>

export function useBatchConversationDelete({
  selectableIds,
  pushNotice,
  t,
  busy = false,
  expectedArchived,
  expectedScope,
  deleteDisabled = false,
  canSend,
  checkScope,
  checkSelection,
  selectionVersion,
  subtreeRevisions,
}: UseBatchConversationDeleteOptions) {
  const [batchMode, setBatchModeState] = useState(false)
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<number>>(() => new Set())
  const [deleting, setDeleting] = useState(false)
  const deletingRef = useRef(false)
  const [confirmation, setConfirmation] = useState<{
    ids: ReadonlySet<number>; expectedArchived?: boolean; expectedScope?: string; selectionVersion?: object; subtreeRevisions?: ReadonlyMap<number, string>
  } | null>(null)
  const activeConfirmation = useRef<typeof confirmation>(null)

  const selectable = useMemo(() => new Set(selectableIds), [selectableIds])
  // Reconcile before children can observe a stale selection or confirm a removed target.
  if (selectedIds.size && [...selectedIds].some(id => !selectable.has(id))) {
    setSelectedIds(new Set([...selectedIds].filter(id => selectable.has(id))))
  }

  const isAllSelected = selectableIds.length > 0 && selectableIds.length === selectedIds.size
  const cannotDelete = deleteDisabled || !!subtreeRevisions && [...selectedIds].some(id => !subtreeRevisions.has(id))
  const confirmOpen =
    !cannotDelete && !busy && confirmation !== null && confirmation.expectedArchived === expectedArchived && confirmation.expectedScope === expectedScope && confirmation.selectionVersion === selectionVersion &&
    confirmation.ids.size === selectedIds.size && [...confirmation.ids].every(id => selectedIds.has(id) &&
      confirmation.subtreeRevisions?.get(id) === subtreeRevisions?.get(id))

  useIsomorphicLayoutEffect(() => {
    if (!confirmOpen && confirmation !== null) setConfirmation(null)
    activeConfirmation.current = confirmOpen ? confirmation : null
    return () => { activeConfirmation.current = null }
  }, [confirmOpen, confirmation])

  const setConfirmOpen = useCallback((open: boolean) => {
    if (!open) {
      activeConfirmation.current = null
      setConfirmation(null)
    }
  }, [])

  const exitBatchMode = useCallback(() => {
    setBatchModeState(false)
    setSelectedIds(new Set())
    setConfirmOpen(false)
  }, [setConfirmOpen])

  const setBatchMode = useCallback((open: boolean) => (open ? setBatchModeState(true) : exitBatchMode()), [exitBatchMode])
  const toggleBatchMode = useCallback(() => (batchMode ? exitBatchMode() : setBatchModeState(true)), [batchMode, exitBatchMode])

  const setRangeSelected = useCallback((ids: readonly number[], selected?: boolean) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      for (const id of ids) {
        if (selected ?? !next.has(id)) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }, [])
  const toggleSelect = useCallback((id: number) => setRangeSelected([id]), [setRangeSelected])

  const toggleSelectAll = useCallback(
    () => setSelectedIds(isAllSelected ? new Set() : selectable),
    [isAllSelected, selectable],
  )

  const requestDeleteConfirm = useCallback(() => {
    if (selectedIds.size > 0 && !deleting && !busy && !cannotDelete && (!canSend || canSend())) {
      setConfirmation({ ids: selectedIds, expectedArchived, expectedScope, selectionVersion, subtreeRevisions })
    }
  }, [selectedIds, deleting, busy, cannotDelete, canSend, expectedArchived, expectedScope, selectionVersion, subtreeRevisions])

  const executeBatchDelete = useCallback(async (): Promise<void> => {
    if (!confirmation || activeConfirmation.current !== confirmation || deletingRef.current) return
    setConfirmOpen(false)
    if (canSend && !canSend()) return
    deletingRef.current = true
    setDeleting(true)
    try {
      if (checkSelection && !await checkSelection()) return
      const outcome = await bulkDeleteConversations([...confirmation.ids], confirmation.expectedArchived, canSend, checkScope, confirmation.subtreeRevisions, confirmation.expectedScope)
      pushNotice(bulkDeleteNotice(outcome, t))
      exitBatchMode()
    } finally {
      deletingRef.current = false
      setDeleting(false)
    }
  }, [confirmation, canSend, setConfirmOpen, pushNotice, t, exitBatchMode, checkScope, checkSelection])

  return {
    batchMode,
    setBatchMode,
    toggleBatchMode,
    exitBatchMode,
    selectedIds, selectable,
    isAllSelected,
    toggleSelect,
    setRangeSelected,
    toggleSelectAll,
    deleting,
    deleteDisabled: cannotDelete,
    confirmOpen,
    setConfirmOpen,
    requestDeleteConfirm,
    executeBatchDelete,
  }
}
