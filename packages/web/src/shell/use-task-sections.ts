import { useMemo } from 'react'
import type { HelmxIconName, TabStripItem, TabSwitcherGroup } from '@helmx/ui'
import { buildRightStageTabStripItems } from '../conversation/right-stage-view-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isDuplicateOfPrimaryTarget, type RightStageScreenCatalog, type RightStageState } from '../lib/right-stage-model.js'
import {
  useConversationBackgroundSlice, useConversations, useGroupedUi, usePrimaryTarget,
  useRightStage, useRightTabMeta, useWorkspaceTabs,
} from '../lib/store-context.js'
import type { OmniboxItem } from '../omnibox/types.js'
import type { GlobalActivityGroup } from './activity-model.js'
import { resolveWorkspaceTabTarget, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

interface TaskItem extends TabStripItem {
  activityItem?: OmniboxItem
  rightTabKey?: string
}

interface TaskSections {
  items: readonly TaskItem[]
  groups: readonly TabSwitcherGroup[]
}

export function buildActivitySections(
  activityItems: readonly OmniboxItem[],
  buckets: readonly Pick<GlobalActivityGroup, 'bucket' | 'label'>[],
): TaskSections {
  const items: TaskItem[] = []
  const groups: TabSwitcherGroup[] = []
  for (const { bucket, label } of buckets) {
    const itemKeys: string[] = []
    for (const item of activityItems) {
      const activity = item.activity
      if (activity?.bucket !== bucket) continue
      const { statusLabel, sourceLabel } = activity
      const detail = activity.detail ?? item.metaText
      const subtitle = detail && detail !== item.title ? detail : sourceLabel
      const search = [item.title, detail, sourceLabel, statusLabel, item.metaText, ...Object.values(item.searchTerms).flat()]
      itemKeys.push(item.id)
      items.push({
        key: item.id, label: item.title, title: search.filter(Boolean).join(' '), fixed: true,
        icon: item.icon as HelmxIconName | undefined, statusTone: activity.statusTone, statusLabel,
        subtitle: [statusLabel, subtitle !== statusLabel && subtitle].filter(Boolean).join(' · '), activityItem: item,
      })
    }
    if (itemKeys.length) groups.push({ id: bucket, label, itemKeys })
  }
  return { items, groups }
}

export function buildOpenSections(
  workspace: WorkspaceTabsControllerState, groups: readonly TabSwitcherGroup[],
  right: RightStageState, rightItems: readonly TabStripItem[], screens: RightStageScreenCatalog,
  labels: { open: string; right: string },
): TaskSections {
  const { tabs } = workspace.strip
  const targets = tabs.map(tab => resolveWorkspaceTabTarget(workspace, tab.key))
  const extra: TaskItem[] = []
  for (const [index, frame] of right.tabs.entries()) {
    if (targets.some(target => target && isDuplicateOfPrimaryTarget(frame, target, screens))) continue
    const item = rightItems[index]!
    // Keep the original key for close and pin, including primary-relative workbench tabs.
    extra.push({ ...item, key: `right:${item.key}`, rightTabKey: item.key, subtitle: item.title !== item.label ? item.title : labels.right })
  }
  if (!extra.length) return { items: tabs, groups }
  const main = tabs.length >= 4 ? groups : [{ id: 'open', label: labels.open, itemKeys: tabs.map(tab => tab.key) }]
  return {
    items: [...tabs, ...extra],
    groups: [...main, { id: 'right', label: labels.right, itemKeys: extra.map(item => item.key) }],
  }
}

export function useTaskSections(
  scope: 'activity' | 'open', activityItems: readonly OmniboxItem[],
  groups: readonly TabSwitcherGroup[], activityGroups: readonly GlobalActivityGroup[],
): TaskSections {
  const workspace = useWorkspaceTabs()
  const rightStage = useRightStage()
  const primary = usePrimaryTarget()
  const conversations = useConversations()
  const { snapshot } = useConversationBackgroundSlice()
  const dynamicMetaByKey = useRightTabMeta()
  const groupedUi = useGroupedUi()
  const { locale, t } = useWebLocale()
  return useMemo(() => {
    if (scope === 'activity') return buildActivitySections(activityItems, activityGroups)
    const rightItems = buildRightStageTabStripItems({
      rightStage: { ...rightStage, activeKey: '' }, conversations, groupedUi, locale, t, dynamicMetaByKey,
      dirtyTabKeys: new Set([...dynamicMetaByKey].filter(([, meta]) => meta.dirty).map(([key]) => key)),
      background: snapshot.byConversation, trackedAttention: workspace.trackedAttention,
      primaryConversationId: primary.kind === 'conversation' ? primary.conversationId : undefined,
    })
    return buildOpenSections(workspace, groups, rightStage, rightItems, groupedUi.screens, {
      open: t('shell.tabs.openTabs'), right: t('common.workbench'),
    })
  }, [scope, activityItems, activityGroups, workspace, groups, rightStage, primary, conversations, snapshot, dynamicMetaByKey, groupedUi, locale, t])
}
