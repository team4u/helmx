/**
 * Bilingual display copy dictionary for `builtin:btw` overlay (en / zh-CN).
 * Zero Emoji; concise engineering language (Fast Refresh friendly).
 */
import {
  DEFAULT_HELMX_LOCALE,
  formatDurationMs,
  resolveLocalizedText,
  type HelmxLocale,
  type LocalizedText,
} from '@helmx/ui'
import type { BtwSessionSnapshot, BtwStatus, BtwToolCallStatus } from './types.ts'

const isZh = (locale: HelmxLocale): boolean => locale === 'zh-CN'

export const BTW_COPY = {
  regionAria: { en: 'Quick side question (/btw)', 'zh-CN': '旁路快问浮层 (/btw)' },
  badgeLabel: { en: '/btw', 'zh-CN': '/btw' },
  ephemeralTag: { en: 'Not added to history', 'zh-CN': '不入主对话历史' },
  cacheTag: { en: 'Cache hit', 'zh-CN': '前缀缓存' },
  inputPlaceholder: {
    en: 'Ask a quick side question (not saved to conversation)…',
    'zh-CN': '输入临时旁路提问（不写入当前对话历史）…',
  },
  inputAria: { en: 'Quick side question input', 'zh-CN': '旁路快问输入框' },
  submitBtn: { en: 'Ask', 'zh-CN': '提问' },
  stopBtn: { en: 'Stop', 'zh-CN': '停止' },
  askAnotherLabel: { en: 'Ask follow-up', 'zh-CN': '再问一次' },
  dismissLabel: { en: 'Dismiss overlay', 'zh-CN': '关闭浮层' },
  copyLabel: { en: 'Copy answer', 'zh-CN': '复制回答' },
  toolsToggleShow: { en: 'Tools', 'zh-CN': '工具调用' },
  emptyAnswer: { en: 'No response text returned.', 'zh-CN': '未返回文本回答。' },
  thinkingLabel: { en: 'Answering in temporary fork…', 'zh-CN': '正在临时分叉中回答…' },
  escHint: { en: 'Esc to dismiss', 'zh-CN': 'Esc 关闭' },

  statusWorking: { en: 'Thinking', 'zh-CN': '思考中' },
  statusCompleted: { en: 'Answered', 'zh-CN': '已回答' },
  statusAborted: { en: 'Stopped', 'zh-CN': '已停止' },
  statusTimeout: { en: 'Timed out', 'zh-CN': '已超时' },
  statusError: { en: 'Failed', 'zh-CN': '失败' },

  toolRunning: { en: 'Running', 'zh-CN': '运行中' },
  toolDone: { en: 'Done', 'zh-CN': '完成' },
  toolError: { en: 'Error', 'zh-CN': '失败' },
} as const satisfies Record<string, LocalizedText>

export function btwStatusText(
  status: BtwStatus,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  switch (status) {
    case 'working':
      return resolveLocalizedText(BTW_COPY.statusWorking, locale)
    case 'completed':
      return resolveLocalizedText(BTW_COPY.statusCompleted, locale)
    case 'aborted':
      return resolveLocalizedText(BTW_COPY.statusAborted, locale)
    case 'timeout':
      return resolveLocalizedText(BTW_COPY.statusTimeout, locale)
    case 'error':
      return resolveLocalizedText(BTW_COPY.statusError, locale)
  }
}

export function btwToolStatusText(
  status: BtwToolCallStatus,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  switch (status) {
    case 'running':
      return resolveLocalizedText(BTW_COPY.toolRunning, locale)
    case 'done':
      return resolveLocalizedText(BTW_COPY.toolDone, locale)
    case 'error':
      return resolveLocalizedText(BTW_COPY.toolError, locale)
  }
}

export function btwToolsCountLabel(
  count: number,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  return isZh(locale) ? `工具 ${count}` : `${count} tool${count === 1 ? '' : 's'}`
}

export function btwMetaSummary(
  snapshot: BtwSessionSnapshot,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string | undefined {
  const parts: string[] = []
  if (snapshot.durationMs !== undefined) {
    parts.push(formatDurationMs(snapshot.durationMs))
  }
  const usage = snapshot.usage
  if (usage !== undefined) {
    const tokenParts: string[] = []
    if (usage.input !== undefined && usage.input > 0) tokenParts.push(`in ${usage.input}`)
    if (usage.cacheRead !== undefined && usage.cacheRead > 0) tokenParts.push(`cached ${usage.cacheRead}`)
    if (usage.output !== undefined && usage.output > 0) tokenParts.push(`out ${usage.output}`)
    if (tokenParts.length > 0) parts.push(tokenParts.join(' · '))
  }
  if (parts.length === 0) return undefined
  void locale
  return parts.join(' · ')
}

export function btwActionFailedNotice(
  verb: 'ask' | 'stop' | 'dismiss',
  message: string,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const zh = isZh(locale)
  if (verb === 'ask') return zh ? `发送 /btw 失败：${message}` : `Failed to ask /btw: ${message}`
  if (verb === 'stop') return zh ? `停止 /btw 失败：${message}` : `Failed to stop /btw: ${message}`
  return zh ? `关闭 /btw 失败：${message}` : `Failed to dismiss /btw: ${message}`
}
