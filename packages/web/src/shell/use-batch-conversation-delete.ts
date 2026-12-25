import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  deleteDisabled?: boolean
  canSend?: () => boolean
  checkScope?: (ids: readonly number[]) => string | undefined
}

export interface UseBatchConversationDeleteResult {
  batchMode: boolean
  setBatchMode: (open: boolean) => void
  toggleBatchMode: () => void
  exitBatchMode: () => void
  selectedIds: ReadonlySet<number>
  isAllSelected: boolean
  toggleSelect: (id: number) => void
  setRangeSelected: (ids: readonly number[], selected: boolean) => void
  toggleSelectAll: () => void
  deleting: boolean
  deleteDisabled: boolean
  confirmOpen: boolean
  setConfirmOpen: (open: boolean) => void
  requestDeleteConfirm: () => void
  executeBatchDelete: () => Promise<void>
}

export function useBatchConversationDelete({
  selectableIds,
  pushNotice,
  t,
  busy = false,
  expectedArchived,
  deleteDisabled = false,
  canSend,
  checkScope,
}: UseBatchConversationDeleteOptions): UseBatchConversationDeleteResult {
  const [batchMode, setBatchModeState] = useState(false)
  const [rawSelectedIds, setRawSelectedIds] = useState<Set<number>>(new Set())
  const [deleting, setDeleting] = useState(false)
  const deletingRef = useRef(false)
  const [confirmation, setConfirmation] = useState<{ ids: ReadonlySet<number>; expectedArchived?: boolean } | null>(null)
  const activeConfirmation = useRef<typeof confirmation>(null)

  const selectedIds = useMemo<ReadonlySet<number>>(() => {
    if (rawSelectedIds.size === 0) return rawSelectedIds
    const allowed = new Set(selectableIds)
    const effective = new Set<number>()
    for (const id of rawSelectedIds) if (allowed.has(id)) effective.add(id)
    return effective
  }, [rawSelectedIds, selectableIds])

  useEffect(() => {
    setRawSelectedIds((prev) =>
      prev.size === selectedIds.size && [...selectedIds].every((id) => prev.has(id)) ? prev : new Set(selectedIds),
    )
  }, [selectedIds])

  const isAllSelected = selectableIds.length > 0 && selectableIds.length === selectedIds.size
  const confirmOpen =
    !deleteDisabled && !busy && confirmation !== null && confirmation.expectedArchived === expectedArchived &&
    confirmation.ids.size === selectedIds.size && [...confirmation.ids].every((id) => selectedIds.has(id))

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
    setRawSelectedIds(new Set())
    setConfirmOpen(false)
  }, [setConfirmOpen])

  const setBatchMode = useCallback((open: boolean) => (open ? setBatchModeState(true) : exitBatchMode()), [exitBatchMode])
  const toggleBatchMode = useCallback(() => (batchMode ? exitBatchMode() : setBatchModeState(true)), [batchMode, exitBatchMode])

  const toggleSelect = useCallback((id: number) => {
    setRawSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const setRangeSelected = useCallback((ids: readonly number[], selected: boolean) => {
    setRawSelectedIds(prev => {
      const next = new Set(prev)
      for (const id of ids) {
        if (selected) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }, [])

  const toggleSelectAll = useCallback(
    () => setRawSelectedIds(isAllSelected ? new Set() : new Set(selectableIds)),
    [isAllSelected, selectableIds],
  )

  const requestDeleteConfirm = useCallback(() => {
    if (selectedIds.size > 0 && !deleting && !busy && !deleteDisabled && (!canSend || canSend())) {
      setConfirmation({ ids: selectedIds, expectedArchived })
    }
  }, [selectedIds, deleting, busy, deleteDisabled, canSend, expectedArchived])

  const executeBatchDelete = useCallback(async (): Promise<void> => {
    if (!confirmation || activeConfirmation.current !== confirmation || deletingRef.current) return
    setConfirmOpen(false)
    if (canSend && !canSend()) return
    deletingRef.current = true
    setDeleting(true)
    try {
      const outcome = await bulkDeleteConversations([...confirmation.ids], confirmation.expectedArchived, canSend, checkScope)
      pushNotice(bulkDeleteNotice(outcome, t))
      exitBatchMode()
    } finally {
      deletingRef.current = false
      setDeleting(false)
    }
  }, [confirmation, canSend, setConfirmOpen, pushNotice, t, exitBatchMode, checkScope])

  return {
    batchMode,
    setBatchMode,
    toggleBatchMode,
    exitBatchMode,
    selectedIds,
    isAllSelected,
    toggleSelect,
    setRangeSelected,
    toggleSelectAll,
    deleting,
    deleteDisabled,
    confirmOpen,
    setConfirmOpen,
    requestDeleteConfirm,
    executeBatchDelete,
  }
}
