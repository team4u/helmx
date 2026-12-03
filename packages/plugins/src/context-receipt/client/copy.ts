/** Bilingual (en + zh-CN) UI copy dictionary and label formatters for builtin:context-receipt (zero Emoji). */
import type { HelmxLocale, LocalizedText } from '@helmx/ui'
import type {
  ContextReceiptChangeReason,
  ContextReceiptOutcome,
  ContextReceiptResetReason,
  ContextReceiptSectionDiff,
} from '../contracts.js'
import { formatCompactTokens, formatReceiptDurationMs } from './models.js'

export const CONTEXT_RECEIPT_COPY = {
  popoverTitle: { en: 'Context Receipt', 'zh-CN': '上下文回执' },
  close: { en: 'Close context receipt', 'zh-CN': '关闭上下文回执' },
  statusStable: { en: 'Cache prefix stable', 'zh-CN': '前缀稳定' },
  statusDrifted: { en: 'Cache prefix drifted', 'zh-CN': '前缀变化' },
  statusReset: { en: 'Baseline reset', 'zh-CN': '基线重置' },
  measuredHeading: { en: 'Measured usage', 'zh-CN': '实测回执' },
  cacheHitLabel: { en: 'Cache hit', 'zh-CN': '缓存命中' },
  measuredPromptLabel: { en: 'Prompt', 'zh-CN': '实测输入' },
  measuredOutputLabel: { en: 'Output', 'zh-CN': '输出' },
  cacheReadShort: { en: 'read', 'zh-CN': '读' },
  cacheWriteShort: { en: 'write', 'zh-CN': '写' },
  uncachedShort: { en: 'new', 'zh-CN': '新输入' },
  usageUnreported: { en: 'Usage not reported by provider', 'zh-CN': '供应商未上报实测用量' },
  outcomePending: { en: 'In flight', 'zh-CN': '请求中' },
  outcomeError: { en: 'Failed', 'zh-CN': '失败' },
  outcomeAborted: { en: 'Aborted', 'zh-CN': '已中止' },
  outcomeDeferred: { en: 'Deferred', 'zh-CN': '已挂起' },
  pillFailedSuffix: { en: 'failed', 'zh-CN': '失败' },
  bucketBaseSystem: { en: 'Base system', 'zh-CN': '基础系统词' },
  bucketSections: { en: 'Sections', 'zh-CN': '提示分段' },
  bucketTools: { en: 'Tools', 'zh-CN': '工具声明' },
  bucketHistory: { en: 'History', 'zh-CN': '历史消息' },
  totalEstimated: { en: 'Total est.', 'zh-CN': '合计估算' },
  prefixDigest: { en: 'Prefix SHA-256', 'zh-CN': '前缀摘要' },
  sectionsHeading: { en: 'Prompt sections', 'zh-CN': '系统分段' },
  noSections: { en: 'No active prompt sections.', 'zh-CN': '当前无生效分段。' },
  removedSectionsLabel: { en: 'Removed sections:', 'zh-CN': '已移除分段：' },
  addedToolsLabel: { en: 'Added tools:', 'zh-CN': '新增工具：' },
  removedToolsLabel: { en: 'Removed tools:', 'zh-CN': '移除工具：' },
  historyHeading: { en: 'Recent requests', 'zh-CN': '最近请求' },
  historyLoading: { en: 'Loading history...', 'zh-CN': '加载历史记录…' },
  sectionWarnBadge: { en: 'warn', 'zh-CN': '告警' },
  pillDriftedSuffix: { en: 'drifted', 'zh-CN': '前缀变化' },
} as const satisfies Record<string, LocalizedText>

export const OUTCOME_COPY: Readonly<Record<Exclude<ContextReceiptOutcome, 'ok'>, LocalizedText>> = {
  pending: CONTEXT_RECEIPT_COPY.outcomePending,
  error: CONTEXT_RECEIPT_COPY.outcomeError,
  aborted: CONTEXT_RECEIPT_COPY.outcomeAborted,
  deferred: CONTEXT_RECEIPT_COPY.outcomeDeferred,
}

export const RESET_REASON_COPY: Readonly<Record<ContextReceiptResetReason, LocalizedText>> = {
  initial: {
    en: 'First observed request in this conversation.',
    'zh-CN': '当前会话首次记录的模型请求。',
  },
  model_changed: {
    en: 'Baseline reset due to model change.',
    'zh-CN': '因切换模型重置对比基线。',
  },
  context_boundary: {
    en: 'Baseline reset after reset, compaction, or rewind.',
    'zh-CN': '因新起对话、压缩或回溯重置对比基线。',
  },
}

export const CHANGE_REASON_COPY: Readonly<Record<ContextReceiptChangeReason, LocalizedText>> = {
  base_system: { en: 'Base system changed', 'zh-CN': '基础系统词变化' },
  sections_changed: { en: 'Section text changed', 'zh-CN': '分段内容变化' },
  sections_added: { en: 'Sections added', 'zh-CN': '新增分段' },
  sections_removed: { en: 'Sections removed', 'zh-CN': '移除分段' },
  sections_reordered: { en: 'Sections reordered', 'zh-CN': '分段顺序变化' },
  tools_changed: { en: 'Tools changed', 'zh-CN': '工具声明变化' },
}

export const SECTION_DIFF_COPY: Readonly<Record<Exclude<ContextReceiptSectionDiff, 'unchanged'>, LocalizedText>> = {
  added: { en: 'added', 'zh-CN': '新增' },
  changed: { en: 'changed', 'zh-CN': '变化' },
  reordered: { en: 'reordered', 'zh-CN': '重排' },
}

export function contextReceiptTriggerAriaLabel(
  locale: HelmxLocale,
  seq: number,
  compactTokens: string,
  measured?: { promptTokens: string; cacheHitPercent: string },
): LocalizedText {
  void locale
  if (measured !== undefined) {
    return {
      en: `Context receipt for request #${seq}, ${measured.promptTokens} prompt tokens, ${measured.cacheHitPercent} cache hit`,
      'zh-CN': `第 ${seq} 次请求上下文回执，实测 ${measured.promptTokens} prompt tokens，缓存命中 ${measured.cacheHitPercent}`,
    }
  }
  return {
    en: `Context receipt for request #${seq}, ~${compactTokens} estimated tokens`,
    'zh-CN': `第 ${seq} 次请求上下文回执，约 ${compactTokens} 估算 tokens`,
  }
}

export function contextReceiptSubtitle(
  model: string,
  seq: number,
  attempt: number,
  durationMs?: number,
): string {
  const attemptSuffix = attempt > 1 ? ` · try ${attempt}` : ''
  const durationSuffix = durationMs !== undefined ? ` · ${formatReceiptDurationMs(durationMs)}` : ''
  return `${model} · #${seq}${attemptSuffix}${durationSuffix}`
}

export function measuredBreakdownMeta(
  readTokens: number,
  writeTokens: number,
  uncachedTokens: number,
): LocalizedText {
  const read = formatCompactTokens(readTokens)
  const write = formatCompactTokens(writeTokens)
  const uncached = formatCompactTokens(uncachedTokens)
  return {
    en: `read ${read} / write ${write} / new ${uncached}`,
    'zh-CN': `读 ${read} / 写 ${write} / 新输入 ${uncached}`,
  }
}

export function toolsToggleLabel(count: number, expanded: boolean): LocalizedText {
  if (expanded) {
    return {
      en: `Hide ${count} delivered tools`,
      'zh-CN': `收起 ${count} 个下发工具`,
    }
  }
  return {
    en: `Show ${count} delivered tools`,
    'zh-CN': `查看 ${count} 个下发工具`,
  }
}

export function historyMessagesMeta(count: number): LocalizedText {
  return {
    en: `${count} msgs`,
    'zh-CN': `${count} 条`,
  }
}

export function warnSectionCountBadge(count: number): LocalizedText {
  return {
    en: `${count} warn`,
    'zh-CN': `${count} 项告警`,
  }
}
