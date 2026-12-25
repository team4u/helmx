import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'

const SHELL_COPY = {
  viewLabel: { en: 'OpenUI', 'zh-CN': 'OpenUI' },
  viewSource: { en: 'View source', 'zh-CN': '查看源码' },
  copySource: { en: 'Copy source', 'zh-CN': '复制源码' },
  copied: { en: 'Source copied', 'zh-CN': '已复制源码' },
  copyFailed: { en: 'Could not copy source', 'zh-CN': '无法复制源码' },
  interrupted: { en: 'Generation stopped before the card was complete', 'zh-CN': '生成已中断，卡片未完成' },
  fullscreen: { en: 'Fullscreen', 'zh-CN': '全屏' },
  pinnedBadge: { en: 'Pinned', 'zh-CN': '已固定' },
  pinToWorkbench: { en: 'Pin to workbench', 'zh-CN': '固定到工作台' },
  unpinFromWorkbench: { en: 'Unpin from workbench', 'zh-CN': '从工作台取消固定' },
  cardActions: { en: 'More card actions', 'zh-CN': '更多卡片操作' },
  expandCard: { en: 'Show full card', 'zh-CN': '展开卡片' },
  collapseCard: { en: 'Collapse card', 'zh-CN': '折叠卡片' },
  sourceDialogTitle: { en: 'OpenUI source', 'zh-CN': 'OpenUI 源码' },
  refresh: { en: 'Refresh data', 'zh-CN': '刷新数据' },
  refreshing: { en: 'Refreshing', 'zh-CN': '刷新中' },
  pinInvalid: { en: 'Fix the OpenUI errors before saving.', 'zh-CN': '请修正 OpenUI 错误后再保存。' },
  pinSecret: { en: 'Remove credentials from the source and title before saving.', 'zh-CN': '请先从源码和标题中移除凭据。' },
  pinTooLarge: { en: 'The card exceeds the workbench storage limit.', 'zh-CN': '卡片超出工作台存储上限。' },
  pinnedEmptyTitle: { en: 'No pinned cards', 'zh-CN': '暂无固定卡片' },
  pinnedEmptyHint: { en: 'Choose “Pin to workbench” from a card’s menu in this conversation.', 'zh-CN': '在本会话的卡片菜单中选择「固定到工作台」。' },
  pinnedOpen: { en: 'Open', 'zh-CN': '查看' },
  pinnedRename: { en: 'Rename', 'zh-CN': '重命名' },
  pinnedName: { en: 'Card name', 'zh-CN': '卡片名称' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
  save: { en: 'Save', 'zh-CN': '保存' },
  pinnedDelete: { en: 'Delete', 'zh-CN': '删除' },
  pinnedDeleteConfirmTitle: { en: 'Delete pinned card?', 'zh-CN': '删除固定卡片？' },
  pinnedDeleteConfirmDescription: { en: '“{title}” will be removed from this workbench. The original message will remain.', 'zh-CN': '将从工作台移除「{title}」，保留会话中的原始消息。' },
  pinnedParamsCount: { en: '{count} params', 'zh-CN': '{count} 个参数' },
  pinnedNoParams: { en: 'No parameters', 'zh-CN': '无参数' },
  pinnedSavedAt: { en: 'Pinned {time}', 'zh-CN': '固定于 {time}' },
  pinnedOverview: { en: 'Pinned cards', 'zh-CN': '固定卡片' },
  pinnedClose: { en: 'Back to list', 'zh-CN': '返回列表' },
  pinnedEditParams: { en: 'Edit parameters', 'zh-CN': '修改参数' },
  pinnedSaveParams: { en: 'Save parameters', 'zh-CN': '保存参数' },
  pinnedNoEdits: { en: 'Change a value on the card first, then return here to save it.', 'zh-CN': '先在卡片里修改参数，再回到这里保存。' },
  pinnedParamsHint: { en: 'Saving reloads the card with these values. Credentials cannot be saved.', 'zh-CN': '保存后将按这些参数重新加载卡片。请勿填写凭据。' },
  pinnedReadOnlyHint: { en: 'Actions run only when you click.', 'zh-CN': '仅在点击后执行操作。' },
  pinnedConversationScope: { en: 'Only in this conversation', 'zh-CN': '仅限本会话' },
} satisfies Record<string, LocalizedText>

export const shellTr = (locale: HelmxLocale, key: keyof typeof SHELL_COPY, vars?: Record<string, string | number>): string => {
  let text = resolveLocalizedText(SHELL_COPY[key], locale)
  if (vars) for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, () => String(v))
  return text
}
