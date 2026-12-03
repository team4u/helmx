/** Self-contained client models, safe parsers, formatters, and section sorters for builtin:context-receipt. */
import type {
  ContextReceiptBaselineStatus,
  ContextReceiptChangeReason,
  ContextReceiptHistoryResult,
  ContextReceiptMeasuredUsage,
  ContextReceiptOutcome,
  ContextReceiptRecord,
  ContextReceiptSection,
  ContextReceiptSectionDiff,
  ContextReceiptSessionDoc,
} from '../contracts.js'

export const RECEIPT_DOC_NAME = 'receipt'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonNegNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isSignedSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isSectionDiff(value: unknown): value is ContextReceiptSectionDiff {
  return value === 'unchanged' || value === 'added' || value === 'changed' || value === 'reordered'
}

function isOutcome(value: unknown): value is ContextReceiptOutcome {
  return (
    value === 'pending' ||
    value === 'ok' ||
    value === 'error' ||
    value === 'aborted' ||
    value === 'deferred'
  )
}

export function parseMeasuredUsage(raw: unknown): ContextReceiptMeasuredUsage | null {
  if (!isPlainRecord(raw)) return null
  if (
    !isNonNegNumber(raw['inputTokens']) ||
    !isNonNegNumber(raw['cacheReadTokens']) ||
    !isNonNegNumber(raw['cacheWriteTokens']) ||
    !isNonNegNumber(raw['promptTokens']) ||
    raw['promptTokens'] < 1 ||
    !isNonNegNumber(raw['outputTokens']) ||
    typeof raw['cacheHitRate'] !== 'number' ||
    !Number.isFinite(raw['cacheHitRate']) ||
    raw['cacheHitRate'] < 0 ||
    raw['cacheHitRate'] > 1
  ) {
    return null
  }
  return {
    inputTokens: raw['inputTokens'],
    cacheReadTokens: raw['cacheReadTokens'],
    cacheWriteTokens: raw['cacheWriteTokens'],
    promptTokens: raw['promptTokens'],
    outputTokens: raw['outputTokens'],
    cacheHitRate: raw['cacheHitRate'],
  }
}

export function parseReceiptSection(raw: unknown): ContextReceiptSection | null {
  if (!isPlainRecord(raw)) return null
  if (
    typeof raw['id'] !== 'string' ||
    !isNonNegNumber(raw['chars']) ||
    !isNonNegNumber(raw['estimatedTokens']) ||
    typeof raw['sha256'] !== 'string' ||
    !isSectionDiff(raw['diff'])
  ) {
    return null
  }
  const tone = raw['tone'] === 'warn' ? ('warn' as const) : undefined
  return {
    id: raw['id'],
    chars: raw['chars'],
    estimatedTokens: raw['estimatedTokens'],
    sha256: raw['sha256'],
    diff: raw['diff'],
    ...(tone !== undefined ? { tone } : {}),
  }
}

export function parseReceiptRecord(raw: unknown): ContextReceiptRecord | null {
  if (!isPlainRecord(raw)) return null
  const baselineStatus = raw['baselineStatus']
  if (baselineStatus !== 'reset' && baselineStatus !== 'stable' && baselineStatus !== 'drifted') {
    return null
  }
  const outcome = raw['outcome']
  if (!isOutcome(outcome)) return null
  if (
    !isNonNegNumber(raw['seq']) ||
    raw['seq'] < 1 ||
    !isNonNegNumber(raw['conversationId']) ||
    raw['conversationId'] < 1 ||
    !isNonNegNumber(raw['taskId']) ||
    raw['taskId'] < 1 ||
    !isNonNegNumber(raw['attempt']) ||
    raw['attempt'] < 1 ||
    typeof raw['model'] !== 'string' ||
    !isNonNegNumber(raw['boundaryEpoch']) ||
    !isNonNegNumber(raw['at']) ||
    !isNonNegNumber(raw['baseSystemChars']) ||
    !isNonNegNumber(raw['baseSystemEstimatedTokens']) ||
    typeof raw['baseSystemSha256'] !== 'string' ||
    !Array.isArray(raw['sections']) ||
    !isNonNegNumber(raw['sectionsChars']) ||
    !isNonNegNumber(raw['sectionsEstimatedTokens']) ||
    typeof raw['sectionsSha256'] !== 'string' ||
    !isNonNegNumber(raw['toolCount']) ||
    !isStringArray(raw['toolNames']) ||
    !isNonNegNumber(raw['toolsChars']) ||
    !isNonNegNumber(raw['toolsEstimatedTokens']) ||
    typeof raw['toolsSha256'] !== 'string' ||
    typeof raw['prefixSha256'] !== 'string' ||
    !isNonNegNumber(raw['historyMessageCount']) ||
    !isNonNegNumber(raw['historyChars']) ||
    !isNonNegNumber(raw['historyEstimatedTokens']) ||
    !isNonNegNumber(raw['totalEstimatedTokens']) ||
    typeof raw['prefixChanged'] !== 'boolean' ||
    !isStringArray(raw['changedReasons']) ||
    !isStringArray(raw['removedSectionIds']) ||
    !isStringArray(raw['addedToolNames']) ||
    !isStringArray(raw['removedToolNames']) ||
    !isNonNegNumber(raw['warnCount'])
  ) {
    return null
  }
  let durationMs: number | undefined
  if (raw['durationMs'] !== undefined) {
    if (!isNonNegNumber(raw['durationMs'])) return null
    durationMs = raw['durationMs']
  }
  let measuredUsage: ContextReceiptMeasuredUsage | undefined
  if (raw['measuredUsage'] !== undefined) {
    const parsedUsage = parseMeasuredUsage(raw['measuredUsage'])
    if (!parsedUsage) return null
    measuredUsage = parsedUsage
  }
  let estimatedTokensDelta: number | undefined
  if (raw['estimatedTokensDelta'] !== undefined) {
    if (!isSignedSafeInt(raw['estimatedTokensDelta'])) return null
    estimatedTokensDelta = raw['estimatedTokensDelta']
  }
  let promptTokensDelta: number | undefined
  if (raw['promptTokensDelta'] !== undefined) {
    if (!isSignedSafeInt(raw['promptTokensDelta'])) return null
    promptTokensDelta = raw['promptTokensDelta']
  }
  let errorMessage: string | undefined
  if (raw['errorMessage'] !== undefined) {
    if (typeof raw['errorMessage'] !== 'string') return null
    if (raw['errorMessage'].length > 0) errorMessage = raw['errorMessage']
  }

  const sections: ContextReceiptSection[] = []
  for (const item of raw['sections']) {
    const parsed = parseReceiptSection(item)
    if (!parsed) return null
    sections.push(parsed)
  }
  const resetReason =
    raw['resetReason'] === 'initial' ||
    raw['resetReason'] === 'model_changed' ||
    raw['resetReason'] === 'context_boundary'
      ? raw['resetReason']
      : undefined
  return {
    seq: raw['seq'],
    conversationId: raw['conversationId'],
    taskId: raw['taskId'],
    attempt: raw['attempt'],
    model: raw['model'],
    boundaryEpoch: raw['boundaryEpoch'],
    at: raw['at'],
    outcome,
    ...(durationMs !== undefined ? { durationMs } : {}),
    baseSystemChars: raw['baseSystemChars'],
    baseSystemEstimatedTokens: raw['baseSystemEstimatedTokens'],
    baseSystemSha256: raw['baseSystemSha256'],
    sections,
    sectionsChars: raw['sectionsChars'],
    sectionsEstimatedTokens: raw['sectionsEstimatedTokens'],
    sectionsSha256: raw['sectionsSha256'],
    toolCount: raw['toolCount'],
    toolNames: raw['toolNames'],
    toolsChars: raw['toolsChars'],
    toolsEstimatedTokens: raw['toolsEstimatedTokens'],
    toolsSha256: raw['toolsSha256'],
    prefixSha256: raw['prefixSha256'],
    historyMessageCount: raw['historyMessageCount'],
    historyChars: raw['historyChars'],
    historyEstimatedTokens: raw['historyEstimatedTokens'],
    totalEstimatedTokens: raw['totalEstimatedTokens'],
    ...(estimatedTokensDelta !== undefined ? { estimatedTokensDelta } : {}),
    ...(measuredUsage !== undefined ? { measuredUsage } : {}),
    ...(promptTokensDelta !== undefined ? { promptTokensDelta } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    baselineStatus: baselineStatus as ContextReceiptBaselineStatus,
    prefixChanged: raw['prefixChanged'],
    ...(resetReason !== undefined ? { resetReason } : {}),
    changedReasons: raw['changedReasons'] as ReadonlyArray<ContextReceiptChangeReason>,
    removedSectionIds: raw['removedSectionIds'],
    addedToolNames: raw['addedToolNames'],
    removedToolNames: raw['removedToolNames'],
    warnCount: raw['warnCount'],
  }
}

export function parseReceiptSessionDoc(raw: unknown): ContextReceiptSessionDoc | null {
  if (!isPlainRecord(raw)) return null
  const latest = parseReceiptRecord(raw['latest'])
  if (!latest || !isNonNegNumber(raw['historyCount'])) return null
  return {
    latest,
    historyCount: raw['historyCount'],
  }
}

export function parseReceiptHistoryResult(raw: unknown): ContextReceiptHistoryResult | null {
  if (!isPlainRecord(raw)) return null
  if (
    !isNonNegNumber(raw['conversationId']) ||
    !Array.isArray(raw['receipts']) ||
    !isNonNegNumber(raw['totalStored'])
  ) {
    return null
  }
  const receipts: ContextReceiptRecord[] = []
  for (const item of raw['receipts']) {
    const parsed = parseReceiptRecord(item)
    if (!parsed) return null
    receipts.push(parsed)
  }
  return {
    conversationId: raw['conversationId'],
    receipts,
    totalStored: raw['totalStored'],
  }
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens < 1000) return String(Math.round(tokens))
  if (tokens < 100_000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k`
  }
  return `${Math.round(tokens / 1000)}k`
}

export function formatChars(chars: number): string {
  if (!Number.isFinite(chars) || chars <= 0) return '0'
  if (chars < 1000) return String(Math.round(chars))
  if (chars < 100_000) {
    return `${(chars / 1000).toFixed(1).replace(/\.0$/, '')}k`
  }
  return `${Math.round(chars / 1000)}k`
}

export function formatCacheHitPercent(rate: number): string {
  if (!Number.isFinite(rate)) return '0%'
  const clamped = Math.min(1, Math.max(0, rate))
  return `${Math.round(clamped * 100)}%`
}

export function formatSignedTokenDelta(delta: number): string {
  if (!Number.isFinite(delta) || delta === 0) return '0'
  const sign = delta > 0 ? '+' : '\u2212'
  return `${sign}${formatCompactTokens(Math.abs(delta))}`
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

function sectionSortPriority(section: ContextReceiptSection): number {
  if (section.tone === 'warn') return 0
  if (section.diff !== 'unchanged') return 1
  return 2
}

export function sortSectionsForDisplay(
  sections: ReadonlyArray<ContextReceiptSection>,
): ContextReceiptSection[] {
  return [...sections].sort((a, b) => {
    const prioDiff = sectionSortPriority(a) - sectionSortPriority(b)
    if (prioDiff !== 0) return prioDiff
    if (b.chars !== a.chars) return b.chars - a.chars
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

export function errorTextOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
