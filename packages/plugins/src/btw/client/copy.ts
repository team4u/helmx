/** Bilingual display copy dictionary for `builtin:btw` (en / zh-CN; zero Emoji, Fast Refresh friendly). */
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'

export const BTW_COPY = {
  trayRegionAria: { en: 'Temporary side thread (/btw)', 'zh-CN': '临时旁问 (/btw)' },
  trayTitle: { en: 'BTW', 'zh-CN': '旁问' },
  sessionStripAria: { en: 'Temporary side thread controls', 'zh-CN': '临时旁问控制条' },
  sessionTempHint: { en: 'Temporary side thread · not added to main chat', 'zh-CN': '临时旁问 · 不记入主对话' },
  sessionCrossProfileHint: { en: 'Cross-profile assist · not added to main chat', 'zh-CN': '跨角色旁问 · 不记入主对话' },
  sessionReadOnlyHint: { en: 'Read-only side thread · inherits Plan Mode', 'zh-CN': '只读旁问 · 继承计划模式' },
  keepBtn: { en: 'Save as chat', 'zh-CN': '保存为对话' },
  dismissBtn: { en: 'Discard', 'zh-CN': '销毁' },
  joinBtn: { en: 'Send to main', 'zh-CN': '回灌主对话' },
  joinPopoverTitle: { en: 'Send to main conversation', 'zh-CN': '回灌到主对话' },
  joinPopoverSubtitle: {
    en: 'Uncheck points you want to omit, or add a brief note.',
    'zh-CN': '取消勾选不需要的要点，或补充一句说明后发回主对话。',
  },
  joinPopoverPlainSubtitle: {
    en: 'Delivers the latest settled reply back to the main conversation.',
    'zh-CN': '将最近一条已完成的旁问回复发送回主对话。',
  },
  joinChecklistHeading: { en: 'Points to include', 'zh-CN': '包含要点' },
  joinSelectNoneHint: { en: 'Select at least one point to send.', 'zh-CN': '请至少勾选一条要点。' },
  joinNotePlaceholder: { en: 'Optional note for main conversation…', 'zh-CN': '可选附注（将置顶发给主对话）…' },
  joinNoteAria: { en: 'Optional note for main conversation', 'zh-CN': '回灌主对话的可选附注' },
  joinDismissAfter: { en: 'Discard side thread after sending', 'zh-CN': '回灌后销毁旁问' },
  joinCancelBtn: { en: 'Cancel', 'zh-CN': '取消' },
  joinSubmitBtn: { en: 'Send', 'zh-CN': '发送' },
  joinSentNotice: { en: 'Sent peer assist report to main conversation.', 'zh-CN': '已将旁问结论回灌至主对话。' },
  joinCardTitle: { en: 'Peer assist', 'zh-CN': '旁问回灌' },
  joinCardDelivered: { en: 'Delivered', 'zh-CN': '已投递' },
  joinCardKvFrom: { en: 'From profile', 'zh-CN': '来源角色' },
  joinCardKvSource: { en: 'Side thread', 'zh-CN': '来源旁问' },
  joinCardKvQuestion: { en: 'Question', 'zh-CN': '提问' },
  joinCardNoteLabel: { en: 'Note', 'zh-CN': '附注' },
  joinCardSelectedLabel: { en: 'Selected points', 'zh-CN': '精选要点' },
  joinCardOpenSource: { en: 'Open side thread', 'zh-CN': '打开旁问会话' },
  stopLabel: { en: 'Stop side thread', 'zh-CN': '停止旁问' },
  dismissLabel: { en: 'Discard side thread', 'zh-CN': '销毁旁问' },
  readyHint: { en: 'Ready · click to view', 'zh-CN': '已就绪 · 点击查看' },
  statusWorking: { en: 'Running', 'zh-CN': '运行中' },
  statusBlocked: { en: 'Needs attention', 'zh-CN': '等待处理' },
  statusReady: { en: 'Ready', 'zh-CN': '已就绪' },
  statusError: { en: 'Failed', 'zh-CN': '失败' },
} as const satisfies Record<string, LocalizedText>

export const resolveBtwCopy = (text: LocalizedText, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  resolveLocalizedText(text, locale)

export function btwTrayOpenAria(question: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  const clean = question.replace(/\s+/g, ' ').trim()
  return locale === 'zh-CN'
    ? clean !== '' ? `打开旁问：${clean}` : '打开临时旁问'
    : clean !== '' ? `Open side thread: ${clean}` : 'Open temporary side thread'
}

export function btwJoinSelectedCountLabel(count: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return locale === 'zh-CN' ? `${count} 条要点` : `${count} ${count === 1 ? 'point' : 'points'}`
}

export function btwJoinToggleAria(fromProfileId: string | undefined, open: boolean, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  const subject = fromProfileId ? `@${fromProfileId}` : resolveLocalizedText(BTW_COPY.joinCardTitle, locale)
  if (locale === 'zh-CN') return open ? `收起旁问回灌 · ${subject}` : `展开旁问回灌 · ${subject}`
  return open ? `Collapse peer assist from ${subject}` : `Expand peer assist from ${subject}`
}

export type BtwActionVerb = 'ask' | 'stop' | 'dismiss' | 'keep' | 'join'

const ACTION_FAIL_PREFIX: Readonly<Record<BtwActionVerb, LocalizedText>> = {
  ask: { en: 'Failed to start /btw: ', 'zh-CN': '发起 /btw 旁问失败：' },
  stop: { en: 'Failed to stop /btw: ', 'zh-CN': '停止 /btw 旁问失败：' },
  keep: { en: 'Failed to save /btw as chat: ', 'zh-CN': '保存旁问为对话失败：' },
  dismiss: { en: 'Failed to discard /btw: ', 'zh-CN': '销毁 /btw 旁问失败：' },
  join: { en: 'Failed to send /btw to main chat: ', 'zh-CN': '回灌 /btw 至主对话失败：' },
}

export function btwActionFailedNotice(
  verb: BtwActionVerb,
  message: string,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  return `${resolveLocalizedText(ACTION_FAIL_PREFIX[verb], locale)}${message}`
}
