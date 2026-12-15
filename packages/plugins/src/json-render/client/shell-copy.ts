/**
 * Display copy for the builtin:json-render card shell (toolbar / source dialog / fold) and the
 * pinned-card workspace. Kept separate from `../copy.ts` (primitive copy owned by other contributors).
 */
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'

type ShellCopyKey =
  | 'viewSource' | 'copyData' | 'fullscreen' | 'pinToWorkbench' | 'unpinFromWorkbench'
  | 'cardActions' | 'expandCard' | 'collapseCard' | 'collapsedSummary' | 'sourceDialogTitle'
  | 'readOnlyBadge' | 'pinnedBadge' | 'jsonCopied'
  | 'refresh' | 'refreshing' | 'unknownReason' | 'invalidSpecTitle' | 'viewLabel'
  | 'pinnedEmptyTitle' | 'pinnedEmptyHint' | 'pinnedOpen' | 'pinnedDelete'
  | 'pinnedDeleteConfirmTitle' | 'pinnedDeleteConfirmDescription' | 'pinnedParamsCount' | 'pinnedNoParams'
  | 'pinnedSavedAt' | 'pinnedReopen' | 'pinnedOverview' | 'pinnedClose' | 'pinnedSaveParams' | 'pinnedParamsTitle'
  | 'pinnedParamsHint' | 'pinnedReadOnlyHint' | 'pinnedConversationScope'

const SHELL_COPY: Record<ShellCopyKey, LocalizedText> = {
  viewSource: { en: 'View source', 'zh-CN': '查看源码' },
  copyData: { en: 'Copy data', 'zh-CN': '复制数据' },
  fullscreen: { en: 'Fullscreen', 'zh-CN': '全屏' },
  pinToWorkbench: { en: 'Pin to workbench', 'zh-CN': '固定到工作台' },
  unpinFromWorkbench: { en: 'Unpin from workbench', 'zh-CN': '从工作台取消固定' },
  cardActions: { en: 'Card actions', 'zh-CN': '卡片操作' },
  expandCard: { en: 'Show full card', 'zh-CN': '展开卡片' },
  collapseCard: { en: 'Collapse card', 'zh-CN': '折叠卡片' },
  collapsedSummary: { en: 'Card folded (long content). Expand to view all.', 'zh-CN': '长卡片已折叠，展开查看全部。' },
  sourceDialogTitle: { en: 'Card source', 'zh-CN': '卡片源码' },
  refresh: { en: 'Refresh data', 'zh-CN': '刷新数据' },
  refreshing: { en: 'Refreshing', 'zh-CN': '刷新中' },
  unknownReason: { en: 'unknown reason', 'zh-CN': '未知原因' },
  invalidSpecTitle: { en: 'Invalid UI declaration', 'zh-CN': '界面声明无效' },
  viewLabel: { en: 'JSON card', 'zh-CN': 'JSON 卡片' },
  readOnlyBadge: { en: 'Preview', 'zh-CN': '仅预览' },
  pinnedBadge: { en: 'Pinned', 'zh-CN': '已固定' },
  jsonCopied: { en: 'JSON copied', 'zh-CN': 'JSON 已复制' },
  pinnedEmptyTitle: { en: 'No pinned cards', 'zh-CN': '暂无固定卡片' },
  pinnedEmptyHint: { en: 'Use "Pin to workbench" on a card in this conversation to keep it here for reopening.', 'zh-CN': '在本会话卡片上使用「固定到工作台」，即可在此保留并随时重开。' },
  pinnedOpen: { en: 'Open', 'zh-CN': '查看' },
  pinnedDelete: { en: 'Delete', 'zh-CN': '删除' },
  pinnedDeleteConfirmTitle: { en: 'Delete pinned card?', 'zh-CN': '删除固定卡片？' },
  pinnedDeleteConfirmDescription: { en: 'The card is removed from this workbench only. The original message in the conversation is unchanged.', 'zh-CN': '仅从工作台移除该卡片，会话中的原始消息不受影响。' },
  pinnedParamsCount: { en: '{count} params', 'zh-CN': '{count} 个参数' },
  pinnedNoParams: { en: 'No parameters', 'zh-CN': '无参数' },
  pinnedSavedAt: { en: 'Pinned', 'zh-CN': '固定于' },
  pinnedReopen: { en: 'Reopen card', 'zh-CN': '重开卡片' },
  pinnedOverview: { en: 'Pinned cards overview', 'zh-CN': '固定卡片总览' },
  pinnedClose: { en: 'Back to list', 'zh-CN': '返回列表' },
  pinnedSaveParams: { en: 'Save parameters', 'zh-CN': '保存参数' },
  pinnedParamsTitle: { en: 'Parameters', 'zh-CN': '参数' },
  pinnedParamsHint: { en: 'Parameters are bound to top-level state keys and applied when the card reopens. Secrets and action results are never saved.', 'zh-CN': '参数绑定到顶层状态键，在卡片重开时注入。机密信息与动作结果永不保存。' },
  pinnedReadOnlyHint: { en: 'Snapshot view. Nothing runs until you click.', 'zh-CN': '快照视图，不点击不执行任何动作。' },
  pinnedConversationScope: { en: 'Scoped to this conversation', 'zh-CN': '仅限本会话' },
}

export type ShellCopy = Readonly<Record<ShellCopyKey, string>>
export const shellCopy = (locale: HelmxLocale): ShellCopy => {
  const out = {} as Record<ShellCopyKey, string>
  for (const key of Object.keys(SHELL_COPY) as ShellCopyKey[]) out[key] = resolveLocalizedText(SHELL_COPY[key], locale)
  return out
}
export const shellTr = (locale: HelmxLocale, key: ShellCopyKey, vars?: Record<string, string | number>): string => {
  let text = resolveLocalizedText(SHELL_COPY[key], locale)
  if (vars) for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, String(v))
  return text
}
