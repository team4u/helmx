/**
 * builtin:magpie shared contracts: constants, gateway snapshot, and private status snapshot.
 */

export const MAGPIE_PLUGIN_ID = 'builtin:magpie'
export const MAGPIE_PROVIDER_ID = 'magpie'
export const DEFAULT_MAGPIE_ROOT = 'http://127.0.0.1:3425'
export const DEFAULT_MAGPIE_TOKEN = 'magpie'
export const MAGPIE_ROOT_ENV = 'MAGPIE_GW_URL'
export const MAGPIE_ADDR_ENV = 'MAGPIE_ADDR'
export const DEFAULT_MAGPIE_REFRESH_INTERVAL_SEC = 5
export const MAX_MAGPIE_REFRESH_INTERVAL_SEC = 3600
export const DEFAULT_MAGPIE_SHOW_QUOTA_STATUS = true
export const MAGPIE_STATUS_DOC = 'status'
export const MAGPIE_QUOTA_SCOPES = ['provider', 'gateway', 'unknown'] as const

export interface MagpiePluginConfig {
  gatewayUrl?: string
  apiKey?: string
  refreshIntervalSec?: number
  showQuotaStatus?: boolean
}

export type MagpiePublicConfig = Omit<MagpiePluginConfig, 'apiKey'>

/** Frozen gateway config snapshot: all reads and publications verify `sameGateway` before writing. */
export interface MagpieGatewayRef {
  root: string
  token: string
  configuredRoot: boolean
  local: boolean
}

export const sameGateway = (a: MagpieGatewayRef, b: MagpieGatewayRef): boolean =>
  a.root === b.root && a.token === b.token

/** One quota display row (`remainingPercent: -1` means no percentage reading). */
export interface MagpieStatusQuota {
  provider: string
  account?: string
  remainingPercent: number
  resetText?: string
  resetsAt?: string
  windowLabel?: string
  displayText?: string
  unlimited?: boolean
  pool?: string
  last?: boolean
  lastServedAt?: string
  readAt?: string
  error?: string
}

export interface MagpieStatusDoc {
  gatewayUrl: string
  configuredRoot: boolean
  local: boolean
  reachable: boolean
  modelCount: number
  lastRefreshedAt?: number
  lastError?: string
  quotasRefreshedAt?: number
  quotasUpdatedAt?: number
  quotasError?: string
  summaryText: string
  modelOwners: Record<string, string>
  modelQuotaProviders: Record<string, string[]>
  quotas: MagpieStatusQuota[]
  diagnostics: string[]
}
