import { useMemo } from 'react'
import type { HelmxIconName, StatusLightTone, TabStripItem, TabSwitcherGroup } from '@helmx/ui'
import { buildRightStageTabStripItems } from '../conversation/right-stage-view-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { rightStageFrameKey, type RightStageFrame } from '../lib/right-stage-model.js'
import type { SplitGroup } from '../lib/split-group-model.js'
import {
  useConversationBackgroundSlice, useConversations, useGroupedUi, useHelmxSelector,
  usePrimaryTarget, useRightStage, useRightTabMeta, useWorkspaceTabs,
} from '../lib/store-context.js'
import type { HelmxZustandState } from '../lib/store/zustand-state.js'
import { formatRightFrameToken } from '../lib/url-hash-model.js'
import type { OmniboxItem } from '../omnibox/types.js'
import type { GlobalActivityGroup } from './activity-model.js'
import { paneLabel, scopedRightPaneTarget, workspacePaneTarget } from './pane-actions.js'
import { usePaneHost } from './pane-host.js'
import { paneObjectKey } from './pane-operations.js'
import { useGlobalActivity } from './use-global-activity.js'
import { resolveBackgroundTabsStatusLight, resolveWorkspaceTabTarget, screenBaseKey } from './workspace-tabs-model.js'

export interface TaskCardData {
  key: string
  title: string
  icon?: HelmxIconName
  tone?: StatusLightTone
  status?: string
  detail?: string
  source?: string
  target?: RightStageFrame
  tabKey?: string
  activityItem?: OmniboxItem
  members?: readonly { title: string; detail?: string; tone?: StatusLightTone }[]
  search: string
}

interface TaskSection {
  key: string
  label: string
  cards: TaskCardData[]
  group?: TabSwitcherGroup
}

function card(data: Omit<TaskCardData, 'search'>, terms: readonly string[] = []): TaskCardData {
  const members = data.members?.flatMap((member) => [member.title, member.detail]) ?? []
  const search = [data.title, data.detail, data.source, data.status, ...terms, ...members].filter(Boolean).join(' ').toLowerCase()
  return { ...data, search }
}

export function buildActivitySections(
  items: readonly OmniboxItem[],
  groups: readonly Pick<GlobalActivityGroup, 'bucket' | 'label'>[],
): TaskSection[] {
  const sections = groups.map(({ bucket, label }): TaskSection => ({ key: bucket, label, cards: [] }))
  for (const item of items) {
    const activity = item.activity
    const section = sections.find(({ key }) => key === activity?.bucket)
    if (!activity || !section) continue
    const target = item.intent.type === 'activate-tab' ? item.intent.splitTarget
      : item.intent.type === 'navigate' ? item.intent.target : undefined
    section.cards.push(card({
      key: item.id, title: item.title, icon: item.icon as HelmxIconName | undefined,
      tone: activity.statusTone, status: activity.statusLabel, source: activity.sourceLabel,
      detail: activity.detail ?? item.metaText, activityItem: item, tabKey: activity.openTabKey ?? undefined,
      target: target?.kind === 'group' ? undefined : target,
    }, [item.metaText ?? '', ...Object.values(item.searchTerms).flat()]))
  }
  return sections.filter(({ cards }) => cards.length)
}

function tabFields(item: TabStripItem) {
  return {
    title: item.label, icon: item.icon, tone: item.statusTone, status: item.statusLabel,
    detail: item.subtitle || (item.title !== item.label ? item.title : undefined),
  }
}

type OpenTasks = Pick<HelmxZustandState, 'workspaceTabs' | 'splitGroups' | 'floatingPages' | 'readingPaneTarget'> & {
  screens: HelmxZustandState['groupedUi']['screens']
  right: readonly RightStageFrame[]
  describe: (frames: readonly RightStageFrame[]) => TabStripItem[]
  labels: Record<'open' | 'right' | 'floating' | 'minimized' | 'reading' | 'split', string>
}

export function buildOpenSections(input: OpenTasks, groups: readonly TabSwitcherGroup[]): TaskSection[] {
  const { workspaceTabs, splitGroups, screens, labels, describe } = input
  const tabs = workspaceTabs.strip.tabs
  const keyOf = (frame: RightStageFrame) => {
    const key = paneObjectKey(frame, screens)
    // Document keys already identify the work object. Independent pages need their route parameters.
    if (frame.kind === 'overview' || (frame.kind === 'screen' && key === screenBaseKey(frame.pluginId, frame.screenId))) {
      return formatRightFrameToken(frame, { includeScreenParams: true })
    }
    return key
  }
  // Only groups referenced by the current strip own visible tasks.
  const splitByTab = new Map<string, SplitGroup>()
  for (const { key } of tabs) {
    const owner = resolveWorkspaceTabTarget(workspaceTabs, key)
    const split = owner?.kind === 'group' && splitGroups[owner.groupId]
    if (split) splitByTab.set(key, split)
  }
  const inSplit = new Set([...splitByTab.values()].flatMap((split) => split.panes.map(({ target }) => keyOf(target))))
  const cards = new Map<string, TaskCardData>()
  const byObject = new Map<string, TaskCardData>()
  for (const tab of tabs) {
    const split = splitByTab.get(tab.key)
    const data = { ...tabFields(tab), key: tab.key, tabKey: tab.key }
    if (split) {
      const items = describe(split.panes.map((pane) => pane.target))
      const members = items.slice(0, 4).map((item) => ({
        title: item.label, detail: item.statusLabel ?? tabFields(item).detail, tone: item.statusTone,
      }))
      const status = resolveBackgroundTabsStatusLight([tab, ...items], '')
      cards.set(tab.key, card({
        ...data, members, source: labels.split, detail: items.map((item) => item.label).join(' · '),
        tone: status?.statusTone ?? tab.statusTone, status: status?.statusLabel ?? tab.statusLabel,
      }, items.flatMap((item) => [item.title ?? '', item.statusLabel ?? ''])))
      continue
    }
    const target = workspacePaneTarget(workspaceTabs, tab.key)
    const key = target && keyOf(target)
    if (key && (inSplit.has(key) || byObject.has(key))) continue
    const entry = card({ ...data, target }, [tab.title ?? ''])
    cards.set(tab.key, entry)
    if (key) byObject.set(key, entry)
  }

  const sections: TaskSection[] = []
  if (tabs.length >= 4) {
    for (const group of groups) {
      const grouped: TaskCardData[] = []
      for (const key of group.itemKeys) {
        const entry = cards.get(key)
        if (entry) grouped.push(entry)
        cards.delete(key)
      }
      if (grouped.length) sections.push({ key: `group:${group.id}`, label: group.label, group, cards: grouped })
    }
  }
  if (cards.size) sections.push({ key: 'open', label: labels.open, cards: [...cards.values()] })

  const append = (location: 'right' | 'floating' | 'minimized' | 'reading', frames: readonly RightStageFrame[]) => {
    if (!frames.length) return
    const label = labels[location]
    const extra: TaskCardData[] = []
    const items = describe(frames)
    frames.forEach((target, index) => {
      const key = keyOf(target)
      if (inSplit.has(key)) return
      const previous = byObject.get(key)
      if (previous) {
        const sources = previous.source?.split(' · ') ?? []
        if (!sources.includes(label)) {
          previous.source = [...sources, label].join(' · ')
          previous.search += ` ${label.toLowerCase()}`
        }
        return
      }
      const item = items[index]!
      const entry = card({ ...tabFields(item), key: `${location}:${key}`, target, source: label }, [item.title ?? ''])
      extra.push(entry)
      byObject.set(key, entry)
    })
    if (extra.length) sections.push({ key: location, label, cards: extra })
  }
  append('right', input.right)
  const floating: RightStageFrame[] = []
  const minimized: RightStageFrame[] = []
  for (const page of input.floatingPages) {
    if (page.mode === 'minimized') minimized.push(page.target)
    else floating.push(page.target)
  }
  append('floating', floating)
  append('minimized', minimized)
  if (input.readingPaneTarget && input.readingPaneTarget.kind !== 'group') append('reading', [input.readingPaneTarget])
  return sections
}

export function useTaskSections(
  scope: 'activity' | 'open',
  activityItems: readonly OmniboxItem[],
  groups: readonly TabSwitcherGroup[],
): TaskSection[] {
  const activity = useGlobalActivity()
  const workspaceTabs = useWorkspaceTabs()
  const splitGroups = useHelmxSelector((state) => state.splitGroups)
  const floatingPages = useHelmxSelector((state) => state.floatingPages)
  const readingPaneTarget = useHelmxSelector((state) => state.readingPaneTarget)
  const rightStage = useRightStage()
  const primary = usePrimaryTarget()
  const conversations = useConversations()
  const { snapshot } = useConversationBackgroundSlice()
  const groupedUi = useGroupedUi()
  const rightMeta = useRightTabMeta()
  const { metadata } = usePaneHost()
  const { locale, t } = useWebLocale()
  return useMemo(() => {
    if (scope === 'activity') return buildActivitySections(activityItems, activity.groups)
    const primaryConversationId = primary.kind === 'conversation' ? primary.conversationId : undefined
    const screens = groupedUi.screens
    const zh = locale === 'zh-CN'
    return buildOpenSections({
      workspaceTabs, splitGroups, floatingPages, readingPaneTarget, screens,
      right: rightStage.tabs.map((frame) => scopedRightPaneTarget(frame, primaryConversationId)),
      labels: {
        open: paneLabel(locale, 'openTabs'), right: paneLabel(locale, 'rightTabs'),
        floating: zh ? '浮窗' : 'Floating', minimized: zh ? '最小化' : 'Minimized',
        reading: zh ? '阅读中' : 'Reading', split: zh ? '分屏组' : 'Split group',
      },
      describe: (tabs) => buildRightStageTabStripItems({
        rightStage: { ...rightStage, tabs }, conversations, groupedUi, primaryConversationId, locale, t,
        background: snapshot.byConversation,
        dynamicMetaByKey: new Map(tabs.flatMap((frame) => {
          const key = rightStageFrameKey(frame)
          const meta = metadata.get(paneObjectKey(frame, screens)) ?? rightMeta.get(key)
          return meta ? [[key, meta] as const] : []
        })),
      }),
    }, groups)
  }, [
    scope, activityItems, activity.groups, workspaceTabs, splitGroups, floatingPages, readingPaneTarget, rightStage,
    primary, conversations, snapshot, groupedUi, rightMeta, metadata, locale, t, groups,
  ])
}
