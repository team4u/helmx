/**
 * Pure projection from Magpie `GET /v1/magpie/quotas` responses to display rows.
 * Non-percentage windows keep `remainingPercent: -1` and express real text via `displayText` / `unlimited`.
 */

import type { MagpieStatusQuota } from './contracts.js'

interface QuotaWindow {
  name?: string
  used?: number
  remaining?: number
  resetsAt?: string
  display?: string
  text?: boolean
  unlimited?: boolean
  pool?: string
  balance?: number
  amount?: number
  limit?: number
  unit?: string
}

export interface QuotaEntry {
  provider?: string
  name?: string
  kind?: string
  plan?: string
  user?: string
  alias?: string
  windows?: QuotaWindow[]
  balance?: string | number
  until?: string
  resets?: { count?: number; until?: string }
  error?: string
  readAt?: string
  asOf?: string
  last?: boolean
  lastServedAt?: string
}

export interface QuotaRow extends MagpieStatusQuota {}

const isRoutingNamespace = (segment: string): boolean => segment === 'group' || segment === 'auto'

export function directProviderOf(modelId: string): string | undefined {
  const slash = modelId.indexOf('/')
  if (slash <= 0) return undefined
  const prefix = modelId.slice(0, slash).trim()
  return !prefix || isRoutingNamespace(prefix) ? undefined : prefix
}

export function quotaProviderForModel(
  modelId: string,
  modelOwners: Readonly<Record<string, string>>,
  rows: readonly Pick<MagpieStatusQuota, 'provider'>[],
): string | undefined {
  const declared = Object.hasOwn(modelOwners, modelId) ? modelOwners[modelId]?.trim() : undefined
  const owner = declared && !isRoutingNamespace(declared) ? declared : directProviderOf(modelId)
  if (!owner) return undefined

  // Remote Magpie puts the whole upstream provider path before the model name.
  const providerPath = modelId.slice(0, modelId.lastIndexOf('/'))
  const ownerPrefix = `${owner}/`
  if (!providerPath.startsWith(ownerPrefix)) return owner
  // Routing group names carry no upstream provider path.
  if (providerPath.slice(ownerPrefix.length).split('/').some(isRoutingNamespace)) return owner

  let candidate = providerPath
  while (candidate.startsWith(ownerPrefix)) {
    if (rows.some((row) => row.provider === candidate)) return candidate
    candidate = candidate.slice(0, candidate.lastIndexOf('/'))
  }
  return owner
}

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)
const clampPct = (v: number): number => Math.max(0, Math.min(100, v))
const formatCompactNumber = (v: number): string => (Number.isInteger(v) ? String(v) : Number(v.toFixed(2)).toString())

export function remainingPercent(window: QuotaWindow): number | undefined {
  if (window.unlimited === true || window.text === true || isFiniteNum(window.balance)) return undefined
  if (isFiniteNum(window.remaining)) return clampPct(window.remaining)
  if (isFiniteNum(window.used)) return clampPct(100 - window.used)
  return undefined
}

const CURRENCY_PREFIX: Record<string, string> = { $: '$', USD: '$', '¥': '¥', CNY: '¥', RMB: '¥', '€': '€', EUR: '€' }

function formatBalanceText(balance: number, unit: string | undefined): string {
  const trimmed = nonEmpty(unit) ?? ''
  const symbol = CURRENCY_PREFIX[trimmed] ?? CURRENCY_PREFIX[trimmed.toUpperCase()]
  if (symbol) return `${symbol}${balance.toFixed(2)}`
  const num = formatCompactNumber(balance)
  return trimmed !== '' ? `${num} ${trimmed}` : num
}

function formatWindowDisplayText(window: QuotaWindow): string | undefined {
  if (window.unlimited === true) return '∞'
  if (isFiniteNum(window.balance)) return formatBalanceText(window.balance, window.unit)
  const rawDisplay = nonEmpty(window.display)
  if (rawDisplay !== undefined) return rawDisplay
  if (isFiniteNum(window.limit) && window.limit > 0 && isFiniteNum(window.amount)) {
    const unit = nonEmpty(window.unit)
    return `${formatCompactNumber(window.amount)} / ${formatCompactNumber(window.limit)}${unit ? ` ${unit}` : ''}`
  }
  return undefined
}

export function formatReset(resetsAt: string | undefined, now: number): string | undefined {
  if (!resetsAt) return undefined
  const at = Date.parse(resetsAt)
  if (!Number.isFinite(at)) return undefined
  const left = at - now
  if (left <= 60_000) return 'now'
  const minutes = Math.round(left / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(left / 3_600_000)
  if (hours < 48) return `${hours}h`
  const days = Math.round(left / 86_400_000)
  return days < 7 ? `${days}d` : new Date(at).toISOString().slice(0, 10)
}

export function quotaRows(entries: readonly QuotaEntry[], now = Date.now(), redact?: (text: string) => string): QuotaRow[] {
  const applyRedact = redact ?? ((t: string) => t)
  const rows: QuotaRow[] = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const provider = nonEmpty(entry.provider) ?? nonEmpty(entry.name) ?? 'provider'
    const account = nonEmpty(entry.alias) ?? nonEmpty(entry.user) ?? nonEmpty(entry.plan)
    const readAt = nonEmpty(entry.readAt) ?? nonEmpty(entry.asOf)
    const lastServedAt = nonEmpty(entry.lastServedAt)
    const sharedMeta = {
      ...(account !== undefined ? { account } : {}),
      ...(entry.last === true ? { last: true } : {}),
      ...(lastServedAt !== undefined ? { lastServedAt } : {}),
      ...(readAt !== undefined ? { readAt } : {}),
    }
    const windows = Array.isArray(entry.windows) ? entry.windows : []
    if (windows.length === 0) {
      const rawError = nonEmpty(entry.error)
      const errorText = rawError !== undefined ? applyRedact(rawError.replace(/Bearer\s+\S+/g, 'Bearer ***')).slice(0, 120) : undefined
      const balanceText = nonEmpty(entry.balance) ?? (isFiniteNum(entry.balance) ? formatCompactNumber(entry.balance) : undefined)
      rows.push({
        provider, ...sharedMeta, remainingPercent: -1,
        ...(errorText !== undefined
          ? { error: errorText, windowLabel: `error: ${errorText}` }
          : balanceText !== undefined ? { displayText: balanceText, windowLabel: 'Balance' } : {}),
      })
      continue
    }
    for (const window of windows) {
      if (!window || typeof window !== 'object') continue
      const remaining = remainingPercent(window)
      const rawResetsAt = nonEmpty(window.resetsAt)
      const reset = formatReset(rawResetsAt, now)
      const resetsAt = rawResetsAt !== undefined && Number.isFinite(Date.parse(rawResetsAt)) ? rawResetsAt : undefined
      const displayText = formatWindowDisplayText(window)
      const windowLabel = nonEmpty(window.name)
      const pool = nonEmpty(window.pool)
      rows.push({
        provider, ...sharedMeta,
        remainingPercent: remaining === undefined ? -1 : Math.round(remaining),
        ...(reset !== undefined ? { resetText: reset } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(windowLabel !== undefined ? { windowLabel } : {}),
        ...(displayText !== undefined ? { displayText } : {}),
        ...(window.unlimited === true ? { unlimited: true } : {}),
        ...(pool !== undefined ? { pool } : {}),
      })
    }
  }
  return rows
}
