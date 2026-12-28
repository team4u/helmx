import { useEffect, useMemo, useRef, useState } from 'react'
import { CoreRpcError } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { batchResultNotice } from '../lib/batch-result-notice.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxExternalStore, useHelmxSelector, useStoreActions } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { isConversationArchivable, isConversationBulkDeletable, resolveShiftRangeIds } from '../shell/sidebar-model.js'
import { archiveBatchNotice, archiveUndo, archiveUndoContext, patchConversationsArchivedDetailed } from '../shell/archive-ops.js'
import { useBatchConversationDelete } from '../shell/use-batch-conversation-delete.js'
import { useConversationScopeCheck } from './use-conversation-grouping.js'
import { markConversationsRead, markReadBatchNotice, setConversationsPinned, unreadResultTarget } from './overview-actions-model.js'
import type { usePagedOverview } from './use-paged-overview.js'
import { OVERVIEW_ROWS_CHANGED } from './use-overview-pages.js'
import type { OverviewSelectionRoot } from './overview-window.js'

type Patch = 'read' | 'pin'
type PagedSelection = ReturnType<typeof usePagedOverview>['selection']
type GroupAdditions = ReadonlyMap<string, readonly OverviewSelectionRoot[]>
const EMPTY_ADDITIONS: GroupAdditions = new Map()

function selectionGroups(selection: PagedSelection, additions: GroupAdditions) {
  return selection.sections.filter(section => !section.collapsed).map(({ key }) => {
    const visited = selection.groups.get(key)
    const loaded = additions.get(key)
    const latest = new Map(visited?.roots.map(row => [row.root.id, row]))
    const candidates = (loaded ?? visited?.roots ?? []).flatMap(row => {
      const newer = latest.get(row.root.id)
      const candidate = newer && newer.seq >= row.seq ? newer : row
      const root = selection.rootOf(candidate)
      return root ? [{ ...candidate, root }] : []
    })
    return { key, candidates, complete: loaded !== undefined || visited?.complete === true }
  })
}

const selectableRoots = (group: ReturnType<typeof selectionGroups>[number]) =>
  group.candidates.map(candidate => candidate.root).filter(isConversationBulkDeletable)

export function useOverviewBatch(selection: PagedSelection, archived: boolean, scopeKey?: string) {
  const { t } = useWebLocale()
  const { pushNotice } = useStoreActions()
  const checkScope = useConversationScopeCheck(scopeKey)
  const store = useHelmxExternalStore()
  const connected = useHelmxSelector(state => state.auth.sseConnected)
  const canSend = useStableCallback(() => store?.getAuthSlice().sseConnected === true)
  const [archiving, setArchiving] = useState(false)
  const [patching, setPatching] = useState<Patch>()
  const [resolving, setResolving] = useState(false)
  const [readingGroup, setReadingGroup] = useState<string>()
  const [extra, setExtra] = useState<{ version: object; pages: GroupAdditions }>()
  const selectionRequest = useRef<AbortController | null>(null)
  const preflight = useRef<AbortController | null>(null)
  const anchor = useRef<number | null>(null)
  const { version } = selection
  const additions = extra && extra.version === version ? extra.pages : EMPTY_ADDITIONS
  const groups = useMemo(() => selectionGroups(selection, additions), [selection, additions])
  const pool = useMemo(() => groups.flatMap(group => group.candidates.map(candidate => candidate.root)), [groups])
  const eligibleIds = useMemo(() => new Set(pool.filter(isConversationBulkDeletable).map(root => root.id)), [pool])
  const subtreeRevisions = useMemo(() => new Map(groups.flatMap(group => group.candidates.flatMap(({ root, subtreeRevision }) =>
    subtreeRevision === undefined ? [] : [[root.id, subtreeRevision] as const]))), [groups])
  const reportSelectionError = useStableCallback((error: unknown) => {
    if (error instanceof CoreRpcError && error.code === OVERVIEW_ROWS_CHANGED) {
      selection.refresh()
      batch.setRangeSelected([...batch.selectedIds], false)
      pushNotice({ type: 'notification', level: 'warning', title: t(archived ? 'shell.overview.archiveSelectionChanged' : 'shell.overview.selectionChanged') })
    } else {
      pushNotice({ type: 'notification', level: 'error', title: t(archived ? 'shell.overview.archiveSelectionFailed' : 'shell.overview.selectionFailed'), body: errorText(error) })
    }
  })
  const checkSelection = useStableCallback(async (): Promise<boolean> => {
    if (selection.settling || preflight.current || ![...selectedIds].every(id => eligibleIds.has(id))) return false
    const controller = new AbortController()
    preflight.current = controller
    try {
      const selectedRoots = groups.flatMap(group => group.candidates.filter(({ root }) => selectedIds.has(root.id)))
      await selection.verifySelection(controller.signal, selectedRoots)
      return !controller.signal.aborted
    } catch (error) {
      if (!controller.signal.aborted) reportSelectionError(error)
      return false
    } finally {
      if (preflight.current === controller) preflight.current = null
    }
  })
  const selectableIds = useMemo(() => [...eligibleIds], [eligibleIds])
  const settledIds = useRef<readonly number[]>([])
  useIsomorphicLayoutEffect(() => {
    if (!selection.settling) settledIds.current = selectableIds
  }, [selection.settling, selectableIds])
  // Retain selection intent across loading. Only the current settled pool can authorize mutations.
  const batch = useBatchConversationDelete({ selectableIds: !archived && selection.settling ? settledIds.current : selectableIds,
    expectedArchived: archived, expectedScope: scopeKey, busy: selection.settling || archiving, deleteDisabled: !connected,
    canSend, pushNotice, t, checkScope, checkSelection, selectionVersion: version, subtreeRevisions })
  const busy = selection.settling || resolving || !!readingGroup || !!patching || batch.deleting || archiving
  const { selectable, selectedIds } = batch
  const archivable = useMemo(() => selectedIds.size ? pool.filter(root => selectedIds.has(root.id) && isConversationArchivable(root)) : [], [pool, selectedIds])
  const selectedDescendants = useMemo(() => groups.reduce((total, group) => total + group.candidates.reduce((count, candidate) =>
    count + (selectedIds.has(candidate.root.id) ? candidate.descendantCount ?? 0 : 0), 0), 0), [groups, selectedIds])
  if (extra && (extra.version !== version || !batch.batchMode)) setExtra(undefined)
  const executeBatchArchive = async () => {
    if (busy || !archivable.length) return
    setArchiving(true)
    try {
      if (!await checkSelection()) return
      const error = checkScope?.(archivable.map(root => root.id))
      if (error) { pushNotice({ type: 'notification', level: 'error', title: error }); return }
      const undoContext = archiveUndoContext(store)
      for (const root of archivable) undoContext.undoHistory?.track(root)
      const targetArchived = !archived
      const { outcome, succeeded } = await patchConversationsArchivedDetailed(archivable, targetArchived, { useExpectedStateSeq: true, expectedScope: scopeKey })
      const undo = succeeded.length ? archiveUndo(succeeded, { targetArchived, expectedScope: scopeKey, ...undoContext, pushNotice, t }) : undefined
      pushNotice(archiveBatchNotice(targetArchived, outcome, t, undo))
      batch.exitBatchMode()
    } finally { setArchiving(false) }
  }
  useIsomorphicLayoutEffect(() => () => {
    selectionRequest.current?.abort()
    preflight.current?.abort()
  }, [version, selection.collapsed, batch.batchMode])
  useEffect(() => {
    if (!batch.selectedIds.size || (anchor.current !== null && !selectable.has(anchor.current))) anchor.current = null
  }, [batch.selectedIds, selectable])

  const resolveGroups = useStableCallback(async (keys: readonly string[], select: (groups: ReturnType<typeof selectionGroups>) => void) => {
    if (busy || selectionRequest.current) return
    const wanted = new Set(keys)
    const missing = groups.filter(group => wanted.has(group.key) && !group.complete).map(group => group.key)
    if (!missing.length) { select(groups); return }
    const controller = new AbortController()
    selectionRequest.current = controller
    setResolving(true)
    try {
      const loaded = await selection.readRemaining(missing, controller.signal)
      if (controller.signal.aborted) return
      const pages = new Map([...additions, ...loaded])
      setExtra({ version, pages })
      select(selectionGroups(selection, pages))
    } catch (error) {
      if (!controller.signal.aborted) reportSelectionError(error)
    } finally {
      selectionRequest.current = null
      setResolving(false)
    }
  })
  const haveMissingGroups = groups.some(group => !group.complete)
  const isAllSelected = batch.isAllSelected && !haveMissingGroups
  const toggleSelectAll = () => {
    if (busy) return
    if (!haveMissingGroups) { batch.toggleSelectAll(); return }
    void resolveGroups(groups.map(group => group.key), loaded => {
      batch.setRangeSelected(loaded.flatMap(group => selectableRoots(group).map(root => root.id)), true)
    })
  }
  const groupSelection = (key: string) => {
    const group = groups.find(group => group.key === key)
    if (!group) return
    const ids = selectableRoots(group).map(root => root.id)
    const allSelected = group.complete && ids.length > 0 && ids.every(id => selectedIds.has(id))
    return { available: ids.length > 0 || !group.complete, allSelected, toggle: () => void resolveGroups([key], loaded => {
      const updated = loaded.find(group => group.key === key)
      if (updated) batch.setRangeSelected(selectableRoots(updated).map(root => root.id), !allSelected)
    }) }
  }
  const toggleSelect = useStableCallback((id: number, shiftKey = false) => {
    if (busy || !selectable.has(id)) return
    const from = anchor.current
    if (!shiftKey || from === null || from === id) {
      batch.toggleSelect(id)
      anchor.current = id
      return
    }
    const start = groups.findIndex(group => group.candidates.some(({ root }) => root.id === from))
    const end = groups.findIndex(group => group.candidates.some(({ root }) => root.id === id))
    if (start < 0 || end < 0) return
    const keys = groups.slice(Math.min(start, end), Math.max(start, end)).map(group => group.key)
    void resolveGroups(keys, loaded => {
      const ids = loaded.flatMap(group => selectableRoots(group).map(root => root.id))
      batch.setRangeSelected(resolveShiftRangeIds(ids, from, id, new Set(ids)), true)
      anchor.current = id
    })
  })

  const { unread, pin, pinTargets } = useMemo(() => {
    const pin = archivable.some(root => !root.pinned)
    const unread = groups.flatMap(group => group.candidates.flatMap(candidate => {
      const { id } = candidate.root
      return selectedIds.has(id) && selectable.has(id) ? unreadResultTarget(candidate) ?? [] : []
    }))
    return { unread, pin, pinTargets: archivable.filter(root => Boolean(root.pinned) !== pin) }
  }, [groups, selectedIds, selectable, archivable])
  const patch = async (action: Patch) => {
    if (busy) return
    setPatching(action)
    try {
      if (!await checkSelection()) return
      const result = await (action === 'read' ? markConversationsRead(unread, checkScope, scopeKey) : setConversationsPinned(pinTargets, pin, checkScope, scopeKey))
      if (!result.attempted) return
      pushNotice(action === 'read' ? markReadBatchNotice(result, t) : batchResultNotice(t, result, {
        success: t(pin ? 'shell.overview.batchPinCompleted' : 'shell.overview.batchUnpinCompleted', { count: result.fulfilled }),
        partial: t('shell.overview.batchPinPartial'),
        failure: t('shell.overview.batchPinFailed'),
      }))
      if (!result.rejected) batch.exitBatchMode()
      else {
        anchor.current = null
        const failed = new Set(result.failedIds)
        batch.setRangeSelected([...batch.selectedIds].filter(id => !failed.has(id)), false)
      }
    } finally { setPatching(undefined) }
  }

  const markGroupRead = async (groupKey: string) => {
    if (busy || selectionRequest.current) return
    const controller = new AbortController()
    selectionRequest.current = controller
    setReadingGroup(groupKey)
    try {
      const visited = selection.groups.get(groupKey)
      const roots = visited?.complete ? visited.roots : (await selection.readRemaining([groupKey], controller.signal)).get(groupKey) ?? []
      await selection.verifySelection(controller.signal, roots)
      const targets = roots.flatMap(row => {
        const root = selection.rootOf(row)
        return root ? unreadResultTarget({ root, bucket: row.bucket }) ?? [] : []
      })
      const linkedScope = selection.sections.find(section => section.key === groupKey)?.group?.kind === 'linked' ? groupKey : undefined
      const expectedScope = linkedScope && scopeKey && linkedScope !== scopeKey ? [scopeKey, linkedScope] : linkedScope ?? scopeKey
      const outcome = await markConversationsRead(targets, checkScope, expectedScope)
      if (outcome.attempted) pushNotice(markReadBatchNotice(outcome, t))
    } catch (error) {
      if (!controller.signal.aborted) reportSelectionError(error)
    } finally {
      selectionRequest.current = null
      setReadingGroup(undefined)
    }
  }

  return { ...batch, selectableIds, archiveCount: archivable.length, archiving, executeBatchArchive, busy, resolving, readingGroup, markGroupRead, toggleSelect, toggleSelectAll, isAllSelected, haveMissingGroups, groupSelection,
    patching, patch, unread, pin, pinTargets, checkScope, selectedDescendants }
}
