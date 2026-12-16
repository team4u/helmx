/**
 * Pure per-model quota filtering, account selection, compact formatting, and
 * auto-refresh interval resolution for `builtin:magpie` composer status UI.
 */
import type { ModelTierCatalogEntry } from '@helmx/protocol/browser'
import type { MagpieStatusQuotaView, MagpieStatusView } from './models.ts'
import { quotaRowRemainingText, quotaRowTone } from './models.ts'

export const DEFAULT_REFRESH_INTERVAL_SEC = 5
export const MAX_REFRESH_INTERVAL_SEC = 3600
export const DEFAULT_SHOW_QUOTA_STATUS = true

type QuotaTone = 'ok' | 'warn' | 'err' | 'neutral'
export interface ResolvedMagpieModel { bareModelId: string; displayModelName: string; isRoutingGroup: boolean }
export interface FormattedQuotaWindow {
  label: string; valueText: string; resetText?: string; tone: QuotaTone
  remainingPercent: number; unlimited: boolean; detailText?: string; sortRank: number
}
export interface ModelQuotaAccount {
  key: string; provider: string; account?: string; last: boolean; exhausted: boolean
  lastServedAtMs?: number; readAtMs?: number; windows: FormattedQuotaWindow[]; error?: string; tone: QuotaTone
}
export interface ModelQuotaSummary {
  model: ResolvedMagpieModel; providers: string[]; accounts: ModelQuotaAccount[]
  primary: ModelQuotaAccount | null; extraAccountCount: number; triggerTone: QuotaTone; updatedAt?: number
}

const NON_CHAT_WINDOW_RE = /\b(image\s+generation|video\s+generation|audio\s+generation|tts|speech|whisper)\b/i
const MCP_SIDE_WINDOW_RE = /^mcp(?:\s*[·:-]|\s+|$)/i
const KNOWN_MODEL_POOL_RE = /\b(gemini|claude|gpt|codex|opus|sonnet|haiku|o[134](?:\b|-)|deepseek|qwen|glm|kimi|minimax|mimo|llama|mistral|grok|sonar|nova)\b/i
const TOTAL_CREDIT_WINDOW_RE = /\btotal\b.*\bcredits?\b|\bcredits?\b.*\btotal\b/i
const EXTRA_CREDIT_WINDOW_RE = /\bextra\b/i
const BASE_CREDIT_WINDOW_RE = /^credits?$/i
const PURE_BALANCE_TEXT_RE = /^([+-])?\s*(?:[$¥€£])?\s*([+-])?(\d+(?:\.\d+)?)\s*(?:USD|CNY|RMB|EUR|GBP|credits?)?$/i
const INLINE_OMIT_WINDOW_LABEL_RE = /^(?:subscriptions?|订阅|quota)$/i
const MAX_INLINE_WINDOWS = 2

export function resolveRefreshIntervalSec(config: Record<string, unknown> | undefined): number {
  const raw = config?.refreshIntervalSec
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_REFRESH_INTERVAL_SEC
  return raw <= 0 ? 0 : Math.min(MAX_REFRESH_INTERVAL_SEC, Math.max(1, Math.round(raw)))
}

export const resolveShowQuotaStatus = (config: Record<string, unknown> | undefined): boolean =>
  typeof config?.showQuotaStatus === 'boolean' ? config.showQuotaStatus : DEFAULT_SHOW_QUOTA_STATUS

export function resolveEffectiveMagpieModel(rawModel: string | undefined, modelTiers?: readonly ModelTierCatalogEntry[]): ResolvedMagpieModel | null {
  const trimmed = rawModel?.trim()
  if (!trimmed) return null
  let concrete = trimmed
  if (trimmed.startsWith('tier/')) {
    const matched = modelTiers?.find((tier) => tier.id === trimmed.slice('tier/'.length))
    if (!matched?.model) return null
    concrete = matched.model.trim()
  }
  if (!concrete.startsWith('magpie/')) return null
  const bareModelId = concrete.slice('magpie/'.length).trim()
  if (!bareModelId) return null
  const slash = bareModelId.indexOf('/')
  return {
    bareModelId,
    displayModelName: slash > 0 && slash < bareModelId.length - 1 ? bareModelId.slice(slash + 1) : bareModelId,
    isRoutingGroup: bareModelId.startsWith('auto/') || bareModelId.startsWith('group/'),
  }
}

export function resolveModelProviders(bareModelId: string, status: MagpieStatusView): string[] {
  const out: string[] = []
  const add = (candidate: string | undefined): void => {
    const t = candidate?.trim()
    if (t && t !== 'auto' && t !== 'group' && !out.includes(t)) out.push(t)
  }
  add(status.modelOwners[bareModelId])
  if (out.length === 0) {
    const slash = bareModelId.indexOf('/')
    if (slash > 0) add(bareModelId.slice(0, slash))
  }
  return out
}

const tokenize = (input: string): string[] =>
  input.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean)

function containsTokenSequence(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false
  for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    if (needle.every((tok, j) => haystack[i + j] === tok)) return true
  }
  return false
}

function extractWindowPool(row: MagpieStatusQuotaView): string | undefined {
  if (row.pool?.trim()) return row.pool.trim()
  const label = row.windowLabel?.trim()
  const sep = label ? label.indexOf(' · ') : -1
  if (!label || sep <= 0) return undefined
  const prefix = label.slice(0, sep).trim()
  return prefix && KNOWN_MODEL_POOL_RE.test(prefix) ? prefix : undefined
}

function matchPoolSpecificity(pool: string, modelTokens: readonly string[]): number {
  let best = 0
  for (const part of pool.split(/\s*(?:&|,|\/|\band\b)\s*/i).map((p) => p.trim()).filter(Boolean)) {
    const tokens = tokenize(part)
    if (tokens.length > 0 && containsTokenSequence(modelTokens, tokens)) {
      const score = tokens.length * 10 + (tokens.some((tok) => /\d/.test(tok)) ? 100 : 0)
      if (score > best) best = score
    }
  }
  return best
}

const hasWindowMetrics = (row: MagpieStatusQuotaView): boolean =>
  !row.error && (row.windowLabel !== undefined || row.remainingPercent >= 0 || row.displayText !== undefined || row.unlimited === true)

function filterAccountRowsForModel(
  rawRows: readonly MagpieStatusQuotaView[], model: ResolvedMagpieModel,
): { rows: MagpieStatusQuotaView[]; excludedByPool: boolean } {
  if (!rawRows.some(hasWindowMetrics)) return { rows: [...rawRows], excludedByPool: false }
  const chatRows = rawRows.filter((r) => !NON_CHAT_WINDOW_RE.test(r.windowLabel?.trim() ?? ''))
  const nonMcpRows = chatRows.filter((r) => !MCP_SIDE_WINDOW_RE.test(r.windowLabel?.trim() ?? ''))
  const working = nonMcpRows.length > 0 ? nonMcpRows : chatRows
  if (working.length === 0) return { rows: [], excludedByPool: true }

  const modelTokens = tokenize(`${model.displayModelName} ${model.bareModelId}`)
  const annotated = working.map((row) => {
    const pool = extractWindowPool(row)
    return { row, pool, score: pool !== undefined ? matchPoolSpecificity(pool, modelTokens) : -1 }
  })
  if (!annotated.some((item) => item.pool !== undefined)) return { rows: working, excludedByPool: false }
  const maxScore = annotated.reduce((best, item) => Math.max(best, item.score), 0)
  const kept = annotated.filter((item) => item.pool === undefined || (item.score > 0 && item.score === maxScore)).map((item) => item.row)
  return { rows: kept, excludedByPool: kept.length === 0 }
}

export function formatDynamicReset(resetsAt: string | undefined, fallbackResetText: string | undefined, nowMs: number | undefined): string | undefined {
  if (resetsAt && nowMs !== undefined && Number.isFinite(nowMs)) {
    const at = Date.parse(resetsAt)
    if (Number.isFinite(at)) {
      const left = at - nowMs
      if (left <= 60_000) return 'now'
      const minutes = Math.round(left / 60_000)
      if (minutes < 60) return `${minutes}m`
      const hours = Math.round(left / 3_600_000)
      if (hours < 48) return `${hours}h`
      const days = Math.round(left / 86_400_000)
      return days < 7 ? `${days}d` : new Date(at).toISOString().slice(5, 10)
    }
  }
  if (!fallbackResetText) return undefined
  return /^\d{4}-\d{2}-\d{2}$/.test(fallbackResetText) ? fallbackResetText.slice(5) : fallbackResetText
}

export function compactWindowLabel(row: MagpieStatusQuotaView): string {
  let label = row.windowLabel?.trim() ?? ''
  if (!label) return 'Quota'
  const pool = extractWindowPool(row)
  if (pool && label.toLowerCase().startsWith(`${pool} · `.toLowerCase())) label = label.slice(pool.length + 3).trim()
  return label
    .replace(/\b(\d+)\s*hours?\b/gi, '$1h').replace(/\b(\d+)\s*days?\b/gi, '$1d').replace(/\b(\d+)\s*minutes?\b/gi, '$1m')
    .replace(/^daily$/i, '1d').replace(/^weekly$/i, '7d').replace(/^monthly$/i, '30d')
    .replace(/^5\s*h$/i, '5h').replace(/^7\s*d$/i, '7d') || 'Quota'
}

function windowSortRank(compactLabel: string): number {
  const lower = compactLabel.toLowerCase()
  const m = /^(\d+)\s*([mhd])$/.exec(lower)
  if (m?.[1] && m[2]) return Number(m[1]) * (m[2] === 'm' ? 1 : m[2] === 'h' ? 60 : 1440)
  if (lower.includes('session')) return 300
  if (lower.includes('day') || lower.includes('daily')) return 1440
  if (lower.includes('week')) return 10_080
  if (lower.includes('month')) return 43_200
  if (lower === 'credits') return 50_000
  if (lower.includes('extra')) return 60_000
  return lower.includes('total') ? 70_000 : 55_000
}

function formatWindow(row: MagpieStatusQuotaView, nowMs: number | undefined): FormattedQuotaWindow {
  const label = compactWindowLabel(row)
  const valueText = quotaRowRemainingText(row)
  const detailText = !row.unlimited && row.remainingPercent >= 0 && row.displayText && row.displayText !== valueText ? row.displayText : undefined
  return {
    label, valueText, resetText: formatDynamicReset(row.resetsAt, row.resetText, nowMs),
    tone: quotaRowTone(row), remainingPercent: row.remainingPercent, unlimited: row.unlimited === true,
    ...(detailText !== undefined ? { detailText } : {}), sortRank: windowSortRank(label),
  }
}

function parsePureBalanceValue(text: string): number | undefined {
  const trimmed = text.trim()
  if (!trimmed || trimmed.includes('/') || trimmed.includes('%')) return undefined
  const match = PURE_BALANCE_TEXT_RE.exec(trimmed)
  if (!match?.[3] || (match[1] && match[2])) return undefined
  const magnitude = Number(match[3])
  return Number.isFinite(magnitude) ? (match[1] === '-' || match[2] === '-' ? -magnitude : magnitude) : undefined
}

function isWindowExhausted(win: FormattedQuotaWindow): boolean {
  if (win.unlimited) return false
  if (win.remainingPercent >= 0) return win.remainingPercent <= 0
  const balance = parsePureBalanceValue(win.valueText)
  return balance !== undefined && balance <= 0
}

function partitionWindows(windows: readonly FormattedQuotaWindow[]) {
  const total: FormattedQuotaWindow[] = [], extra: FormattedQuotaWindow[] = [], base: FormattedQuotaWindow[] = [], standard: FormattedQuotaWindow[] = []
  for (const w of windows) {
    if (TOTAL_CREDIT_WINDOW_RE.test(w.label)) total.push(w)
    else if (EXTRA_CREDIT_WINDOW_RE.test(w.label)) extra.push(w)
    else if (BASE_CREDIT_WINDOW_RE.test(w.label)) base.push(w)
    else standard.push(w)
  }
  return { total, extra, base, standard }
}

export function isAccountExhausted(windows: readonly FormattedQuotaWindow[]): boolean {
  if (windows.length === 0) return false
  const { total, extra, base, standard } = partitionWindows(windows)
  if (standard.some(isWindowExhausted)) return true
  if (total.length > 0) return total.some(isWindowExhausted)
  if (base.length > 0 && extra.length > 0) return [...base, ...extra].every(isWindowExhausted)
  if (base.length > 0) return base.some(isWindowExhausted)
  return standard.length === 0 && extra.length > 0 && extra.every(isWindowExhausted)
}

const worstTone = (tones: readonly QuotaTone[]): QuotaTone =>
  tones.includes('err') ? 'err' : tones.includes('warn') ? 'warn' : tones.includes('ok') ? 'ok' : 'neutral'

const parseTimestampMs = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : undefined
}

export function selectModelQuotas(model: ResolvedMagpieModel, status: MagpieStatusView, nowMs?: number): ModelQuotaSummary {
  const providers = resolveModelProviders(model.bareModelId, status)
  const providerSet = new Set(providers)
  const grouped = new Map<string, { provider: string; account?: string; rows: MagpieStatusQuotaView[]; order: number }>()
  for (const row of status.quotas) {
    if (providerSet.size === 0 || !providerSet.has(row.provider)) continue
    const key = `${row.provider}\0${row.account ?? ''}`
    let bucket = grouped.get(key)
    if (!bucket) { bucket = { provider: row.provider, account: row.account, rows: [], order: grouped.size }; grouped.set(key, bucket) }
    bucket.rows.push(row)
  }

  const accountsWithOrder: Array<ModelQuotaAccount & { order: number }> = []
  for (const [key, bucket] of grouped) {
    const filtered = filterAccountRowsForModel(bucket.rows, model)
    if (filtered.excludedByPool || filtered.rows.length === 0) continue
    const errorRow = filtered.rows.find((r) => r.error !== undefined)
    const windows = filtered.rows.filter(hasWindowMetrics).map((r) => formatWindow(r, nowMs)).sort((a, b) => a.sortRank - b.sortRank)

    let lastServedAtMs: number | undefined, readAtMs: number | undefined
    for (const r of bucket.rows) {
      const served = parseTimestampMs(r.lastServedAt)
      if (served !== undefined && (lastServedAtMs === undefined || served > lastServedAtMs)) lastServedAtMs = served
      const read = parseTimestampMs(r.readAt)
      if (read !== undefined && (readAtMs === undefined || read > readAtMs)) readAtMs = read
    }
    accountsWithOrder.push({
      key, provider: bucket.provider, ...(bucket.account !== undefined ? { account: bucket.account } : {}),
      last: bucket.rows.some((r) => r.last === true), exhausted: isAccountExhausted(windows),
      ...(lastServedAtMs !== undefined ? { lastServedAtMs } : {}), ...(readAtMs !== undefined ? { readAtMs } : {}),
      windows, ...(errorRow?.error !== undefined && windows.length === 0 ? { error: errorRow.error } : {}),
      tone: windows.length > 0 ? worstTone(windows.map((w) => w.tone)) : errorRow ? 'warn' : 'neutral',
      order: bucket.order,
    })
  }

  accountsWithOrder.sort((a, b) =>
    (a.windows.length > 0 ? 0 : 1) - (b.windows.length > 0 ? 0 : 1) ||
    (a.exhausted ? 1 : 0) - (b.exhausted ? 1 : 0) ||
    (a.last ? 0 : 1) - (b.last ? 0 : 1) ||
    (b.lastServedAtMs ?? -1) - (a.lastServedAtMs ?? -1) ||
    a.order - b.order,
  )

  const accounts: ModelQuotaAccount[] = accountsWithOrder.map(({ order: _order, ...account }) => account)
  const primary = accounts[0] ?? null
  const updatedAt = status.quotasRefreshedAt ?? status.quotasUpdatedAt ?? status.lastRefreshedAt
  return {
    model, providers, accounts, primary, extraAccountCount: Math.max(0, accounts.length - 1),
    triggerTone: primary ? primary.tone : status.quotasError ? 'warn' : 'neutral',
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

export const shouldShowInlineWindowLabel = (label: string): boolean => {
  const trimmed = label.trim()
  return trimmed.length > 0 && !INLINE_OMIT_WINDOW_LABEL_RE.test(trimmed)
}

/**
 * Quiet Surface trigger rule: an ordinary quota (every window `ok`, no gateway / poll error) collapses to an
 * icon-only entry; only near-limit (`<20%`), exhausted (`<5%`) or errored summaries keep their windows as text.
 */
export const isQuietQuotaSummary = (summary: ModelQuotaSummary, activeError: string | undefined): boolean =>
  activeError === undefined && summary.primary !== null && summary.primary.windows.length > 0 &&
  (summary.triggerTone === 'ok' || summary.triggerTone === 'neutral')

/** Hover / accessible reading for the quiet icon entry: every window of the active account plus the extra-account count. */
export function quietQuotaSummaryText(summary: ModelQuotaSummary): string {
  const parts = summary.primary ? summary.primary.windows.map((win) => `${win.label} ${win.valueText}`) : []
  if (summary.extraAccountCount > 0) parts.push(`+${summary.extraAccountCount}`)
  return parts.join(' · ')
}

export function inlineSummaryWindows(account: ModelQuotaAccount): { visible: FormattedQuotaWindow[]; hiddenCount: number } {
  if (account.windows.length <= MAX_INLINE_WINDOWS) return { visible: account.windows, hiddenCount: 0 }
  const { total, extra, base, standard } = partitionWindows(account.windows)
  if (!account.exhausted && total.length > 0 && base.some(isWindowExhausted)) {
    const visible = [...standard, ...total, ...extra].slice(0, MAX_INLINE_WINDOWS)
    return { visible, hiddenCount: account.windows.length - visible.length }
  }
  return { visible: account.windows.slice(0, MAX_INLINE_WINDOWS), hiddenCount: account.windows.length - MAX_INLINE_WINDOWS }
}
