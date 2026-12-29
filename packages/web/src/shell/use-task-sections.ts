import { useMemo } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { HelmxIconName, TabStripItem, TabSwitcherGroup } from '@helmx/ui'
import { useShallow } from 'zustand/react/shallow'
import { buildRightStageTabStripItems } from '../conversation/right-stage-view-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { workspaceContentKey } from '../lib/target-path-model.js'
import { collectRightStageConversationFrameIds, canPromoteRightFrame, type RightStageScreenCatalog, type RightStageState } from '../lib/right-stage-model.js'
import {
  useConversationBackgroundSlice, useGroupedUi, useHelmxSelector, usePrimaryTarget,
  useRightStage, useRightTabMeta, useWorkspaceTabs,
} from '../lib/store-context.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import type { OmniboxItem } from '../omnibox/types.js'
import type { GlobalActivityGroup } from './activity-model.js'
import { useStandbyTabLabels } from './use-standby-tab-labels.js'
import { resolveConversationTabStatus, resolveWorkspaceTabTarget, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

const EMPTY_CONVERSATIONS: readonly ConversationSummary[] = []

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

export function collectOpenWorkspaceConversationIds(workspace: WorkspaceTabsControllerState): Set<number> {
  const ids = new Set<number>()
  for (const tab of workspace.strip.tabs) {
    const target = resolveWorkspaceTabTarget(workspace, tab.key)
    if (target?.kind === 'conversation') ids.add(target.conversationId)
  }
  return ids
}

export function buildOpenSections(
  workspace: WorkspaceTabsControllerState, groups: readonly TabSwitcherGroup[],
  right: RightStageState, rightItems: readonly TabStripItem[], screens: RightStageScreenCatalog,
  labels: { open: string; right: string },
  tabs = workspace.strip.tabs,
): TaskSections {
  const targets = new Set(tabs.map(tab => {
    const target = resolveWorkspaceTabTarget(workspace, tab.key)
    return target && workspaceContentKey(target, screens)
  }))
  const extra: TaskItem[] = []
  for (const [index, frame] of right.tabs.entries()) {
    if (canPromoteRightFrame(frame) && targets.has(workspaceContentKey(frame, screens))) continue
    const item = rightItems[index]!
    // Keep the original key for close and pin, including primary-relative workbench tabs.
    extra.push({ ...item, key: `right:${item.key}`, rightTabKey: item.key, subtitle: item.subtitle ?? (item.title !== item.label ? item.title : labels.right) })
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
  const displayTab = useStandbyTabLabels(workspace, scope === 'open')
  const displayRightTab = useStandbyTabLabels(rightStage, scope === 'open')
  const ids = useMemo(() => {
    if (scope !== 'open') return new Set<number>()
    const ids = collectOpenWorkspaceConversationIds(workspace)
    for (const id of collectRightStageConversationFrameIds(rightStage)) ids.add(id)
    return ids
  }, [scope, workspace, rightStage])
  const { summaries: retained } = useRetainedConversationSummaries(ids, 'parents')
  // Background indicators can also belong to descendants with no open tab.
  const backgroundLineage = useHelmxSelector(useShallow(s => {
    if (scope !== 'open') return EMPTY_CONVERSATIONS
    const summaries = new Map<number, ConversationSummary>()
    for (const [id, activity] of s.conversationBackground.snapshot.byConversation) {
      if (!activity.active) continue
      let summary = s.summaryById.get(id)
      while (summary && !summaries.has(summary.id)) {
        summaries.set(summary.id, summary)
        summary = summary.parentConversationId === undefined ? undefined : s.summaryById.get(summary.parentConversationId)
      }
    }
    return [...summaries.values()]
  }))
  const { snapshot } = useConversationBackgroundSlice()
  const dynamicMetaByKey = useRightTabMeta()
  const groupedUi = useGroupedUi()
  const { locale, t } = useWebLocale()
  return useMemo(() => {
    if (scope === 'activity') return buildActivitySections(activityItems, activityGroups)
    const byId = new Map(backgroundLineage.map(summary => [summary.id, summary]))
    for (const summary of retained) byId.set(summary.id, summary)
    const conversations = [...byId.values()]
    const tabs = workspace.strip.tabs.map(tab => {
      const target = resolveWorkspaceTabTarget(workspace, tab.key)
      const summary = target?.kind === 'conversation' ? byId.get(target.conversationId) : undefined
      if (!summary) return displayTab(tab)
      const label = summary.title.trim() || t('conv.labelWithId', { id: summary.id })
      const { statusTone, statusLabel } = resolveConversationTabStatus(summary, tab.key === workspace.strip.activeKey,
        snapshot.byConversation, conversations, t, workspace.trackedAttention)
      return { ...tab, label, title: label, statusTone, statusLabel }
    })
    const rightItems = buildRightStageTabStripItems({
      rightStage: { ...rightStage, activeKey: '' }, conversations, groupedUi, locale, t, dynamicMetaByKey,
      dirtyTabKeys: new Set([...dynamicMetaByKey].filter(([, meta]) => meta.dirty).map(([key]) => key)),
      background: snapshot.byConversation, trackedAttention: workspace.trackedAttention,
      primaryConversationId: primary.kind === 'conversation' ? primary.conversationId : undefined,
    })
    return buildOpenSections(workspace, groups, rightStage, rightItems.map(displayRightTab), groupedUi.screens, {
      open: t('shell.tabs.openTabs'), right: t('common.workbench'),
    }, tabs)
  }, [scope, activityItems, activityGroups, workspace, groups, rightStage, displayTab, displayRightTab, primary, retained, backgroundLineage, snapshot, dynamicMetaByKey, groupedUi, locale, t])
}
