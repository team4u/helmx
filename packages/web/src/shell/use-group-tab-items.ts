import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { TabStripState } from '@helmx/ui'
import { useStoreActions } from '../lib/store-context.js'
import type { WorkspaceTabsControllerState } from './workspace-tabs-model.js'

export function useWorkspaceTabHistory({ strip: { tabs }, recentlyClosed }: WorkspaceTabsControllerState) {
  const openWorkspaceTabKeys = useMemo(() => new Set(tabs.map((tab) => tab.key)), [tabs])
  const reopenableWorkspaceTab = useMemo(() => recentlyClosed.find((entry) => !openWorkspaceTabKeys.has(entry.key)) ?? null,
    [recentlyClosed, openWorkspaceTabKeys])
  return { openWorkspaceTabKeys, reopenableWorkspaceTab }
}

/** Leave a guard's confirmation visible when it activates a background editor. */
export function useWorkspaceTabClose({ tabs, activeKey }: TabStripState, dismiss: () => void, source: 'tasks' | 'omnibox') {
  const { closeWorkspaceTab } = useStoreActions()
  const pending = useRef<ReadonlySet<string> | null>(null)
  const previous = useRef({ activeKey, count: tabs.length })
  useEffect(() => {
    const prev = previous.current
    previous.current = { activeKey, count: tabs.length }
    const keys = pending.current
    // The task switcher also yields to dirty tabs activated outside the switcher.
    if (source === 'omnibox' && !keys) return
    const dirtySwitch = prev.activeKey !== activeKey && prev.count === tabs.length && tabs.find((tab) => tab.key === activeKey)?.dirty
    if (keys?.has(activeKey) || dirtySwitch) {
      pending.current = null
      dismiss()
    } else if (source === 'omnibox' && keys && !tabs.some((tab) => keys.has(tab.key))) pending.current = null
  }, [activeKey, tabs, dismiss, source])

  const prepareClose = useCallback((keys: readonly string[]) => {
    if (keys.includes(activeKey) && tabs.some((tab) => tab.key === activeKey && tab.dirty)) {
      pending.current = null
      dismiss()
    } else pending.current = new Set(keys)
  }, [tabs, activeKey, dismiss])
  const closeTab = useCallback((key: string) => {
    if (source === 'omnibox' && !tabs.some((tab) => tab.key === key && !tab.fixed)) return
    prepareClose([key])
    closeWorkspaceTab(key)
  }, [prepareClose, closeWorkspaceTab, source, tabs])
  return { prepareClose, closeTab }
}
