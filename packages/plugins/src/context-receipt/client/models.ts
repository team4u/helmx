/** Self-contained client models, safe parsers, formatters, usage resolver, and section sorters for builtin:context-receipt. */
import type { ConversationContextUsage } from '@helmx/protocol/browser'
import type {
  ContextReceiptBaselineStatus, ContextReceiptChangeReason, ContextReceiptHistoryResult,
  ContextReceiptMeasuredUsage, ContextReceiptOutcome, ContextReceiptRecord,
  ContextReceiptResetReason, ContextReceiptSection, ContextReceiptSectionDiff, ContextReceiptSessionDoc,
} from '../contracts.js'

export const RECEIPT_DOC_NAME = 'receipt'

const SECTION_DIFFS = new Set<string>(['unchanged', 'added', 'changed', 'reordered'])
const OUTCOMES = new Set<string>(['pending', 'ok', 'error', 'aborted', 'deferred'])
const BASELINE_STATUSES = new Set<string>(['reset', 'stable', 'drifted'])
const RESET_REASONS = new Set<string>(['initial', 'model_changed', 'context_boundary'])

const isPlainRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isNonNeg = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const isSignedInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v)
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((item) => typeof item === 'string')

function pickKeys<K extends string, V>(raw: Record<string, unknown>, keys: readonly K[], read: (v: unknown) => V | null): Record<K, V> | null {
  const out = {} as Record<K, V>
  for (const k of keys) {
    const v = read(raw[k])
    if (v === null) return null
    out[k] = v
  }
  return out
}

const asNonNeg = (v: unknown): number | null => (isNonNeg(v) ? v : null)
const asPos = (v: unknown): number | null => (isNonNeg(v) && v >= 1 ? v : null)
const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const asStrArr = (v: unknown): string[] | null => (isStrArr(v) ? v : null)

export function parseMeasuredUsage(raw: unknown): ContextReceiptMeasuredUsage | null {
  if (!isPlainRecord(raw)) return null
  const nums = pickKeys(raw, ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'] as const, asNonNeg)
  const promptTokens = asPos(raw['promptTokens'])
  const cacheHitRate = raw['cacheHitRate']
  if (!nums || promptTokens === null || !isNonNeg(cacheHitRate) || cacheHitRate > 1) return null
  return { ...nums, promptTokens, cacheHitRate }
}

export function parseReceiptSection(raw: unknown): ContextReceiptSection | null {
  if (!isPlainRecord(raw)) return null
  const strs = pickKeys(raw, ['id', 'sha256'] as const, asStr)
  const nums = pickKeys(raw, ['chars', 'estimatedTokens'] as const, asNonNeg)
  const diff = raw['diff']
  if (!strs || !nums || typeof diff !== 'string' || !SECTION_DIFFS.has(diff)) return null
  return { ...strs, ...nums, diff: diff as ContextReceiptSectionDiff, ...(raw['tone'] === 'warn' ? { tone: 'warn' as const } : {}) }
}

const REQ_POS_KEYS = ['seq', 'conversationId', 'taskId', 'attempt'] as const
const REQ_NON_NEG_KEYS = [
  'boundaryEpoch', 'at', 'baseSystemChars', 'baseSystemEstimatedTokens', 'sectionsChars', 'sectionsEstimatedTokens',
  'toolCount', 'toolsChars', 'toolsEstimatedTokens', 'historyMessageCount', 'historyChars', 'historyEstimatedTokens',
  'totalEstimatedTokens', 'warnCount',
] as const
const REQ_STR_KEYS = ['model', 'baseSystemSha256', 'sectionsSha256', 'toolsSha256', 'prefixSha256'] as const
const REQ_STR_ARR_KEYS = ['toolNames', 'removedSectionIds', 'addedToolNames', 'removedToolNames'] as const

export function parseReceiptRecord(raw: unknown): ContextReceiptRecord | null {
  if (!isPlainRecord(raw)) return null
  const { baselineStatus, outcome, prefixChanged, durationMs, estimatedTokensDelta, promptTokensDelta, errorMessage: rawError, resetReason: rawReset } = raw
  if (
    typeof baselineStatus !== 'string' || !BASELINE_STATUSES.has(baselineStatus) ||
    typeof outcome !== 'string' || !OUTCOMES.has(outcome) ||
    typeof prefixChanged !== 'boolean' || !Array.isArray(raw['sections']) ||
    (durationMs !== undefined && !isNonNeg(durationMs)) ||
    (estimatedTokensDelta !== undefined && !isSignedInt(estimatedTokensDelta)) ||
    (promptTokensDelta !== undefined && !isSignedInt(promptTokensDelta)) ||
    (rawError !== undefined && typeof rawError !== 'string')
  ) return null

  const pos = pickKeys(raw, REQ_POS_KEYS, asPos)
  const nonNeg = pickKeys(raw, REQ_NON_NEG_KEYS, asNonNeg)
  const strs = pickKeys(raw, REQ_STR_KEYS, asStr)
  const strArrs = pickKeys(raw, REQ_STR_ARR_KEYS, asStrArr)
  const changedReasons = isStrArr(raw['changedReasons']) ? (raw['changedReasons'] as ContextReceiptChangeReason[]) : null
  if (!pos || !nonNeg || !strs || !strArrs || !changedReasons) return null

  const measuredUsage = raw['measuredUsage'] !== undefined ? parseMeasuredUsage(raw['measuredUsage']) : undefined
  if (raw['measuredUsage'] !== undefined && measuredUsage === null) return null

  const sections: ContextReceiptSection[] = []
  for (const item of raw['sections']) {
    const parsed = parseReceiptSection(item)
    if (!parsed) return null
    sections.push(parsed)
  }

  const resetReason = typeof rawReset === 'string' && RESET_REASONS.has(rawReset) ? (rawReset as ContextReceiptResetReason) : undefined
  return {
    ...pos, ...nonNeg, ...strs, ...strArrs, changedReasons,
    outcome: outcome as ContextReceiptOutcome, baselineStatus: baselineStatus as ContextReceiptBaselineStatus, prefixChanged, sections,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(estimatedTokensDelta !== undefined ? { estimatedTokensDelta } : {}),
    ...(measuredUsage ? { measuredUsage } : {}),
    ...(promptTokensDelta !== undefined ? { promptTokensDelta } : {}),
    ...(typeof rawError === 'string' && rawError.length > 0 ? { errorMessage: rawError } : {}),
    ...(resetReason !== undefined ? { resetReason } : {}),
  }
}

export function parseReceiptSessionDoc(raw: unknown): ContextReceiptSessionDoc | null {
  if (!isPlainRecord(raw)) return null
  const latest = parseReceiptRecord(raw['latest'])
  return latest && isNonNeg(raw['historyCount']) ? { latest, historyCount: raw['historyCount'] } : null
}

export function parseReceiptHistoryResult(raw: unknown): ContextReceiptHistoryResult | null {
  if (!isPlainRecord(raw) || !isNonNeg(raw['conversationId']) || !Array.isArray(raw['receipts']) || !isNonNeg(raw['totalStored'])) return null
  const receipts: ContextReceiptRecord[] = []
  for (const item of raw['receipts']) {
    const parsed = parseReceiptRecord(item)
    if (!parsed) return null
    receipts.push(parsed)
  }
  return { conversationId: raw['conversationId'], receipts, totalStored: raw['totalStored'] }
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 1000) return String(Math.round(value))
  return value < 100_000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k` : `${Math.round(value / 1000)}k`
}
export const formatChars = formatCompactTokens

export function formatCacheHitPercent(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0%'
  if (rate >= 1) return '100%'
  return `${Math.min(99.9, Math.max(0.1, Math.round(rate * 1000) / 10)).toFixed(1)}%`
}

export const hasObservedCacheActivity = (receipts: ReadonlyArray<ContextReceiptRecord>): boolean =>
  receipts.some((r) => r.measuredUsage !== undefined && (r.measuredUsage.cacheReadTokens > 0 || r.measuredUsage.cacheWriteTokens > 0))

export const formatSignedTokenDelta = (delta: number): string =>
  !Number.isFinite(delta) || delta === 0 ? '0' : `${delta > 0 ? '+' : '\u2212'}${formatCompactTokens(Math.abs(delta))}`

export function formatReceiptDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`
  const wholeSec = Math.round(ms / 1000)
  const mins = Math.floor(wholeSec / 60)
  const secs = wholeSec % 60
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`
}

export const shortHash = (sha256: string): string => sha256.slice(0, 8)
const sectionSortPriority = (s: ContextReceiptSection): number => (s.tone === 'warn' ? 0 : s.diff !== 'unchanged' ? 1 : 2)
export const sortSectionsForDisplay = (sections: ReadonlyArray<ContextReceiptSection>): ContextReceiptSection[] =>
  [...sections].sort((a, b) => sectionSortPriority(a) - sectionSortPriority(b) || b.chars - a.chars || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
export const errorTextOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export type ContextUsageTone = 'default' | 'warn' | 'high'
export interface ContextUsageDisplay {
  readonly text: string; readonly tone: ContextUsageTone; readonly isCompacting: boolean
  readonly isEstimatedFallback: boolean; readonly percent?: number; readonly usedLabel?: string; readonly windowLabel?: string
}
export interface ContextBucketShares { readonly baseSystem: number; readonly sections: number; readonly tools: number; readonly history: number }

export function formatContextTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count < 1000) return String(Math.round(count))
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`
  return count < 10_000_000 ? `${(count / 1_000_000).toFixed(1)}M` : `${Math.round(count / 1_000_000)}M`
}

const toneForPercent = (percent: number): ContextUsageTone => (percent > 90 ? 'high' : percent > 70 ? 'warn' : 'default')

function buildTokenDisplay(
  tokens: number, knownWindow: number | undefined, windowLabel: string | undefined,
  opts: { prefix: string; isEstimatedFallback: boolean; allowTone: boolean },
): ContextUsageDisplay {
  const usedLabel = `${opts.prefix}${formatContextTokens(tokens)}`
  if (knownWindow !== undefined && windowLabel !== undefined) {
    const percent = (tokens / knownWindow) * 100
    return {
      text: `${opts.prefix}${percent.toFixed(1)}%/${windowLabel}`,
      tone: opts.allowTone ? toneForPercent(percent) : 'default',
      isCompacting: false, isEstimatedFallback: opts.isEstimatedFallback, percent, usedLabel, windowLabel,
    }
  }
  return { text: usedLabel, tone: 'default', isCompacting: false, isEstimatedFallback: opts.isEstimatedFallback, usedLabel }
}

/**
 * Ordinary occupancy stays quiet: the pill collapses to an icon-only entry whose `aria-label` / `title`
 * still carries the reading and whose popover keeps every detail on demand. Only capacity tones
 * (`>70%` warn / `>90%` high), an in-progress compaction, or a drift / warn / failed receipt
 * surface the reading as text so near-limit and anomaly hints stay reliable.
 */
export const isQuietContextPill = (usage: ContextUsageDisplay, hasIssue: boolean): boolean =>
  usage.tone === 'default' && !usage.isCompacting && !hasIssue

export function resolveContextUsageDisplay(
  usage: ConversationContextUsage | undefined, latest: ContextReceiptRecord | null, compactingText: string,
): ContextUsageDisplay | null {
  const knownWindow = usage?.contextWindow !== undefined && Number.isFinite(usage.contextWindow) && usage.contextWindow > 0 ? usage.contextWindow : undefined
  const windowLabel = knownWindow !== undefined ? formatContextTokens(knownWindow) : undefined
  const withWindow = windowLabel !== undefined ? { windowLabel } : {}
  if (usage?.compacting === true) return { text: compactingText, tone: 'default', isCompacting: true, isEstimatedFallback: false, ...withWindow }
  if (usage?.tokens === null) return { text: windowLabel !== undefined ? `?/${windowLabel}` : '?', tone: 'default', isCompacting: false, isEstimatedFallback: false, ...withWindow }
  if (usage !== undefined && typeof usage.tokens === 'number' && Number.isFinite(usage.tokens) && usage.tokens > 0) {
    return buildTokenDisplay(usage.tokens, knownWindow, windowLabel, { prefix: '', isEstimatedFallback: false, allowTone: true })
  }
  if (latest !== null) {
    const isMeasured = latest.measuredUsage !== undefined
    const tokens = isMeasured ? latest.measuredUsage!.promptTokens : latest.totalEstimatedTokens
    return buildTokenDisplay(tokens, knownWindow, windowLabel, { prefix: isMeasured ? '' : '~', isEstimatedFallback: !isMeasured, allowTone: isMeasured })
  }
  return null
}

/** Allocate integer bucket percentages summing cleanly to 100 via largest remainder. */
export function computeBucketShares(record: ContextReceiptRecord): ContextBucketShares {
  const parts = [record.baseSystemEstimatedTokens, record.sectionsEstimatedTokens, record.toolsEstimatedTokens, record.historyEstimatedTokens].map((v) => Math.max(0, v))
  const sum = parts[0]! + parts[1]! + parts[2]! + parts[3]!
  if (!Number.isFinite(sum) || sum <= 0) return { baseSystem: 0, sections: 0, tools: 0, history: 0 }
  const exact = parts.map((v) => (v / sum) * 100)
  const floors = exact.map((v) => Math.floor(v))
  let remainder = 100 - (floors[0]! + floors[1]! + floors[2]! + floors[3]!)
  for (const idx of [0, 1, 2, 3].sort((a, b) => exact[b]! - floors[b]! - (exact[a]! - floors[a]!))) {
    if (remainder-- <= 0) break
    floors[idx] = (floors[idx] ?? 0) + 1
  }
  return { baseSystem: floors[0]!, sections: floors[1]!, tools: floors[2]!, history: floors[3]! }
}
