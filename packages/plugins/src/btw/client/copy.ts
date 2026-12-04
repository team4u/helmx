/**
 * Bilingual display copy dictionary for `builtin:btw` (en / zh-CN).
 * Zero Emoji; concise Quiet Surface engineering language (Fast Refresh friendly).
 */
import {
  DEFAULT_HELMX_LOCALE,
  resolveLocalizedText,
  type HelmxLocale,
  type LocalizedText,
} from '@helmx/ui'

const isZh = (locale: HelmxLocale): boolean => locale === 'zh-CN'

export const BTW_COPY = {
  trayRegionAria: { en: 'Temporary side thread (/btw)', 'zh-CN': '临时旁问 (/btw)' },
  trayTitle: { en: 'BTW', 'zh-CN': '旁问' },
  sessionStripAria: { en: 'Temporary side thread controls', 'zh-CN': '临时旁问控制条' },
  sessionTempHint: {
    en: 'Temporary side thread · not added to main chat',
    'zh-CN': '临时旁问 · 不记入主对话',
  },
  sessionReadOnlyHint: {
    en: 'Read-only side thread · inherits Plan Mode',
    'zh-CN': '只读旁问 · 继承计划模式',
  },
  keepBtn: { en: 'Save as chat', 'zh-CN': '保存为对话' },
  dismissBtn: { en: 'Discard', 'zh-CN': '销毁' },
  stopLabel: { en: 'Stop side thread', 'zh-CN': '停止旁问' },
  dismissLabel: { en: 'Discard side thread', 'zh-CN': '销毁旁问' },
  readyHint: { en: 'Ready · click to view', 'zh-CN': '已就绪 · 点击查看' },
  draftPreservedHint: {
    en: 'Type /btw <question> in an empty input to start a side thread',
    'zh-CN': '当前输入框有草稿；清空后输入 /btw <问题> 即可发起旁问',
  },
  statusWorking: { en: 'Running', 'zh-CN': '运行中' },
  statusBlocked: { en: 'Needs attention', 'zh-CN': '等待处理' },
  statusReady: { en: 'Ready', 'zh-CN': '已就绪' },
  statusError: { en: 'Failed', 'zh-CN': '失败' },
} as const satisfies Record<string, LocalizedText>

export function resolveBtwCopy(
  text: LocalizedText,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  return resolveLocalizedText(text, locale)
}

export function btwTrayOpenAria(
  question: string,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const clean = question.replace(/\s+/g, ' ').trim()
  if (isZh(locale)) {
    return clean !== '' ? `打开旁问：${clean}` : '打开临时旁问'
  }
  return clean !== '' ? `Open side thread: ${clean}` : 'Open temporary side thread'
}

export function btwActionFailedNotice(
  verb: 'ask' | 'stop' | 'dismiss' | 'keep',
  message: string,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const zh = isZh(locale)
  if (verb === 'ask') return zh ? `发起 /btw 旁问失败：${message}` : `Failed to start /btw: ${message}`
  if (verb === 'stop') return zh ? `停止 /btw 旁问失败：${message}` : `Failed to stop /btw: ${message}`
  if (verb === 'keep') return zh ? `保存旁问为对话失败：${message}` : `Failed to save /btw as chat: ${message}`
  return zh ? `销毁 /btw 旁问失败：${message}` : `Failed to discard /btw: ${message}`
}
