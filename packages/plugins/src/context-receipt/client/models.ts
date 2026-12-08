/** Self-contained client models, safe parsers, formatters, usage resolver, and section sorters for builtin:context-receipt. */
import type { ConversationContextUsage } from '@helmx/protocol/browser'
import type {
  ContextReceiptBaselineStatus,
  ContextReceiptChangeReason,
  ContextReceiptHistoryResult,
  ContextReceiptMeasuredUsage,
  ContextReceiptOutcome,
  ContextReceiptRecord,
  ContextReceiptResetReason,
  ContextReceiptSection,
  ContextReceiptSectionDiff,
  ContextReceiptSessionDoc,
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

const reqNum = (r: Record<string, unknown>, k: string, min = 0): number | null =>
  isNonNeg(r[k]) && r[k] >= min ? r[k] : null
const reqStr = (r: Record<string, unknown>, k: string): string | null => (typeof r[k] === 'string' ? r[k] : null)

export function parseMeasuredUsage(raw: unknown): ContextReceiptMeasuredUsage | null {
  if (!isPlainRecord(raw)) return null
  const inputTokens = reqNum(raw, 'inputTokens')
  const cacheReadTokens = reqNum(raw, 'cacheReadTokens')
  const cacheWriteTokens = reqNum(raw, 'cacheWriteTokens')
  const promptTokens = reqNum(raw, 'promptTokens', 1)
  const outputTokens = reqNum(raw, 'outputTokens')
  const cacheHitRate = raw['cacheHitRate']
  if (
    inputTokens === null ||
    cacheReadTokens === null ||
    cacheWriteTokens === null ||
    promptTokens === null ||
    outputTokens === null ||
    typeof cacheHitRate !== 'number' ||
    !Number.isFinite(cacheHitRate) ||
    cacheHitRate < 0 ||
    cacheHitRate > 1
  ) {
    return null
  }
  return { inputTokens, cacheReadTokens, cacheWriteTokens, promptTokens, outputTokens, cacheHitRate }
}

export function parseReceiptSection(raw: unknown): ContextReceiptSection | null {
  if (!isPlainRecord(raw)) return null
  const id = reqStr(raw, 'id')
  const chars = reqNum(raw, 'chars')
  const estimatedTokens = reqNum(raw, 'estimatedTokens')
  const sha256 = reqStr(raw, 'sha256')
  const diff = raw['diff']
  if (id === null || chars === null || estimatedTokens === null || sha256 === null || typeof diff !== 'string' || !SECTION_DIFFS.has(diff)) {
    return null
  }
  return {
    id,
    chars,
    estimatedTokens,
    sha256,
    diff: diff as ContextReceiptSectionDiff,
    ...(raw['tone'] === 'warn' ? { tone: 'warn' as const } : {}),
  }
}

export function parseReceiptRecord(raw: unknown): ContextReceiptRecord | null {
  if (!isPlainRecord(raw)) return null
  const baselineStatus = raw['baselineStatus']
  const outcome = raw['outcome']
  if (
    typeof baselineStatus !== 'string' ||
    !BASELINE_STATUSES.has(baselineStatus) ||
    typeof outcome !== 'string' ||
    !OUTCOMES.has(outcome)
  ) {
    return null
  }
  const reqPos = ['seq', 'conversationId', 'taskId', 'attempt'] as const
  const reqNonNeg = [
    'boundaryEpoch',
    'at',
    'baseSystemChars',
    'baseSystemEstimatedTokens',
    'sectionsChars',
    'sectionsEstimatedTokens',
    'toolCount',
    'toolsChars',
    'toolsEstimatedTokens',
    'historyMessageCount',
    'historyChars',
    'historyEstimatedTokens',
    'totalEstimatedTokens',
    'warnCount',
  ] as const
  const reqStrs = ['model', 'baseSystemSha256', 'sectionsSha256', 'toolsSha256', 'prefixSha256'] as const
  const reqStrArrs = ['toolNames', 'changedReasons', 'removedSectionIds', 'addedToolNames', 'removedToolNames'] as const
  if (
    reqPos.some((k) => reqNum(raw, k, 1) === null) ||
    reqNonNeg.some((k) => reqNum(raw, k) === null) ||
    reqStrs.some((k) => reqStr(raw, k) === null) ||
    reqStrArrs.some((k) => !isStrArr(raw[k])) ||
    typeof raw['prefixChanged'] !== 'boolean' ||
    !Array.isArray(raw['sections'])
  ) {
    return null
  }

  if (raw['durationMs'] !== undefined && !isNonNeg(raw['durationMs'])) return null
  const measuredUsage = raw['measuredUsage'] !== undefined ? parseMeasuredUsage(raw['measuredUsage']) : undefined
  if (raw['measuredUsage'] !== undefined && measuredUsage === null) return null
  if (raw['estimatedTokensDelta'] !== undefined && !isSignedInt(raw['estimatedTokensDelta'])) return null
  if (raw['promptTokensDelta'] !== undefined && !isSignedInt(raw['promptTokensDelta'])) return null
  if (raw['errorMessage'] !== undefined && typeof raw['errorMessage'] !== 'string') return null

  const sections: ContextReceiptSection[] = []
  for (const item of raw['sections']) {
    const parsed = parseReceiptSection(item)
    if (!parsed) return null
    sections.push(parsed)
  }

  const resetReason =
    typeof raw['resetReason'] === 'string' && RESET_REASONS.has(raw['resetReason'])
      ? (raw['resetReason'] as ContextReceiptResetReason)
      : undefined
  const errorMessage =
    typeof raw['errorMessage'] === 'string' && raw['errorMessage'].length > 0 ? raw['errorMessage'] : undefined

  return {
    seq: raw['seq'] as number,
    conversationId: raw['conversationId'] as number,
    taskId: raw['taskId'] as number,
    attempt: raw['attempt'] as number,
    model: raw['model'] as string,
    boundaryEpoch: raw['boundaryEpoch'] as number,
    at: raw['at'] as number,
    outcome: outcome as ContextReceiptOutcome,
    ...(raw['durationMs'] !== undefined ? { durationMs: raw['durationMs'] as number } : {}),
    baseSystemChars: raw['baseSystemChars'] as number,
    baseSystemEstimatedTokens: raw['baseSystemEstimatedTokens'] as number,
    baseSystemSha256: raw['baseSystemSha256'] as string,
    sections,
    sectionsChars: raw['sectionsChars'] as number,
    sectionsEstimatedTokens: raw['sectionsEstimatedTokens'] as number,
    sectionsSha256: raw['sectionsSha256'] as string,
    toolCount: raw['toolCount'] as number,
    toolNames: raw['toolNames'] as string[],
    toolsChars: raw['toolsChars'] as number,
    toolsEstimatedTokens: raw['toolsEstimatedTokens'] as number,
    toolsSha256: raw['toolsSha256'] as string,
    prefixSha256: raw['prefixSha256'] as string,
    historyMessageCount: raw['historyMessageCount'] as number,
    historyChars: raw['historyChars'] as number,
    historyEstimatedTokens: raw['historyEstimatedTokens'] as number,
    totalEstimatedTokens: raw['totalEstimatedTokens'] as number,
    ...(raw['estimatedTokensDelta'] !== undefined ? { estimatedTokensDelta: raw['estimatedTokensDelta'] as number } : {}),
    ...(measuredUsage !== undefined && measuredUsage !== null ? { measuredUsage } : {}),
    ...(raw['promptTokensDelta'] !== undefined ? { promptTokensDelta: raw['promptTokensDelta'] as number } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    baselineStatus: baselineStatus as ContextReceiptBaselineStatus,
    prefixChanged: raw['prefixChanged'] as boolean,
    ...(resetReason !== undefined ? { resetReason } : {}),
    changedReasons: raw['changedReasons'] as ContextReceiptChangeReason[],
    removedSectionIds: raw['removedSectionIds'] as string[],
    addedToolNames: raw['addedToolNames'] as string[],
    removedToolNames: raw['removedToolNames'] as string[],
    warnCount: raw['warnCount'] as number,
  }
}

export function parseReceiptSessionDoc(raw: unknown): ContextReceiptSessionDoc | null {
  if (!isPlainRecord(raw)) return null
  const latest = parseReceiptRecord(raw['latest'])
  if (!latest || !isNonNeg(raw['historyCount'])) return null
  return { latest, historyCount: raw['historyCount'] }
}

export function parseReceiptHistoryResult(raw: unknown): ContextReceiptHistoryResult | null {
  if (!isPlainRecord(raw) || !isNonNeg(raw['conversationId']) || !Array.isArray(raw['receipts']) || !isNonNeg(raw['totalStored'])) {
    return null
  }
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
  if (value < 100_000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return `${Math.round(value / 1000)}k`
}

export const formatChars = formatCompactTokens

export function formatCacheHitPercent(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0%'
  if (rate >= 1) return '100%'
  const pct = Math.min(99.9, Math.max(0.1, Math.round(rate * 1000) / 10))
  return `${pct.toFixed(1)}%`
}

export function hasObservedCacheActivity(receipts: ReadonlyArray<ContextReceiptRecord>): boolean {
  return receipts.some(
    (r) => r.measuredUsage !== undefined && (r.measuredUsage.cacheReadTokens > 0 || r.measuredUsage.cacheWriteTokens > 0),
  )
}

export function formatSignedTokenDelta(delta: number): string {
  if (!Number.isFinite(delta) || delta === 0) return '0'
  return `${delta > 0 ? '+' : '\u2212'}${formatCompactTokens(Math.abs(delta))}`
}

export function formatReceiptDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`
  const wholeSec = Math.round(ms / 1000)
  const mins = Math.floor(wholeSec / 60)
  const secs = wholeSec % 60
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`
}

export function shortHash(sha256: string): string {
  return sha256.slice(0, 8)
}

const sectionSortPriority = (s: ContextReceiptSection): number => (s.tone === 'warn' ? 0 : s.diff !== 'unchanged' ? 1 : 2)

export function sortSectionsForDisplay(sections: ReadonlyArray<ContextReceiptSection>): ContextReceiptSection[] {
  return [...sections].sort((a, b) => {
    const prioDiff = sectionSortPriority(a) - sectionSortPriority(b)
    if (prioDiff !== 0) return prioDiff
    if (b.chars !== a.chars) return b.chars - a.chars
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

export const errorTextOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export type ContextUsageTone = 'default' | 'warn' | 'high'

export interface ContextUsageDisplay {
  readonly text: string
  readonly tone: ContextUsageTone
  readonly isCompacting: boolean
  readonly isEstimatedFallback: boolean
  readonly percent?: number
  readonly usedLabel?: string
  readonly windowLabel?: string
}

export interface ContextBucketShares {
  readonly baseSystem: number
  readonly sections: number
  readonly tools: number
  readonly history: number
}

/** Match the pi footer token tiers (<1k raw, <10k one-decimal k, <1M rounded k, <10M one-decimal M, then rounded M). */
export function formatContextTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count < 1000) return String(Math.round(count))
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  return `${Math.round(count / 1_000_000)}M`
}

const toneForPercent = (percent: number): ContextUsageTone => (percent > 90 ? 'high' : percent > 70 ? 'warn' : 'default')

function buildTokenDisplay(
  tokens: number,
  knownWindow: number | undefined,
  windowLabel: string | undefined,
  opts: { prefix: string; isEstimatedFallback: boolean; allowTone: boolean },
): ContextUsageDisplay {
  const usedLabel = `${opts.prefix}${formatContextTokens(tokens)}`
  if (knownWindow !== undefined && windowLabel !== undefined) {
    const percent = (tokens / knownWindow) * 100
    return {
      text: `${opts.prefix}${percent.toFixed(1)}%/${windowLabel}`,
      tone: opts.allowTone ? toneForPercent(percent) : 'default',
      isCompacting: false,
      isEstimatedFallback: opts.isEstimatedFallback,
      percent,
      usedLabel,
      windowLabel,
    }
  }
  return { text: usedLabel, tone: 'default', isCompacting: false, isEstimatedFallback: opts.isEstimatedFallback, usedLabel }
}

/**
 * Resolve the leftmost composer pill label and capacity tone from kernel
 * `conversation.contextUsage`, falling back to an active `receipt` record only
 * while the first turn has not yet settled a kernel usage count.
 */
export function resolveContextUsageDisplay(
  usage: ConversationContextUsage | undefined,
  latest: ContextReceiptRecord | null,
  compactingText: string,
): ContextUsageDisplay | null {
  const knownWindow =
    usage?.contextWindow !== undefined && Number.isFinite(usage.contextWindow) && usage.contextWindow > 0
      ? usage.contextWindow
      : undefined
  const windowLabel = knownWindow !== undefined ? formatContextTokens(knownWindow) : undefined
  const withWindow = windowLabel !== undefined ? { windowLabel } : {}

  if (usage?.compacting === true) {
    return { text: compactingText, tone: 'default', isCompacting: true, isEstimatedFallback: false, ...withWindow }
  }
  if (usage?.tokens === null) {
    return { text: windowLabel !== undefined ? `?/${windowLabel}` : '?', tone: 'default', isCompacting: false, isEstimatedFallback: false, ...withWindow }
  }
  if (usage !== undefined && typeof usage.tokens === 'number' && Number.isFinite(usage.tokens) && usage.tokens > 0) {
    return buildTokenDisplay(usage.tokens, knownWindow, windowLabel, { prefix: '', isEstimatedFallback: false, allowTone: true })
  }
  // First-turn in-flight fallback before the kernel publishes a positive contextUsage count
  if (latest !== null) {
    const isMeasured = latest.measuredUsage !== undefined
    const tokens = isMeasured ? latest.measuredUsage!.promptTokens : latest.totalEstimatedTokens
    return buildTokenDisplay(tokens, knownWindow, windowLabel, {
      prefix: isMeasured ? '' : '~',
      isEstimatedFallback: !isMeasured,
      allowTone: isMeasured,
    })
  }
  return null
}

/** Allocate integer bucket percentages summing cleanly to 100 via largest remainder. */
export function computeBucketShares(record: ContextReceiptRecord): ContextBucketShares {
  const parts = [
    Math.max(0, record.baseSystemEstimatedTokens),
    Math.max(0, record.sectionsEstimatedTokens),
    Math.max(0, record.toolsEstimatedTokens),
    Math.max(0, record.historyEstimatedTokens),
  ] as const
  const sum = parts[0] + parts[1] + parts[2] + parts[3]
  if (!Number.isFinite(sum) || sum <= 0) return { baseSystem: 0, sections: 0, tools: 0, history: 0 }
  const exact = parts.map((v) => (v / sum) * 100)
  const floors = exact.map((v) => Math.floor(v))
  let remainder = 100 - (floors[0]! + floors[1]! + floors[2]! + floors[3]!)
  const order = [0, 1, 2, 3].sort((a, b) => exact[b]! - floors[b]! - (exact[a]! - floors[a]!))
  for (let i = 0; i < order.length && remainder > 0; i++) {
    const idx = order[i]!
    floors[idx] = (floors[idx] ?? 0) + 1
    remainder -= 1
  }
  return { baseSystem: floors[0]!, sections: floors[1]!, tools: floors[2]!, history: floors[3]! }
}
