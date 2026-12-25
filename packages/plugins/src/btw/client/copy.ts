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
  joinTitle: { en: 'Send to main conversation', 'zh-CN': '回灌到主对话' },
  joinDescription: { en: 'Select completed turns. Each question and answer will be sent in conversation order.', 'zh-CN': '勾选要发送的回合。问题和答复将按对话顺序一起发送。' },
  joinEmpty: { en: 'No completed turns yet.', 'zh-CN': '还没有完整的问答回合。' },
  joinExpand: { en: 'Show full answer', 'zh-CN': '展开完整答复' },
  joinCollapse: { en: 'Collapse', 'zh-CN': '收起' },
  joinNoText: { en: 'No question text', 'zh-CN': '无文字提问' },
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
  joinCardNoteLabel: { en: 'Note', 'zh-CN': '附注' },
  joinCardOpenSource: { en: 'Open side thread', 'zh-CN': '打开旁问会话' },
  stopLabel: { en: 'Stop side thread', 'zh-CN': '停止旁问' },
  dismissLabel: { en: 'Discard side thread', 'zh-CN': '销毁旁问' },
  readyHint: { en: 'Ready · click to view', 'zh-CN': '已就绪 · 点击查看' },
  statusWorking: { en: 'Running', 'zh-CN': '运行中' },
  statusBlocked: { en: 'Needs attention', 'zh-CN': '等待处理' },
  statusTimeout: { en: 'Timed out · send a message to continue', 'zh-CN': '已超时 · 发消息继续' },
  statusAborted: { en: 'Stopped · send a message to continue', 'zh-CN': '已停止 · 发消息继续' },
  statusReady: { en: 'Ready', 'zh-CN': '已就绪' },
  statusError: { en: 'Failed', 'zh-CN': '失败' },
} as const satisfies Record<string, LocalizedText>

export const resolveBtwCopy = (text: LocalizedText, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  resolveLocalizedText(text, locale)

export function btwTrayOpenAria(question: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  const clean = question.replace(/\s+/g, ' ').trim()
  return locale === 'zh-CN' ? (clean ? `打开旁问：${clean}` : '打开临时旁问') : (clean ? `Open side thread: ${clean}` : 'Open temporary side thread')
}

export const btwJoinSelectedCountLabel = (count: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  locale === 'zh-CN' ? `${count} 轮` : `${count} ${count === 1 ? 'turn' : 'turns'}`

export const btwTurnLabel = (n: number, locale: HelmxLocale): string => locale === 'zh-CN' ? `第 ${n} 轮` : `Turn ${n}`

export type BtwActionVerb = 'ask' | 'stop' | 'dismiss' | 'keep' | 'turns' | 'join'

const ACTION_FAIL_PREFIX: Readonly<Record<BtwActionVerb, LocalizedText>> = {
  ask: { en: 'Failed to start /btw: ', 'zh-CN': '发起 /btw 旁问失败：' },
  stop: { en: 'Failed to stop /btw: ', 'zh-CN': '停止 /btw 旁问失败：' },
  keep: { en: 'Failed to save /btw as chat: ', 'zh-CN': '保存旁问为对话失败：' },
  dismiss: { en: 'Failed to discard /btw: ', 'zh-CN': '销毁 /btw 旁问失败：' },
  turns: { en: 'Could not load turns: ', 'zh-CN': '无法读取旁问回合：' },
  join: { en: 'Failed to send /btw to main chat: ', 'zh-CN': '回灌 /btw 至主对话失败：' },
}

export const btwActionFailedNotice = (verb: BtwActionVerb, message: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  `${resolveLocalizedText(ACTION_FAIL_PREFIX[verb], locale)}${message}`
