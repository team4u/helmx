import { useCallback, useMemo } from 'react'
import type { TabStripItem } from '@helmx/ui'
import { buildRightStageTabStripItems } from '../conversation/right-stage-view-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { rightStageFrameKey, type RightStageFrame } from '../lib/right-stage-model.js'
import { useConversationBackgroundSlice, useConversations, useGroupedUi, useHelmxSelector, useRightTabMeta } from '../lib/store-context.js'
import { usePaneHost } from './pane-host.js'
import { paneObjectKey } from './pane-operations.js'
import { resolveBackgroundTabsStatusLight } from './workspace-tabs-model.js'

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
