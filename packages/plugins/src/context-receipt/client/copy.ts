/** Bilingual (en + zh-CN) UI copy dictionary and label formatters for builtin:context-receipt (zero Emoji). */
import type { LocalizedText } from '@helmx/ui'
import type { ContextReceiptChangeReason, ContextReceiptOutcome, ContextReceiptResetReason, ContextReceiptSectionDiff } from '../contracts.js'
import { formatCompactTokens, formatReceiptDurationMs } from './models.js'

export const CONTEXT_RECEIPT_COPY = {
  popoverTitle: { en: 'Context', 'zh-CN': '上下文' },
  close: { en: 'Close context details', 'zh-CN': '关闭上下文详情' },
  compactingStatus: { en: 'Compacting…', 'zh-CN': '精简中…' },
  windowHeading: { en: 'Current window', 'zh-CN': '当前窗口' },
  windowCompactingHint: { en: 'Compacting context in progress…', 'zh-CN': '正在精简上下文…' },
  windowUnknownAfterCompaction: { en: 'No new reply since last compaction; usage pending.', 'zh-CN': '最近一次精简后尚无新回复，用量待统计。' },
  windowUnknownNoWindow: { en: 'Model context window unknown.', 'zh-CN': '模型上下文窗口未知。' },
  noReceiptTitle: { en: 'No request receipt yet', 'zh-CN': '暂无本轮请求回执' },
  noReceiptDescription: { en: 'Send a message to record context breakdown and cache hit metrics.', 'zh-CN': '新发一轮请求后记录上下文构成与缓存命中回执。' },
  statusStable: { en: 'Cache prefix stable', 'zh-CN': '前缀稳定' },
  statusDrifted: { en: 'Cache prefix drifted', 'zh-CN': '前缀变化' },
  statusReset: { en: 'Baseline reset', 'zh-CN': '基线重置' },
  cacheHitLabel: { en: 'Cache hit', 'zh-CN': '缓存命中' },
  measuredPromptLabel: { en: 'Prompt', 'zh-CN': '输入' },
  measuredOutputLabel: { en: 'Output', 'zh-CN': '输出' },
  estimatedPromptLabel: { en: 'Estimated prompt', 'zh-CN': '预估输入' },
  usageUnreported: { en: 'Usage not reported by provider', 'zh-CN': '供应商未上报实测用量' },
  outcomePending: { en: 'In flight', 'zh-CN': '请求中' },
  outcomeError: { en: 'Failed', 'zh-CN': '失败' },
  outcomeAborted: { en: 'Aborted', 'zh-CN': '已中止' },
  outcomeDeferred: { en: 'Deferred', 'zh-CN': '已挂起' },
  compositionHeading: { en: 'Composition', 'zh-CN': '构成占比' },
  bucketBaseSystem: { en: 'System', 'zh-CN': '系统' },
  bucketSections: { en: 'Sections', 'zh-CN': '分段' },
  bucketTools: { en: 'Tools', 'zh-CN': '工具' },
  bucketHistory: { en: 'History', 'zh-CN': '历史' },
  prefixDigest: { en: 'Prefix SHA-256', 'zh-CN': '前缀摘要' },
  anomaliesHeading: { en: 'Changed / warnings', 'zh-CN': '告警与变更分段' },
  noSections: { en: 'No active prompt sections.', 'zh-CN': '当前无生效分段。' },
  removedSectionsLabel: { en: 'Removed sections:', 'zh-CN': '已移除分段：' },
  addedToolsLabel: { en: 'Added tools:', 'zh-CN': '新增工具：' },
  removedToolsLabel: { en: 'Removed tools:', 'zh-CN': '移除工具：' },
  historyHeading: { en: 'Recent', 'zh-CN': '最近' },
  historyLoading: { en: 'Loading history...', 'zh-CN': '加载历史记录…' },
  sectionWarnBadge: { en: 'warn', 'zh-CN': '告警' },
} as const satisfies Record<string, LocalizedText>

export const OUTCOME_COPY: Readonly<Record<Exclude<ContextReceiptOutcome, 'ok'>, { readonly en: string; readonly 'zh-CN': string }>> = {
  pending: CONTEXT_RECEIPT_COPY.outcomePending,
  error: CONTEXT_RECEIPT_COPY.outcomeError,
  aborted: CONTEXT_RECEIPT_COPY.outcomeAborted,
  deferred: CONTEXT_RECEIPT_COPY.outcomeDeferred,
}

export const RESET_REASON_COPY: Readonly<Record<ContextReceiptResetReason, LocalizedText>> = {
  initial: { en: 'First observed request in this conversation.', 'zh-CN': '当前会话首次记录的模型请求。' },
  model_changed: { en: 'Baseline reset due to model change.', 'zh-CN': '因切换模型重置对比基线。' },
  context_boundary: { en: 'Baseline reset after reset, compaction, or rewind.', 'zh-CN': '因新起对话、压缩或回溯重置对比基线。' },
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

export interface ContextPillAriaParams {
  readonly displayText: string; readonly isCompacting: boolean; readonly cacheHitPercent?: string
  readonly seq?: number; readonly drifted?: boolean; readonly warnCount?: number; readonly outcome?: ContextReceiptOutcome
}

export function contextPillAriaLabel(p: ContextPillAriaParams): LocalizedText {
  if (p.isCompacting) return { en: 'Context: compacting…', 'zh-CN': '上下文：正在精简…' }
  const en = [`Context ${p.displayText}`]
  const zh = [`上下文 ${p.displayText}`]
  const add = (e: string, z: string) => { en.push(e); zh.push(z) }
  if (p.seq !== undefined) add(`request #${p.seq}`, `第 ${p.seq} 次请求`)
  if (p.cacheHitPercent !== undefined) add(`cache hit ${p.cacheHitPercent}`, `缓存命中 ${p.cacheHitPercent}`)
  if (p.drifted) add('cache prefix drifted', '前缀变化')
  if (p.warnCount !== undefined && p.warnCount > 0) add(`${p.warnCount} warn sections`, `${p.warnCount} 项分段告警`)
  if (p.outcome !== undefined && p.outcome !== 'pending' && p.outcome !== 'ok') add(OUTCOME_COPY[p.outcome].en.toLowerCase(), OUTCOME_COPY[p.outcome]['zh-CN'])
  return { en: en.join(', '), 'zh-CN': zh.join('，') }
}

export const contextReceiptSubtitle = (model: string, seq: number, attempt: number, durationMs?: number): string =>
  `${model} · #${seq}${attempt > 1 ? ` · try ${attempt}` : ''}${durationMs !== undefined ? ` · ${formatReceiptDurationMs(durationMs)}` : ''}`

export const requestLabel = (seq: number): LocalizedText => ({ en: `Request #${seq}`, 'zh-CN': `请求 #${seq}` })
export const measuredBreakdownMeta = (readTokens: number, writeTokens: number, uncachedTokens: number): LocalizedText => ({
  en: `read ${formatCompactTokens(readTokens)} / write ${formatCompactTokens(writeTokens)} / new ${formatCompactTokens(uncachedTokens)}`,
  'zh-CN': `读 ${formatCompactTokens(readTokens)} / 写 ${formatCompactTokens(writeTokens)} / 新输入 ${formatCompactTokens(uncachedTokens)}`,
})
export const detailsToggleLabel = (sectionCount: number, toolCount: number, expanded: boolean): LocalizedText =>
  expanded
    ? { en: 'Hide details', 'zh-CN': '收起明细' }
    : { en: `Show details (${sectionCount} sections · ${toolCount} tools)`, 'zh-CN': `查看明细（${sectionCount} 个分段 · ${toolCount} 个工具）` }
export const historyMessagesMeta = (count: number): LocalizedText => ({ en: `${count} msgs`, 'zh-CN': `${count} 条` })
export const warnSectionCountBadge = (count: number): LocalizedText => ({ en: `${count} warn`, 'zh-CN': `${count} 项告警` })
