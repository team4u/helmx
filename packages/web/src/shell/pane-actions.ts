import type { WorkspaceGroup } from '../lib/split-group-model.js'
import type { ResolvedTarget } from '../lib/types.js'
import { createContext } from 'react'
import { resolveLocalizedText, type HelmxLocale } from '@helmx/protocol/browser'
import { activeRightStageFrame, annotateRightStageFrame, provisionalRightStageFrame, rightStageFrameKey, type RightStageFrame, type RightStageScreenCatalog, type RightStageState } from '../lib/right-stage-model.js'
import { resolveWorkspaceTabTarget, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

export type GroupMode = WorkspaceGroup['mode']

export interface PaneActions {
  rename: (id: string) => void
  move: (keys: readonly string[], mode: GroupMode) => void
  join: (target: RightStageFrame, tabKey?: string) => void
  selectTabs: (initial: readonly RightStageFrame[], mode: GroupMode) => void
  create: (targets: readonly RightStageFrame[]) => void
  pick: (initial: readonly RightStageFrame[], groupId?: string, replacePaneId?: string) => void
  canFloat: boolean
  float: (target: RightStageFrame, groupId?: string) => void
  add: (groupId: string, target: RightStageFrame, ...more: RightStageFrame[]) => void
  groups: readonly { id: string; title: string }[]
}

export const PaneActionsContext = createContext<PaneActions | null>(null)

export function isPaneTarget(target: RightStageFrame | ResolvedTarget): target is Extract<RightStageFrame, { kind: 'conversation' | 'screen' | 'file' | 'artifact' | 'workbench' }> {
  return target.kind === 'conversation' || target.kind === 'screen' || target.kind === 'file' || target.kind === 'artifact'
    || (target.kind === 'workbench' && target.conversationId !== undefined)
}

export const isPaneGroupTab = (key: string): boolean => key.startsWith('group:')

export function workspacePaneTarget(workspace: WorkspaceTabsControllerState, key: string): RightStageFrame | undefined {
  if (isPaneGroupTab(key)) return undefined
  const target = resolveWorkspaceTabTarget(workspace, key)
  return target && isPaneTarget(target) ? target : undefined
}

export function scopedRightPaneTarget(frame: RightStageFrame, conversationId?: number): RightStageFrame {
  return frame.kind === 'workbench' && frame.conversationId === undefined && conversationId !== undefined
    ? { ...frame, conversationId }
    : frame
}

export function paneFrameIdentity(frame: RightStageFrame, screens: RightStageScreenCatalog): RightStageFrame {
  // Activity items can deep-link into different tasks on the same plugin screen.
  return provisionalRightStageFrame(annotateRightStageFrame(frame, screens))
}

export function uniquePaneTargets(targets: readonly (RightStageFrame | ResolvedTarget)[], screens: RightStageScreenCatalog): RightStageFrame[] {
  const byKey = new Map<string, RightStageFrame>()
  for (const target of targets) {
    if (!isPaneTarget(target)) continue
    const frame = paneFrameIdentity(target, screens)
    const key = rightStageFrameKey(frame)
    if (!byKey.has(key)) byKey.set(key, frame)
  }
  return [...byKey.values()]
}

export function splitPaneTargets(
  workspace: WorkspaceTabsControllerState,
  rightStage: RightStageState,
  screens: RightStageScreenCatalog,
  workbenchConversationId?: number,
): RightStageFrame[] {
  const primary = workspacePaneTarget(workspace, workspace.strip.activeKey)
  const right = activeRightStageFrame(rightStage)
  if (!primary || !right) return []
  return uniquePaneTargets([primary, scopedRightPaneTarget(right, workbenchConversationId)], screens)
}

const PANE_LABELS = {
  choose: { en: 'Choose panes to tile…', 'zh-CN': '选择要平铺的内容…' },
  group: { en: 'Group', 'zh-CN': '编组' },
  join: { en: 'Add to tab group…', 'zh-CN': '加入标签组…' },
  newGroup: { en: 'New tab group…', 'zh-CN': '新建标签组…' },
  noMatches: { en: 'No matching groups', 'zh-CN': '没有匹配的标签组' },
  transfer: { en: 'Move to another group…', 'zh-CN': '移到其他标签组…' },
  moveTabs: { en: 'Selected workspace tabs will move into the group.', 'zh-CN': '选中的工作区标签将移入组内。' },
  moveTile: { en: 'Tile with other tabs…', 'zh-CN': '与其他标签平铺…' },
  rename: { en: 'Rename group', 'zh-CN': '重命名标签组' },
  dissolve: { en: 'Ungroup', 'zh-CN': '解散标签组' },
  closeGroup: { en: 'Close tab group', 'zh-CN': '关闭标签组' },
  cantDissolve: { en: 'Some members require a group', 'zh-CN': '部分成员需要在组内打开' },
  chooseTabs: { en: 'Tile multiple tabs…', 'zh-CN': '多选标签平铺…' },
  add: { en: 'Add members…', 'zh-CN': '添加成员…' },
  addTo: { en: 'Add to', 'zh-CN': '添加到' },
  replace: { en: 'Replace pane', 'zh-CN': '替换成员' },
  confirm: { en: 'Confirm selection', 'zh-CN': '确认选择' },
  selected: { en: 'Selected', 'zh-CN': '已选择' },
  tile: { en: 'Tile', 'zh-CN': '平铺' },
  convert: { en: 'Convert to tiled tab group', 'zh-CN': '转为平铺标签组' },
  tileActivity: { en: 'Tile active tasks', 'zh-CN': '平铺活动任务' },
  restoreTab: { en: 'Return to tab bar', 'zh-CN': '放回标签栏' },
  float: { en: 'Open in floating window', 'zh-CN': '在悬浮窗中打开' },
  search: { en: 'Search panes', 'zh-CN': '搜索成员' },
  empty: { en: 'No matching members', 'zh-CN': '没有匹配的成员' },
  openTabs: { en: 'Open tabs', 'zh-CN': '已打开的标签' },
  rightTabs: { en: 'Open right-side tabs', 'zh-CN': '已打开的右侧标签' },
  activity: { en: 'Activity', 'zh-CN': '活动' },
  conversations: { en: 'Conversations', 'zh-CN': '会话' },
  pages: { en: 'Plugin pages', 'zh-CN': '插件页面' },
  showMore: { en: 'Show more', 'zh-CN': '显示更多' },
} as const

export const paneLabel = (locale: HelmxLocale, key: keyof typeof PANE_LABELS): string => resolveLocalizedText(PANE_LABELS[key], locale)
