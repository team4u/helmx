import { useRef, useState } from 'react'
import { CoreRpcError } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { batchResultNotice } from '../lib/batch-result-notice.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxExternalStore, useHelmxSelector, useStoreActions } from '../lib/store-context.js'
import { ROWS_CHANGED } from '../lib/store/conversation-query.js'
import type { SelectionRoot } from '../lib/store/conversation-selection.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { isConversationArchivable, isConversationBulkDeletable, resolveShiftRangeIds } from '../shell/sidebar-model.js'
import { archiveBatchNotice, archiveUndo, archiveUndoContext, patchConversationsArchivedDetailed } from '../shell/archive-ops.js'
import { bulkDeleteConversations, bulkDeleteNotice } from '../shell/bulk-delete-ops.js'
import { useConversationScopeCheck } from './use-conversation-grouping.js'
import { markConversationsRead, markReadBatchNotice, setConversationsPinned, unreadResultTarget } from './overview-actions-model.js'
import type { usePagedOverview } from './use-paged-overview.js'

type Action = 'select' | 'read' | 'pin' | 'archive' | 'delete' | 'group'
type Selection = ReturnType<typeof usePagedOverview>['selection']
type Choices = ReadonlyMap<number, SelectionRoot>
const EMPTY: Choices = new Map()
const eligible = (row: SelectionRoot) => isConversationBulkDeletable(row.root)

export function useOverviewBatch(selection: Selection, archived: boolean, scopeKey?: string) {
  const { t } = useWebLocale()
  const { pushNotice } = useStoreActions()
  const checkScope = useConversationScopeCheck(scopeKey)
  const store = useHelmxExternalStore()!
  const connected = useHelmxSelector(state => state.auth.sseConnected)
  const canSend = () => store.getAuthSlice().sseConnected
  const { version, settling, groups } = selection
  const [batchMode, setBatchMode] = useState(false)
  const [chosen, setChosen] = useState<{ version: Selection['version']; rows: Choices }>({ version, rows: EMPTY })
  const [complete, setComplete] = useState(new Map<string, number>())
  const [operation, setOperation] = useState<{ action: Action; key?: string }>()
  const inFlight = useRef<AbortController | null>(null)
  const anchor = useRef<SelectionRoot | undefined>(undefined)
  const busy = settling || !!operation
  const keys = selection.sections.filter(s => !s.collapsed).map(s => s.key)
  const expanded = new Set(keys)
  const visible = new Map<number, SelectionRoot>()
  const totals = new Map<string, number | undefined>()
  for (const key of keys) {
    const group = groups.get(key)
    const rows = group?.roots.filter(eligible) ?? []
    for (const row of rows) visible.set(row.root.id, row)
    totals.set(key, group?.complete ? rows.length : complete.get(key))
  }
  // Selections own their CAS and subtree proofs, even if their display page is evicted.
  // Across filters retain only reviewed roots still present in the new settled view.
  const selected = chosen.rows
  if (!settling && chosen.version !== version) {
    const retained = new Map<number, SelectionRoot>()
    const known = new Map<string, number>()
    for (const [id, previous] of selected) {
      const key = previous.groupKey
      if (chosen.version.view === version.view && expanded.has(key) && selection.unchanged(previous)) {
        retained.set(id, previous)
        if (complete.has(key)) known.set(key, complete.get(key)!)
        continue
      }
      const row = visible.get(id)
      if (!archived && row && previous.root.stateChangeSeq === row.root.stateChangeSeq && previous.subtreeRevision === row.subtreeRevision) retained.set(id, row)
    }
    setChosen({ version, rows: retained })
    if (complete.size) setComplete(known)
  } else if (!settling && [...selected.values()].some(row => !expanded.has(row.groupKey))) {
    setChosen({ version, rows: new Map([...selected].filter(([, row]) => expanded.has(row.groupKey))) })
  }
  const rows = [...selected.values()]
  const selectedIds = new Set(selected.keys())
  const counts = new Map<string, number>()
  for (const { groupKey } of rows) counts.set(groupKey, (counts.get(groupKey) ?? 0) + 1)
  const checked = (key: string) => totals.get(key) === (counts.get(key) ?? 0)
  const isAllSelected = selected.size > 0 && keys.every(checked)
  const archivable = rows.map(row => row.root).filter(isConversationArchivable)
  const unread = selection.stale ? [] : rows.flatMap(row => unreadResultTarget(row) ?? [])
  const pin = archivable.some(root => !root.pinned)
  const pinTargets = archivable.filter(root => !!root.pinned !== pin)
  const clear = () => { setChosen({ version, rows: EMPTY }); anchor.current = undefined }
  const exitBatchMode = () => { clear(); setComplete(new Map()); setBatchMode(false) }

  const [confirmation, setConfirmation] = useState<{ rows: Choices; version: object; scopeKey?: string; archived: boolean }>()
  const active = useRef<typeof confirmation>(undefined)
  const deleteDisabled = !connected || rows.some(row => !row.subtreeRevision)
  const confirmOpen = !deleteDisabled && !busy && confirmation?.rows === selected && confirmation.version === version &&
    confirmation.scopeKey === scopeKey && confirmation.archived === archived
  useIsomorphicLayoutEffect(() => {
    active.current = confirmOpen ? confirmation : undefined
    if (!confirmOpen && confirmation) setConfirmation(undefined)
    return () => { active.current = undefined }
  }, [confirmation, confirmOpen])
  useIsomorphicLayoutEffect(() => () => inFlight.current?.abort(), [version, selection.collapsed, batchMode])

  const run = async (action: Action, work: (signal: AbortSignal) => Promise<void>, key?: string) => {
    if (busy || inFlight.current) return
    const controller = inFlight.current = new AbortController()
    setOperation({ action, key })
    try {
      if (action !== 'select' && action !== 'group') {
        await selection.verifySelection(controller.signal, rows)
        if (controller.signal.aborted) return
      }
      await work(controller.signal)
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof CoreRpcError && error.code === ROWS_CHANGED) {
        clear()
        selection.refresh()
        pushNotice({ type: 'notification', level: 'warning', title: t(archived ? 'shell.overview.archiveSelectionChanged' : 'shell.overview.selectionChanged') })
      } else pushNotice({ type: 'notification', level: 'error', title: t(archived ? 'shell.overview.archiveSelectionFailed' : 'shell.overview.selectionFailed'), body: errorText(error) })
    } finally {
      inFlight.current = null
      setOperation(undefined)
    }
  }
  const select = (targets: SelectionRoot[], add: boolean) => {
    const next = new Map(selected)
    for (const row of targets) {
      if (!add) next.delete(row.root.id)
      else if (!next.has(row.root.id)) next.set(row.root.id, row)
    }
    if (!next.size) anchor.current = undefined
    setChosen({ version, rows: next })
  }
  const selectGroups = (targets: string[], range?: [SelectionRoot, SelectionRoot]) => run('select', async signal => {
    const loaded = await selection.readRemaining(targets, signal)
    if (signal.aborted) return
    const known = new Map(complete)
    const candidates = new Map<number, SelectionRoot>()
    for (const [key, items] of loaded) {
      const roots = items.filter(eligible)
      known.set(key, roots.length)
      for (const row of roots) candidates.set(row.root.id, row)
    }
    setComplete(known)
    const ids = [...candidates.keys()]
    const wanted = range ? resolveShiftRangeIds(ids, range[0].root.id, range[1].root.id, new Set(ids)) : ids
    select(wanted.map(id => candidates.get(id)!), true)
    if (range) anchor.current = range[1]
  })
  const toggleSelect = useStableCallback((id: number, shift = false) => {
    const row = visible.get(id)
    if (busy || !row) return
    const from = anchor.current
    if (!shift || !from || !expanded.has(from.groupKey) || id === from.root.id) {
      anchor.current = row
      return select([row], !selected.has(id))
    }
    const a = keys.indexOf(from.groupKey), b = keys.indexOf(row.groupKey)
    void selectGroups(keys.slice(Math.min(a, b), Math.max(a, b) + 1), [from, row])
  })
  const groupSelection = (key: string) => ({
    available: expanded.has(key) && totals.get(key) !== 0, allSelected: checked(key) && !!counts.get(key),
    toggle: () => checked(key) ? select(rows.filter(row => row.groupKey === key), false) : void selectGroups([key]),
  })

  const executeBatchDelete = async () => {
    if (!confirmation || active.current !== confirmation || !canSend()) return
    active.current = undefined
    setConfirmation(undefined)
    await run('delete', async () => {
      const revisions = new Map(rows.map(row => [row.root.id, row.subtreeRevision!]))
      const outcome = await bulkDeleteConversations([...selectedIds], archived, canSend, checkScope, revisions, scopeKey)
      pushNotice(bulkDeleteNotice(outcome, t))
      exitBatchMode()
    })
  }
  const executeBatchArchive = () => run('archive', async () => {
    const error = checkScope?.(archivable.map(root => root.id))
    if (error) { pushNotice({ type: 'notification', level: 'error', title: error }); return }
    const ctx = archiveUndoContext(store)
    for (const root of archivable) ctx.undoHistory?.track(root)
    const { outcome, succeeded } = await patchConversationsArchivedDetailed(archivable, !archived, { useExpectedStateSeq: true, expectedScope: scopeKey })
    const undo = succeeded.length ? archiveUndo(succeeded, { targetArchived: !archived, expectedScope: scopeKey, ...ctx, pushNotice, t }) : undefined
    pushNotice(archiveBatchNotice(!archived, outcome, t, undo))
    exitBatchMode()
  })
  const patch = (action: 'read' | 'pin') => run(action, async () => {
    const result = await (action === 'read' ? markConversationsRead(unread, checkScope, scopeKey) : setConversationsPinned(pinTargets, pin, checkScope, scopeKey))
    if (!result.attempted) return
    pushNotice(action === 'read' ? markReadBatchNotice(result, t) : batchResultNotice(t, result, {
      success: t(pin ? 'shell.overview.batchPinCompleted' : 'shell.overview.batchUnpinCompleted', { count: result.fulfilled }),
      partial: t('shell.overview.batchPinPartial'), failure: t('shell.overview.batchPinFailed'),
    }))
    if (!result.rejected) exitBatchMode()
    else {
      const failed = new Set(result.failedIds)
      select(rows.filter(row => !failed.has(row.root.id)), false)
    }
  })
  const markGroupRead = (key: string) => run('group', async signal => {
    const roots = (await selection.readRemaining([key], signal)).get(key)!
    await selection.verifySelection(signal, roots)
    if (signal.aborted) return
    const targets = roots.flatMap(row => unreadResultTarget(row) ?? [])
    const linked = selection.sections.find(section => section.key === key)?.group?.kind === 'linked' ? key : undefined
    const expected = linked && scopeKey && linked !== scopeKey ? [scopeKey, linked] : linked ?? scopeKey
    const outcome = await markConversationsRead(targets, checkScope, expected)
    if (outcome.attempted) pushNotice(markReadBatchNotice(outcome, t))
  }, key)

  return { batchMode, toggleBatchMode: () => batchMode ? exitBatchMode() : setBatchMode(true), exitBatchMode, busy,
    selectedIds, selectableCount: Math.max(visible.size, selected.size, Number(keys.some(key => totals.get(key) === undefined))),
    selectedDescendants: rows.reduce((total, row) => total + row.descendantCount, 0),
    toggleSelect, toggleSelectAll: () => isAllSelected ? clear() : void selectGroups(keys), isAllSelected, groupSelection,
    archiveCount: archivable.length, archiving: operation?.action === 'archive', executeBatchArchive,
    resolving: operation?.action === 'select', readingGroup: operation?.key, markGroupRead, patching: operation?.action, patch, unread, pin, pinTargets,
    deleting: operation?.action === 'delete', deleteDisabled, confirmOpen, executeBatchDelete,
    setConfirmOpen: (open: boolean) => { if (!open) { active.current = undefined; setConfirmation(undefined) } },
    requestDeleteConfirm: () => { if (selected.size && !busy && !deleteDisabled && canSend()) setConfirmation({ rows: selected, version, scopeKey, archived }) },
  }
}
