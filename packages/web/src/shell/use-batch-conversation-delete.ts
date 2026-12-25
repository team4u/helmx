import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ToastNotice } from '../lib/types.js'
import { bulkDeleteConversations, bulkDeleteNotice } from './bulk-delete-ops.js'

export interface UseBatchConversationDeleteOptions {
  selectableIds: ReadonlyArray<number>
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  t: WebMessageTranslator
  busy?: boolean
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
}: UseBatchConversationDeleteOptions): UseBatchConversationDeleteResult {
  const [batchMode, setBatchModeState] = useState(false)
  const [rawSelectedIds, setRawSelectedIds] = useState<Set<number>>(new Set())
  const [deleting, setDeleting] = useState(false)
  const deletingRef = useRef(false)
  const [confirmSnapshotIds, setConfirmSnapshotIds] = useState<ReadonlySet<number> | null>(null)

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
    confirmSnapshotIds !== null &&
    confirmSnapshotIds.size === selectedIds.size &&
    [...confirmSnapshotIds].every((id) => selectedIds.has(id))

  useEffect(() => {
    if (!confirmOpen && confirmSnapshotIds !== null) setConfirmSnapshotIds(null)
  }, [confirmOpen, confirmSnapshotIds])

  const exitBatchMode = useCallback(() => {
    setBatchModeState(false)
    setRawSelectedIds(new Set())
    setConfirmSnapshotIds(null)
  }, [])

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
    if (selectedIds.size > 0 && !deleting && !busy) setConfirmSnapshotIds(new Set(selectedIds))
  }, [selectedIds, deleting, busy])

  const setConfirmOpen = useCallback((open: boolean) => {
    if (!open) setConfirmSnapshotIds(null)
  }, [])

  const executeBatchDelete = useCallback(async (): Promise<void> => {
    if (!confirmOpen || confirmSnapshotIds === null || deletingRef.current || deleting || busy) return
    const ids = Array.from(confirmSnapshotIds)
    deletingRef.current = true
    setConfirmSnapshotIds(null)
    setDeleting(true)
    try {
      pushNotice(bulkDeleteNotice(await bulkDeleteConversations(ids), t))
      exitBatchMode()
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('shell.batch.bulkDeleteError'),
        body: err instanceof Error ? err.message : String(err),
      })
    } finally {
      deletingRef.current = false
      setDeleting(false)
    }
  }, [confirmOpen, confirmSnapshotIds, deleting, busy, pushNotice, t, exitBatchMode])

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
    confirmOpen,
    setConfirmOpen,
    requestDeleteConfirm,
    executeBatchDelete,
  }
}
