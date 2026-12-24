import type { ResolvedTarget } from '../lib/types.js'
import { createContext } from 'react'
import { resolveLocalizedText, type HelmxLocale } from '@helmx/protocol/browser'
import { activeRightStageFrame, annotateRightStageFrame, provisionalRightStageFrame, rightStageFrameKey, type RightStageFrame, type RightStageScreenCatalog, type RightStageState } from '../lib/right-stage-model.js'
import { resolveWorkspaceTabTarget, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

export interface PaneActions {
  create: (targets: readonly RightStageFrame[]) => void
  pick: (initial: readonly RightStageFrame[], groupId?: string, replacePaneId?: string) => void
  canFloat: boolean
  float: (target: RightStageFrame, mini?: boolean) => void
  canMini: (target: RightStageFrame) => boolean
  add: (groupId: string, target: RightStageFrame) => void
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
  chooseTabs: { en: 'Tile multiple tabs…', 'zh-CN': '多选标签平铺…' },
  add: { en: 'Add panes…', 'zh-CN': '添加分屏内容…' },
  addTo: { en: 'Add to', 'zh-CN': '添加到' },
  replace: { en: 'Replace pane', 'zh-CN': '替换分屏内容' },
  confirm: { en: 'Confirm selection', 'zh-CN': '确认选择' },
  selected: { en: 'Selected for tiling', 'zh-CN': '已选中用于平铺' },
  tile: { en: 'Tile panes', 'zh-CN': '平铺分屏' },
  convert: { en: 'Convert split to a group', 'zh-CN': '将当前双屏转为组' },
  tileActivity: { en: 'Tile active tasks', 'zh-CN': '平铺活动任务' },
  float: { en: 'Open in floating window', 'zh-CN': '在浮窗中打开' },
  mini: { en: 'Open in live mini window', 'zh-CN': '在实时小窗中打开' },
  search: { en: 'Search panes', 'zh-CN': '搜索分屏内容' },
  empty: { en: 'No matching panes', 'zh-CN': '没有匹配的分屏内容' },
  openTabs: { en: 'Open tabs', 'zh-CN': '已打开的标签' },
  rightTabs: { en: 'Open right-side tabs', 'zh-CN': '已打开的右侧标签' },
  activity: { en: 'Activity', 'zh-CN': '活动' },
  conversations: { en: 'Conversations', 'zh-CN': '会话' },
  pages: { en: 'Plugin pages', 'zh-CN': '插件页面' },
  showMore: { en: 'Show more', 'zh-CN': '显示更多' },
} as const

export const paneLabel = (locale: HelmxLocale, key: keyof typeof PANE_LABELS): string => resolveLocalizedText(PANE_LABELS[key], locale)
