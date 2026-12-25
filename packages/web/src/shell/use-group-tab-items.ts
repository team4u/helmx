import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { TabStripItem, TabStripState } from '@helmx/ui'
import { buildRightStageTabStripItems } from '../conversation/right-stage-view-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { rightStageFrameKey, type RightStageFrame } from '../lib/right-stage-model.js'
import { useConversationBackgroundSlice, useConversations, useGroupedUi, useHelmxSelector, useRightTabMeta, useStoreActions } from '../lib/store-context.js'
import { usePaneHost } from './pane-host.js'
import { paneObjectKey } from './pane-operations.js'
import { resolveBackgroundTabsStatusLight, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

export function useDescribePages(primaryConversationId?: number) {
  const conversations = useConversations()
  const { snapshot } = useConversationBackgroundSlice()
  const groupedUi = useGroupedUi()
  const rightMeta = useRightTabMeta()
  const { metadata } = usePaneHost()
  const { locale, t } = useWebLocale()
  return useCallback((tabs: readonly RightStageFrame[]) => buildRightStageTabStripItems({
    rightStage: { tabs, activeKey: '', mru: [] }, conversations, groupedUi, primaryConversationId, locale, t,
    background: snapshot.byConversation,
    dynamicMetaByKey: new Map(tabs.flatMap((frame) => {
      const key = rightStageFrameKey(frame)
      const meta = metadata.get(paneObjectKey(frame, groupedUi.screens)) ?? rightMeta.get(key)
      return meta ? [[key, meta] as const] : []
    })),
  }), [conversations, groupedUi, primaryConversationId, locale, t, snapshot, metadata, rightMeta])
}

export function useGroupTabItems(tabs: readonly TabStripItem[]) {
  const groups = useHelmxSelector((state) => state.splitGroups)
  const describe = useDescribePages()
  return useMemo(() => {
    if (!tabs.some((item) => item.key.startsWith('group:'))) return tabs
    return tabs.map((item) => {
      const group = item.key.startsWith('group:') && groups[item.key.slice(6)]
      if (!group) return item
      const members = describe(group.panes.map(({ target }) => target))
      const status = resolveBackgroundTabsStatusLight(members, '')
      return {
        ...item, ...status, label: `${item.label} · ${members.length}`,
        title: `${item.label} · ${members.map((member) => member.label).join(' · ')}`,
        dirty: members.some((member) => member.dirty),
      }
    })
  }, [tabs, groups, describe])
}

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
