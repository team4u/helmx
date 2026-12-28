import { useEffect, useMemo, useRef, useState } from 'react'
import { CoreRpcError, type ConversationSummary } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { batchResultNotice } from '../lib/batch-result-notice.js'
import { errorText } from '../lib/error-text.js'
import { useStoreActions } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { isConversationBulkSelectable, resolveShiftRangeIds } from '../shell/sidebar-model.js'
import { useBulkArchive } from '../shell/use-bulk-archive.js'
import { useConversationScopeCheck } from './use-conversation-grouping.js'
import { markConversationsRead, markReadBatchNotice, setConversationsPinned } from './overview-actions-model.js'
import type { useArchivedOverview } from './use-archived-overview.js'
import { OVERVIEW_ROWS_CHANGED, type OverviewSelectionRoot } from './use-overview-pages.js'

type Patch = 'read' | 'pin'

type ArchiveSelection = ReturnType<typeof useArchivedOverview>['selection']
type GroupAdditions = ReadonlyMap<string, readonly OverviewSelectionRoot[]>

const EMPTY_ADDITIONS: GroupAdditions = new Map()

function archiveGroups(archive: ArchiveSelection, additions: GroupAdditions) {
  return archive.sections.filter(section => !section.collapsed).map(({ key, rows }) => {
    const roots = rows.map(row => row.root)
    const loaded = additions.get(key)
    if (loaded?.length) {
      const ids = new Set(roots.map(root => root.id))
      for (const row of loaded) {
        const root = archive.rootOf(row)
        if (root && !ids.has(root.id)) roots.push(root)
      }
    }
    return { key, roots, complete: loaded !== undefined || archive.groupComplete(key) }
  })
}

export function useOverviewBatch(roots: readonly ConversationSummary[], readTargets: readonly ConversationSummary[], archive?: ArchiveSelection, scopeKey?: string) {
  const { t } = useWebLocale()
  const { pushNotice } = useStoreActions()
  const checkScope = useConversationScopeCheck(scopeKey)
  const [patching, setPatching] = useState<Patch>()
  const [resolving, setResolving] = useState(false)
  const [extra, setExtra] = useState<{ version: object; pages: GroupAdditions }>()
  const selectionRequest = useRef<AbortController | null>(null)
  const preflight = useRef<AbortController | null>(null)
  const anchor = useRef<number | null>(null)
  const version = archive?.version
  const additions = extra && extra.version === version ? extra.pages : EMPTY_ADDITIONS
  const groups = useMemo(() => archive && archiveGroups(archive, additions), [archive, additions])
  const pool = useMemo(() => groups?.flatMap(group => group.roots) ?? roots, [groups, roots])
  const reportSelectionError = useStableCallback((error: unknown) => {
    if (error instanceof CoreRpcError && error.code === OVERVIEW_ROWS_CHANGED) {
      archive?.refresh()
      pushNotice({ type: 'notification', level: 'warning', title: t('shell.overview.archiveSelectionChanged') })
    } else {
      pushNotice({ type: 'notification', level: 'error', title: t('shell.overview.archiveSelectionFailed'), body: errorText(error) })
    }
  })
  const checkSelection = useStableCallback(async (): Promise<boolean> => {
    if (!archive || preflight.current) return false
    const controller = new AbortController()
    preflight.current = controller
    try {
      const selectedRoots = [...additions.values()].flatMap(roots => roots.filter(({ root }) => selectedIds.has(root.id)))
      await archive.verifySelection(controller.signal, selectedRoots)
      return !controller.signal.aborted
    } catch (error) {
      if (!controller.signal.aborted) reportSelectionError(error)
      return false
    } finally {
      if (preflight.current === controller) preflight.current = null
    }
  })
  const batch = useBulkArchive({ renderedRoots: pool, targetArchived: !archive, pushNotice, t, checkScope,
    checkSelection: archive ? checkSelection : undefined, selectionVersion: version })
  const busy = resolving || !!patching || batch.deleting || batch.archiving
  const { selectable, selectedIds, archivable } = batch
  if (extra && (extra.version !== version || !batch.batchMode)) setExtra(undefined)
  const executeBatchArchive = async () => {
    if (busy) return
    if (!archive) return batch.executeBatchArchive()
    setResolving(true)
    try {
      if (await checkSelection()) await batch.executeBatchArchive()
    } finally { setResolving(false) }
  }
  useIsomorphicLayoutEffect(() => () => {
    selectionRequest.current?.abort()
    preflight.current?.abort()
  }, [version, archive?.collapsed, batch.batchMode])
  useEffect(() => {
    if (!batch.selectedIds.size || (anchor.current !== null && !selectable.has(anchor.current))) anchor.current = null
  }, [batch.selectedIds, selectable])

  const resolveGroups = useStableCallback(async (keys: readonly string[], select: (groups: ReturnType<typeof archiveGroups>) => void) => {
    if (!archive || !groups || busy || selectionRequest.current) return
    const wanted = new Set(keys)
    const missing = groups.filter(group => wanted.has(group.key) && !group.complete).map(group => group.key)
    if (!missing.length) { select(groups); return }
    const controller = new AbortController()
    selectionRequest.current = controller
    setResolving(true)
    try {
      const loaded = await archive.readRemaining(missing, controller.signal)
      if (controller.signal.aborted) return
      const pages = new Map([...additions, ...loaded])
      setExtra({ version: archive.version, pages })
      select(archiveGroups(archive, pages))
    } catch (error) {
      if (!controller.signal.aborted) reportSelectionError(error)
    } finally {
      selectionRequest.current = null
      setResolving(false)
    }
  })
  const haveMissingGroups = groups?.some(group => !group.complete) ?? false
  const isAllSelected = batch.isAllSelected && !haveMissingGroups
  const toggleSelectAll = () => {
    if (!groups || !haveMissingGroups) { batch.toggleSelectAll(); return }
    void resolveGroups(groups.map(group => group.key), loaded => {
      batch.setRangeSelected(loaded.flatMap(group => group.roots.filter(isConversationBulkSelectable).map(root => root.id)), true)
    })
  }
  const groupSelection = (key: string) => {
    const group = groups?.find(group => group.key === key)
    if (!group) return
    const ids = group.roots.map(root => root.id).filter(id => selectable.has(id))
    const allSelected = group.complete && ids.length > 0 && ids.every(id => selectedIds.has(id))
    return { available: ids.length > 0 || !group.complete, allSelected, toggle: () => void resolveGroups([key], loaded => {
      const roots = loaded.find(group => group.key === key)?.roots ?? []
      batch.setRangeSelected(roots.filter(isConversationBulkSelectable).map(root => root.id), !allSelected)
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
    if (!groups) {
      batch.setRangeSelected(resolveShiftRangeIds(batch.selectableIds, from, id, selectable), true)
      anchor.current = id
      return
    }
    const start = groups.findIndex(group => group.roots.some(root => root.id === from))
    const end = groups.findIndex(group => group.roots.some(root => root.id === id))
    const keys = groups.slice(Math.min(start, end), Math.max(start, end)).map(group => group.key)
    void resolveGroups(keys, loaded => {
      const ids = loaded.flatMap(group => group.roots.filter(isConversationBulkSelectable).map(root => root.id))
      batch.setRangeSelected(resolveShiftRangeIds(ids, from, id, new Set(ids)), true)
      anchor.current = id
    })
  })

  const { unread, pin, pinTargets } = useMemo(() => {
    const pin = archivable.some(root => !root.pinned)
    return { unread: readTargets.filter(root => selectedIds.has(root.id) && selectable.has(root.id)), pin, pinTargets: archivable.filter(root => Boolean(root.pinned) !== pin) }
  }, [readTargets, selectedIds, selectable, archivable])
  const patch = async (action: Patch) => {
    if (busy) return
    setPatching(action)
    try {
      if (archive && !await checkSelection()) return
      const result = await (action === 'read' ? markConversationsRead(unread, checkScope) : setConversationsPinned(pinTargets, pin, checkScope))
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

  return { ...batch, executeBatchArchive, busy, resolving, toggleSelect, toggleSelectAll, isAllSelected, haveMissingGroups, groupSelection,
    patching, patch, unread, pin, pinTargets, checkScope }
}
