import { useEffect, useMemo, useRef, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { batchResultNotice } from '../lib/batch-result-notice.js'
import { useStoreActions } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { isConversationPinnable, resolveShiftRangeIds } from '../shell/sidebar-model.js'
import { useBulkArchive } from '../shell/use-bulk-archive.js'
import { useConversationScopeCheck } from './use-conversation-grouping.js'
import { markConversationsRead, markReadBatchNotice, setConversationsPinned } from './overview-actions-model.js'

type Patch = 'read' | 'pin'

export function useOverviewBatch(roots: readonly ConversationSummary[], archived: boolean, scopeKey?: string) {
  const { t } = useWebLocale()
  const { pushNotice } = useStoreActions()
  const checkScope = useConversationScopeCheck(scopeKey)
  const batch = useBulkArchive({ renderedRoots: roots, targetArchived: !archived, pushNotice, t, checkScope })
  const [patching, setPatching] = useState<Patch>()
  const busy = !!patching || batch.deleting || batch.archiving
  const selectable = useMemo(() => new Set(batch.selectableIds), [batch.selectableIds])
  const anchor = useRef<number | null>(null)
  useEffect(() => {
    if (!batch.selectedIds.size || (anchor.current !== null && !selectable.has(anchor.current))) anchor.current = null
  }, [batch.selectedIds, selectable])

  const toggleSelect = useStableCallback((id: number, shiftKey = false) => {
    if (busy || !selectable.has(id)) return
    if (shiftKey && anchor.current !== null && anchor.current !== id) {
      batch.setRangeSelected(resolveShiftRangeIds(batch.selectableIds, anchor.current, id, selectable), true)
    } else batch.toggleSelect(id)
    anchor.current = id
  })

  const { unread, pin, pinTargets } = useMemo(() => {
    const selected = batch.selectedIds.size ? roots.filter(root => batch.selectedIds.has(root.id)) : []
    const unread = selected.filter(root => root.unread)
    const pinnable = selected.filter(isConversationPinnable)
    const pin = pinnable.some(root => !root.pinned)
    return { unread, pin, pinTargets: pinnable.filter(root => Boolean(root.pinned) !== pin) }
  }, [roots, batch.selectedIds])
  const patch = async (action: Patch) => {
    if (busy) return
    setPatching(action)
    try {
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

  return { ...batch, busy, selectable, toggleSelect, patching, patch, unread, pin, pinTargets, checkScope }
}
