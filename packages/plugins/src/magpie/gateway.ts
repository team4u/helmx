/**
 * Magpie gateway HTTP transport: catalog/quota fetches and gateway config resolution.
 * Network failures always throw; error messages redact tokens and only carry URL + status.
 */
import { HelmxError } from '@helmx/protocol'
import {
  DEFAULT_MAGPIE_ROOT, DEFAULT_MAGPIE_TOKEN, MAGPIE_ADDR_ENV, MAGPIE_ROOT_ENV,
  sameGateway, type MagpieGatewayRef, type MagpiePluginConfig,
} from './contracts.js'
import type { MagpieModelEntry } from './catalog.js'
import type { QuotaEntry } from './quota.js'

const INVALID_ROOT_CHARS = /[\u0000-\u0020\u007f\\?#]/
const LOOPBACK_CONNECTION_ERROR_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'])

export const gatewayChangedError = (): HelmxError =>
  new HelmxError('magpie_gateway_changed', '网关配置已变化，刷新结果未采用，请重新刷新目录', 409)

export function gatewayGuard(read: () => MagpieGatewayRef) {
  const isCurrentGateway = (snapshot: MagpieGatewayRef): boolean => {
    try { return sameGateway(snapshot, read()) } catch { return false }
  }
  const assertCurrentGateway = (snapshot: MagpieGatewayRef): void => {
    if (!isCurrentGateway(snapshot)) throw gatewayChangedError()
  }
  return { isCurrentGateway, assertCurrentGateway }
}

export function normalizeRoot(input: string | undefined): string | undefined {
  const raw = (input ?? '').trim()
  if (!raw || raw.startsWith('/') || INVALID_ROOT_CHARS.test(raw)) return undefined
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
  const afterScheme = withScheme.slice(withScheme.indexOf('://') + 3)
  const slashIdx = afterScheme.indexOf('/')
  const authority = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme
  if (!authority || authority.includes('@')) return undefined
  let url: URL
  try { url = new URL(withScheme) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (!url.hostname || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
  const path = url.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '')
  return `${url.origin}${path}`
}

export function isLoopback(root: string): boolean {
  let host: string
  try { host = new URL(root).hostname.replace(/^\[|\]$/g, '').toLowerCase() } catch { return false }
  return host === 'localhost' || host === '::1' || host === '0.0.0.0' || host.startsWith('127.')
}

export function isLoopbackConnectionError(error: unknown): boolean {
  if (error === null || error === undefined) return false
  const seen = new Set<unknown>()
  const queue: unknown[] = [error]
  let sawErrorCode = false
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === null || cur === undefined || typeof cur !== 'object' || seen.has(cur)) continue
    seen.add(cur)
    const rec = cur as { code?: unknown; cause?: unknown; errors?: unknown }
    if (typeof rec.code === 'string' && rec.code.length > 0) {
      sawErrorCode = true
      if (LOOPBACK_CONNECTION_ERROR_CODES.has(rec.code)) return true
    }
    if (rec.cause !== undefined) queue.push(rec.cause)
    if (Array.isArray(rec.errors)) queue.push(...rec.errors)
  }
  if (sawErrorCode) return false
  if (error instanceof TypeError && (/fetch failed/i.test(error.message) || /ECONNREFUSED|unreachable/i.test(error.message))) return true
  return error instanceof Error && /\bECONNREFUSED\b/.test(error.message)
}

function parseConfiguredRoot(raw: string | undefined, source: 'gatewayUrl' | 'env'): string | undefined {
  if (!raw) return undefined
  const normalized = normalizeRoot(raw)
  if (normalized === undefined) {
    const label = source === 'gatewayUrl' ? '插件配置 gatewayUrl' : '环境变量 MAGPIE_GW_URL / MAGPIE_ADDR'
    throw new HelmxError('magpie_invalid_gateway_url', `Magpie 网关地址配置无法解析为 http(s) 根地址：${label} = ${JSON.stringify(raw)}`, 400, { source, value: raw })
  }
  return normalized
}

export function resolveGateway(config: MagpiePluginConfig, env: NodeJS.ProcessEnv = process.env): MagpieGatewayRef {
  const configuredUrl = parseConfiguredRoot(config.gatewayUrl?.trim(), 'gatewayUrl')
  const envUrl = parseConfiguredRoot(env[MAGPIE_ROOT_ENV]?.trim() || env[MAGPIE_ADDR_ENV]?.trim(), 'env')
  const root = configuredUrl ?? envUrl ?? normalizeRoot(DEFAULT_MAGPIE_ROOT)!
  const apiKey = config.apiKey?.trim()
  return {
    root,
    token: apiKey || DEFAULT_MAGPIE_TOKEN,
    configuredRoot: configuredUrl !== undefined || Boolean(apiKey) || envUrl !== undefined,
    local: isLoopback(root),
  }
}

function stripTokens(text: string, token: string): string {
  const out = text.replace(/Bearer\s+\S+/g, 'Bearer ***')
  return token.length > 0 ? out.split(token).join('***') : out
}

async function fetchJson(url: string, token: string, signal: AbortSignal, fetchImpl: typeof fetch, timeoutMs = 8_000): Promise<unknown> {
  signal.throwIfAborted()
  const controller = new AbortController()
  const abort = () => controller.abort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!response.ok) {
      const detail = stripTokens((await response.text().catch(() => '')).trim(), token).slice(0, 200)
      throw new Error(`${url} answered ${response.status}${detail ? `: ${detail}` : ''}`)
    }
    return (await response.json()) as unknown
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

async function fetchDataList<T>(url: string, kind: string, token: string, signal: AbortSignal, fetchImpl: typeof fetch): Promise<T[]> {
  const body = await fetchJson(url, token, signal, fetchImpl)
  const data = (body as { data?: unknown })?.data
  if (!Array.isArray(data)) throw new Error(`${url} did not answer a ${kind} list`)
  return data as T[]
}

export const fetchCatalog = (root: string, token: string, signal: AbortSignal, fetchImpl: typeof fetch): Promise<MagpieModelEntry[]> =>
  fetchDataList<MagpieModelEntry>(`${root}/v1/models`, 'model', token, signal, fetchImpl)

export const fetchQuotas = (
  root: string, token: string, signal: AbortSignal, fetchImpl: typeof fetch, options: { kept?: boolean } = {},
): Promise<QuotaEntry[]> =>
  fetchDataList<QuotaEntry>(`${root}/v1/magpie/quotas${options.kept ? '?kept=1' : ''}`, 'quota', token, signal, fetchImpl)
