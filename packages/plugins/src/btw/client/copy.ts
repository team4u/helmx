/** Bilingual display copy dictionary for `builtin:btw` (en / zh-CN; zero Emoji, Fast Refresh friendly). */
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'

export const BTW_COPY = {
  trayRegionAria: { en: 'Temporary side thread (/btw)', 'zh-CN': '临时问 (/btw)' },
  trayTitle: { en: 'Quick question', 'zh-CN': '临时问' },
  sessionStripAria: { en: 'Temporary side thread controls', 'zh-CN': '临时问控制条' },
  sessionTempHint: { en: 'Temporary side thread · not added to main chat', 'zh-CN': '临时问 · 不记入主对话' },
  sessionCrossProfileHint: { en: 'Cross-profile assist · not added to main chat', 'zh-CN': '临时问 · 跨角色 · 不记入主对话' },
  sessionReadOnlyHint: { en: 'Read-only side thread · inherits Plan Mode', 'zh-CN': '临时问 · 只读 · 继承计划模式' },
  keepBtn: { en: 'Save as chat', 'zh-CN': '保存为对话' },
  dismissBtn: { en: 'Discard', 'zh-CN': '销毁' },
  joinBtn: { en: 'Bring back', 'zh-CN': '带回' },
  joinTitle: { en: 'Bring back to main conversation', 'zh-CN': '带回主对话' },
  joinDescription: { en: 'Selected questions and answers will be sent to the main conversation in order for a follow-up.', 'zh-CN': '所选问答会按顺序发给主对话，由主对话继续处理。' },
  joinEmpty: { en: 'No completed turns yet.', 'zh-CN': '还没有完整的问答回合。' },
  joinExpand: { en: 'Show full answer', 'zh-CN': '展开完整答复' },
  joinCollapse: { en: 'Collapse', 'zh-CN': '收起' },
  joinNoText: { en: 'No question text', 'zh-CN': '无文字提问' },
  joinNotePlaceholder: { en: 'Optional note for main conversation…', 'zh-CN': '可选附注（将置顶发给主对话）…' },
  joinNoteAria: { en: 'Optional note for main conversation', 'zh-CN': '带回主对话的可选附注' },
  joinDismissAfter: { en: 'Discard side thread after sending', 'zh-CN': '带回后销毁临时问' },
  joinCancelBtn: { en: 'Cancel', 'zh-CN': '取消' },
  joinSubmitBtn: { en: 'Bring back', 'zh-CN': '带回' },
  joinSentNotice: { en: 'Selected turns sent to the main conversation.', 'zh-CN': '已将所选问答带回主对话。' },
  joinCardTitle: { en: 'Peer assist', 'zh-CN': '带回的临时问' },
  joinCardKvFrom: { en: 'From profile', 'zh-CN': '来源角色' },
  joinCardKvSource: { en: 'Side thread', 'zh-CN': '来源临时问' },
  joinCardNoteLabel: { en: 'Note', 'zh-CN': '附注' },
  joinCardOpenSource: { en: 'Preview side thread', 'zh-CN': '预览临时问会话' },
  stopLabel: { en: 'Stop side thread', 'zh-CN': '停止临时问' },
  dismissLabel: { en: 'Discard side thread', 'zh-CN': '销毁临时问' },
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
  return locale === 'zh-CN' ? (clean ? `打开临时问：${clean}` : '打开临时问') : (clean ? `Open side thread: ${clean}` : 'Open temporary side thread')
}

export const btwJoinSelectedCountLabel = (count: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  locale === 'zh-CN' ? `${count} 轮` : `${count} ${count === 1 ? 'turn' : 'turns'}`

export const btwTurnLabel = (n: number, locale: HelmxLocale): string => locale === 'zh-CN' ? `第 ${n} 轮` : `Turn ${n}`

export type BtwActionVerb = 'ask' | 'stop' | 'dismiss' | 'keep' | 'turns' | 'join'

const ACTION_FAIL_PREFIX: Readonly<Record<BtwActionVerb, LocalizedText>> = {
  ask: { en: 'Failed to start /btw: ', 'zh-CN': '发起 /btw 临时问失败：' },
  stop: { en: 'Failed to stop /btw: ', 'zh-CN': '停止 /btw 临时问失败：' },
  keep: { en: 'Failed to save /btw as chat: ', 'zh-CN': '保存临时问为对话失败：' },
  dismiss: { en: 'Failed to discard /btw: ', 'zh-CN': '销毁 /btw 临时问失败：' },
  turns: { en: 'Could not load turns: ', 'zh-CN': '无法读取临时问回合：' },
  join: { en: 'Failed to send /btw to main chat: ', 'zh-CN': '带回临时问失败：' },
}

export const btwActionFailedNotice = (verb: BtwActionVerb, message: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  `${resolveLocalizedText(ACTION_FAIL_PREFIX[verb], locale)}${message}`
