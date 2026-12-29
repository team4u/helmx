import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useStoreActions, useWorkspaceTabs } from '../lib/store-context.js'
import type { OmniboxItem } from '../omnibox/types.js'
import type { GlobalActivitySummary } from './activity-model.js'
import type { ActivityDismissDeps } from './activity-dismiss.js'
import { executeMarkAllDoneActivityRead, executeOmniboxDismissAction, readActivityConversation } from './activity-dismiss.js'
import { buildGlobalActivityScopeItems } from './activity-model.js'
import { resolveOmniboxItemDismissAction } from '../omnibox/item-helpers.js'

// A new result or error can replace the dismissed one without an intervening idle frame.
function dismissKey(item: OmniboxItem) {
  const activity = item.activity
  return JSON.stringify([item.id, activity?.statusTone, activity?.erroredConversationIds, activity?.unreadConversationId,
    item.conv?.stateChangeSeq, activity?.updatedAt])
}

export function useActivityItems(globalActivity: GlobalActivitySummary, showFeedback: ActivityDismissDeps['pushNotice']) {
  const store = useHelmxExternalStore()
  const workspaceTabs = useWorkspaceTabs()
  const actions = useStoreActions()
  const { t } = useWebLocale()
  const [optimisticallyDismissedIds, setOptimisticallyDismissedIds] = useState<ReadonlySet<string>>(() => new Set())
  const dismissInFlightRef = useRef<Set<string>>(new Set())
  const rawActivityItems = useMemo(() => buildGlobalActivityScopeItems(globalActivity, { workspaceTabs, t }), [globalActivity, workspaceTabs, t])
  useEffect(() => {
    setOptimisticallyDismissedIds((prev) => {
      if (prev.size === 0) return prev
      const liveIds = new Set(rawActivityItems.map(dismissKey))
      const next = new Set([...prev].filter((id) => liveIds.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [rawActivityItems])

  const activityItems = useMemo(
    () => (optimisticallyDismissedIds.size === 0 ? rawActivityItems : rawActivityItems.filter(i => !optimisticallyDismissedIds.has(dismissKey(i)))),
    [rawActivityItems, optimisticallyDismissedIds],
  )
  const mutateDismissed = (ids: ReadonlyArray<string>, add: boolean) => {
    setOptimisticallyDismissedIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) if (add) next.add(id); else next.delete(id)
      return next.size === prev.size ? prev : next
    })
  }

  const dismissItemIndicatorFromOmnibox = useCallback(async (item: OmniboxItem): Promise<void> => {
    const action = resolveOmniboxItemDismissAction(item)
    const key = dismissKey(item)
    if (!action || dismissInFlightRef.current.has(key)) return
    dismissInFlightRef.current.add(key)
    if (item.activity !== undefined) mutateDismissed([key], true)
    try {
      const ok = await executeOmniboxDismissAction(action, { getConversation: id => readActivityConversation(store, id), invokePluginAction: actions.invokePluginAction, pushNotice: showFeedback, t })
      if (!ok && item.activity !== undefined) mutateDismissed([key], false)
    } finally { dismissInFlightRef.current.delete(key) }
  }, [store, actions.invokePluginAction, showFeedback, t])

  const markAllDoneActivityReadFromOmnibox = useCallback(async (): Promise<void> => {
    const doneItems = activityItems.filter((i) => i.activity?.bucket === 'unread_done' && resolveOmniboxItemDismissAction(i) !== null)
    const batchKey = '__batch:mark-all-done-read__'
    if (!doneItems.length || dismissInFlightRef.current.has(batchKey)) return
    dismissInFlightRef.current.add(batchKey)
    mutateDismissed(doneItems.map(dismissKey), true)
    try {
      const failedIds = await executeMarkAllDoneActivityRead(activityItems, { getConversation: id => readActivityConversation(store, id), invokePluginAction: actions.invokePluginAction, pushNotice: showFeedback, t })
      if (failedIds.length > 0) {
        const failed = new Set(failedIds)
        mutateDismissed(doneItems.filter(i => failed.has(i.id)).map(dismissKey), false)
      }
    } finally { dismissInFlightRef.current.delete(batchKey) }
  }, [activityItems, store, actions.invokePluginAction, showFeedback, t])

  return { activityItems, dismissItemIndicatorFromOmnibox, markAllDoneActivityReadFromOmnibox }
}
