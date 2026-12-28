/**
 * Pure data models for `builtin:magpie` client UI (Fast Refresh friendly).
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import type { MagpieStatusDoc, MagpieStatusQuota } from '../contracts.js'
import { parseQuotaProviderPaths } from '../quota.js'
import { magpieBoolLabel } from './copy.ts'

export type MagpieStatusQuotaView = MagpieStatusQuota
export type MagpieStatusView = MagpieStatusDoc

const EMPTY: MagpieStatusView = {
  gatewayUrl: '', configuredRoot: false, local: true, reachable: false, modelCount: 0,
  summaryText: '', modelOwners: {}, modelQuotaProviders: {}, quotas: [], diagnostics: [],
}
const asStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const asNum = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)

function parseModelOwners(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim() !== '') out[k] = v.trim()
  }
  return out
}

function parseModelQuotaProviders(raw: unknown): Record<string, string[]> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const providers = new Map<string, string[]>()
  for (const [model, value] of Object.entries(raw)) {
    const paths = parseQuotaProviderPaths(value)
    if (paths !== undefined) providers.set(model, paths)
  }
  return Object.fromEntries(providers)
}

export function parseStatus(doc: Partial<MagpieStatusView> | undefined): MagpieStatusView {
  if (doc === undefined || typeof doc !== 'object') return EMPTY
  return {
    gatewayUrl: asStr(doc.gatewayUrl) ?? '',
    configuredRoot: doc.configuredRoot === true,
    local: doc.local !== false,
    reachable: doc.reachable === true,
    modelCount: asNum(doc.modelCount) ?? 0,
    lastRefreshedAt: asNum(doc.lastRefreshedAt),
    lastError: asStr(doc.lastError),
    quotasRefreshedAt: asNum(doc.quotasRefreshedAt),
    quotasUpdatedAt: asNum(doc.quotasUpdatedAt),
    quotasError: asStr(doc.quotasError),
    summaryText: asStr(doc.summaryText) ?? '',
    modelOwners: parseModelOwners(doc.modelOwners),
    modelQuotaProviders: parseModelQuotaProviders(doc.modelQuotaProviders),
    quotas: Array.isArray(doc.quotas) ? doc.quotas : [],
    diagnostics: Array.isArray(doc.diagnostics) ? doc.diagnostics.filter((d) => typeof d === 'string') : [],
  }
}

export const boolLabel = (value: boolean, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string => magpieBoolLabel(value, locale)

export const quotaTone = (remainingPercent: number): 'ok' | 'warn' | 'err' =>
  remainingPercent < 5 ? 'err' : remainingPercent < 20 ? 'warn' : 'ok'

export function quotaRowTone(row: Pick<MagpieStatusQuotaView, 'remainingPercent' | 'unlimited' | 'error'>): 'ok' | 'warn' | 'err' | 'neutral' {
  if (row.unlimited) return 'ok'
  if (row.error) return 'warn'
  return row.remainingPercent < 0 ? 'neutral' : quotaTone(row.remainingPercent)
}

export function quotaRowRemainingText(row: Pick<MagpieStatusQuotaView, 'remainingPercent' | 'displayText' | 'unlimited' | 'error'>): string {
  if (row.unlimited) return '∞'
  if (row.remainingPercent >= 0) return `${row.remainingPercent}%`
  if (row.displayText) return row.displayText
  return row.error ? 'n/a' : '—'
}
