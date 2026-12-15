/**
 * Read-only provider connection, authentication, and model catalog availability probe.
 * Never sends inference requests, blocks redirects, enforces timeouts/byte limits, and redacts secrets.
 */
import type { Api, AuthResult, Model, Models, Provider, RefreshModelsContext } from '@earendil-works/pi-ai'
import type { ModelProviderTestResult, ProviderConfig } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import type { SecretStash } from '../services/index.js'

const DEFAULT_PROBE_TIMEOUT_MS = 10_000
const MAX_PROBE_RESPONSE_BYTES = 1_048_576
const MAX_DISCOVERED_MODELS = 50
const MAX_HTTP_EXCERPT_CHARS = 120
const ANTHROPIC_API_VERSION = '2023-06-01'

const UNSUPPORTED_PROVIDER_IDS = new Set([
  'amazon-bedrock', 'google-vertex', 'azure', 'openai-codex', 'github-copilot',
  'cloudflare-workers-ai', 'cloudflare-ai-gateway', 'opencode', 'opencode-go', 'typesafe',
])
const UNSUPPORTED_APIS = new Set(['bedrock-converse-stream', 'google-vertex', 'azure-openai-responses', 'openai-codex-responses'])
const TIMEOUT_CODES = new Set(['ABORT_ERR', 'ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'])

export interface ProbeProviderConnectionInput {
  readonly providerId: string
  readonly models: Models
  readonly customConfig?: ProviderConfig
  readonly isRuntimeProvider?: boolean
  readonly stash: SecretStash
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly maxResponseBytes?: number
}

type ProbeSpec =
  | { kind: 'unsupported'; protocol: string; reason: string }
  | { kind: 'http'; protocol: string; url: string; headers: Record<string, string> }

function collectSecrets(authResult: AuthResult | undefined): string[] {
  if (!authResult) return []
  const raw = [authResult.auth.apiKey, ...Object.values(authResult.auth.headers ?? {})]
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length >= 4).map((v) => v.trim())
}

function redactDiagnostic(raw: string, stash: SecretStash, extraSecrets: readonly string[]): string {
  let out = stash.redact(raw)
  for (const s of extraSecrets) if (s.length >= 4) out = out.split(s).join('[REDACTED]')
  return out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]')
}

function normalizeUrlBase(rawUrl: string): URL {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HelmxError('validation_error', `Unsupported provider URL scheme: ${parsed.protocol}`, 400)
  }
  return parsed
}

function buildV1ModelsUrl(baseUrl: string, query?: string): string {
  const parsed = normalizeUrlBase(baseUrl)
  const pathname = parsed.pathname.replace(/\/+$/, '')
  const modelsPath = pathname.endsWith('/v1') ? `${pathname}/models` : `${pathname}/v1/models`
  parsed.pathname = modelsPath.startsWith('/') ? modelsPath : `/${modelsPath}`
  if (query) parsed.search = query
  return parsed.toString()
}

function joinEndpointPath(baseUrl: string, suffix: string, query?: string): string {
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`)
  if (query) url.search = query
  return url.toString()
}

const hasHeader = (headers: Record<string, string>, target: string): boolean => {
  const lower = target.toLowerCase()
  return Object.keys(headers).some((k) => k.toLowerCase() === lower)
}

interface ProtocolProbeRule {
  match: (provider: Provider, primaryApi: string | undefined, custom?: ProviderConfig) => boolean
  protocol: (primaryApi: string | undefined) => string
  authHeader: string
  formatAuth: (key: string) => string
  extraHeaders?: Record<string, string>
  url: (baseUrl: string, headers: Record<string, string>) => string
}

const PROBE_PROTOCOL_RULES: readonly ProtocolProbeRule[] = [
  {
    match: (_p, api, c) => c?.protocol === 'anthropic' || api === 'anthropic-messages',
    protocol: () => 'anthropic',
    authHeader: 'x-api-key',
    formatAuth: (k) => k,
    extraHeaders: { 'anthropic-version': ANTHROPIC_API_VERSION },
    url: (base) => buildV1ModelsUrl(base, '?limit=100'),
  },
  {
    match: (_p, api) => api === 'google-generative-ai',
    protocol: () => 'google-generative-ai',
    authHeader: 'x-goog-api-key',
    formatAuth: (k) => k,
    url: (base) => joinEndpointPath(base, 'models', '?pageSize=100'),
  },
  {
    match: (p) => p.id === 'openrouter',
    protocol: () => 'openrouter',
    authHeader: 'authorization',
    formatAuth: (k) => `Bearer ${k}`,
    url: (base, h) => joinEndpointPath(base, hasHeader(h, 'authorization') ? 'models/user' : 'models'),
  },
  {
    match: (p, api) => p.id === 'mistral' || api === 'mistral-conversations',
    protocol: () => 'mistral',
    authHeader: 'authorization',
    formatAuth: (k) => `Bearer ${k}`,
    url: (base) => buildV1ModelsUrl(base),
  },
  {
    match: () => true,
    protocol: (api) => api ?? 'openai-completions',
    authHeader: 'authorization',
    formatAuth: (k) => `Bearer ${k}`,
    url: (base) => joinEndpointPath(base, 'models'),
  },
]

function resolveProbeSpec(
  provider: Provider,
  configuredModels: readonly Model<Api>[],
  customConfig: ProviderConfig | undefined,
  authResult: AuthResult | undefined,
): ProbeSpec {
  const primaryApi = customConfig ? (customConfig.protocol === 'anthropic' ? 'anthropic-messages' : 'openai-completions') : configuredModels[0]?.api
  if (!customConfig && (UNSUPPORTED_PROVIDER_IDS.has(provider.id) || (primaryApi && UNSUPPORTED_APIS.has(primaryApi)))) {
    return {
      kind: 'unsupported',
      protocol: primaryApi ?? provider.id,
      reason: `Provider '${provider.id}' uses '${primaryApi ?? provider.id}' without a standardized read-only model catalog endpoint.`,
    }
  }
  const baseUrl = authResult?.auth.baseUrl ?? provider.baseUrl
  if (!baseUrl) {
    return { kind: 'unsupported', protocol: primaryApi ?? provider.id, reason: `Provider '${provider.id}' does not expose a base URL for catalog probing.` }
  }
  normalizeUrlBase(baseUrl)
  const headers: Record<string, string> = { accept: 'application/json' }
  for (const src of [provider.headers, authResult?.auth.headers]) {
    if (src) for (const [k, v] of Object.entries(src)) if (typeof v === 'string') headers[k] = v
  }
  const apiKey = authResult?.auth.apiKey?.trim()
  const rule = PROBE_PROTOCOL_RULES.find((r) => r.match(provider, primaryApi, customConfig))!
  if (apiKey && !hasHeader(headers, rule.authHeader) && !hasHeader(headers, 'authorization')) {
    headers[rule.authHeader] = rule.formatAuth(apiKey)
  }
  for (const [k, v] of Object.entries(rule.extraHeaders ?? {})) {
    if (!hasHeader(headers, k)) headers[k] = v
  }
  return { kind: 'http', protocol: rule.protocol(primaryApi), url: rule.url(baseUrl, headers), headers }
}

const abortReasonError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new DOMException(String(signal.reason ?? 'Connection test aborted'), 'AbortError')

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReasonError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReasonError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

async function readBoundedText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const len = Number(response.headers.get('content-length'))
  if (response.headers.get('content-length') !== null && Number.isFinite(len) && len > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new HelmxError('probe_payload_too_large', `Catalog response exceeded ${maxBytes} byte limit`, 502)
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {})
        throw abortReasonError(signal)
      }
      const { done, value } = await raceWithSignal(reader.read(), signal)
      if (done) break
      if (value) {
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new HelmxError('probe_payload_too_large', `Catalog response exceeded ${maxBytes} byte limit`, 502)
        }
        chunks.push(value)
      }
    }
  } catch (err) {
    if (signal.aborted) await reader.cancel().catch(() => {})
    throw err
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder().decode(merged)
}

function extractDiscoveredModels(payload: unknown): { totalCount: number; sampleIds: string[]; allIds: Set<string> } | null {
  const rec = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined
  const rawEntries = Array.isArray(payload) ? payload : Array.isArray(rec?.['data']) ? rec['data'] : Array.isArray(rec?.['models']) ? rec['models'] : undefined
  if (!rawEntries) return null
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const item of rawEntries) {
    const rawId =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? typeof (item as Record<string, unknown>)['id'] === 'string'
            ? ((item as Record<string, unknown>)['id'] as string)
            : typeof (item as Record<string, unknown>)['name'] === 'string'
              ? ((item as Record<string, unknown>)['name'] as string)
              : undefined
          : undefined
    const clean = typeof item === 'string' ? rawId?.trim() : rawId?.trim().replace(/^models\//, '')
    if (clean && !seen.has(clean)) { seen.add(clean); ordered.push(clean) }
  }
  return { totalCount: ordered.length, sampleIds: ordered.slice(0, MAX_DISCOVERED_MODELS), allIds: seen }
}

function matchesErrorChain(err: unknown, match: (e: Error, code: unknown) => boolean): boolean {
  let cur: unknown = err
  for (let d = 0; d < 6 && cur instanceof Error; d += 1) {
    if (match(cur, (cur as { code?: unknown }).code)) return true
    cur = cur.cause
  }
  return false
}

const isTimeoutOrAbort = (err: unknown, signal?: AbortSignal): boolean =>
  signal?.aborted === true ||
  matchesErrorChain(err, (e, code) => e.name === 'TimeoutError' || e.name === 'AbortError' || (typeof code === 'string' && TIMEOUT_CODES.has(code)) || /\b(timeout|timed out|aborted)\b/i.test(e.message))

const isNetworkUnreachable = (err: unknown): boolean =>
  matchesErrorChain(err, (e, code) => (typeof code === 'string' && NETWORK_CODES.has(code)) || /\b(ECONNREFUSED|ENOTFOUND|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|fetch failed)\b/i.test(e.message))

function classifyHttpFailureMessage(status: number, bodyText: string): string {
  const trimmed = bodyText.trim()
  if (!trimmed) return `HTTP ${status}`
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const nested = parsed['error']
        const raw =
          nested && typeof nested === 'object' && typeof (nested as Record<string, unknown>)['message'] === 'string'
            ? ((nested as Record<string, unknown>)['message'] as string)
            : typeof nested === 'string' ? nested : typeof parsed['message'] === 'string' ? (parsed['message'] as string) : typeof parsed['detail'] === 'string' ? (parsed['detail'] as string) : undefined
        if (raw !== undefined) {
          const clean = raw.replace(/\s+/g, ' ').trim()
          return `HTTP ${status}: ${clean.length > MAX_HTTP_EXCERPT_CHARS ? `${clean.slice(0, MAX_HTTP_EXCERPT_CHARS)}…` : clean}`
        }
      }
    } catch { /* fall through */ }
  }
  if (/^(?:<!doctype|<html|<head|<body|<\?xml)/i.test(trimmed) || /<[a-z!/][^>]*>/i.test(trimmed)) return `HTTP ${status}`
  const singleLine = trimmed.replace(/\s+/g, ' ')
  return `HTTP ${status}: ${singleLine.length > MAX_HTTP_EXCERPT_CHARS ? `${singleLine.slice(0, MAX_HTTP_EXCERPT_CHARS)}…` : singleLine}`
}

async function probeDynamicProvider(
  provider: Provider,
  authResult: AuthResult | undefined,
  stash: SecretStash,
  signal: AbortSignal,
  start: number,
): Promise<ModelProviderTestResult> {
  const extraSecrets = collectSecrets(authResult)
  const make = (fields: Omit<ModelProviderTestResult, 'provider' | 'protocol' | 'latencyMs'>): ModelProviderTestResult => ({
    provider: provider.id,
    protocol: 'dynamic',
    latencyMs: Date.now() - start,
    ...fields,
  })
  let capturedIds: string[] | undefined
  try {
    const ctx: RefreshModelsContext = {
      ...(authResult?.auth.apiKey !== undefined ? { credential: { type: 'api_key' as const, key: authResult.auth.apiKey } } : {}),
      allowNetwork: true,
      force: true,
      signal,
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      publish: async (pub) => {
        if (signal.aborted) return false
        if (pub.persist === null) capturedIds = []
        else if (pub.persist?.models) capturedIds = pub.persist.models.map((m) => m.id)
        return true
      },
    }
    await raceWithSignal(provider.refreshModels!(ctx), signal)
    if (signal.aborted) throw abortReasonError(signal)
    const unique = [...new Set(capturedIds ?? (provider.getAllModels ? provider.getAllModels() : provider.getModels()).map((m) => m.id))]
    const authenticated = authResult !== undefined ? true : null
    if (unique.length === 0) {
      return make({ ok: false, status: 'model_unavailable', reachable: true, authenticated, modelCount: 0, discoveredModels: [], message: `Connected to dynamic provider '${provider.id}', but 0 models are currently available.` })
    }
    return make({ ok: true, status: 'ok', reachable: true, authenticated, modelCount: unique.length, discoveredModels: unique.slice(0, MAX_DISCOVERED_MODELS), message: `Connected; ${unique.length} dynamic models available.` })
  } catch (err) {
    const message = redactDiagnostic(err instanceof Error ? err.message : String(err), stash, extraSecrets)
    if (isTimeoutOrAbort(err, signal) || isNetworkUnreachable(err)) {
      return make({ ok: false, status: 'unreachable', reachable: false, authenticated: null, message })
    }
    const isAuth = /\b(401|403|unauthorized|forbidden|invalid api key|auth)\b/i.test(message)
    return make({ ok: false, status: isAuth ? 'auth_failed' : 'endpoint_error', reachable: true, authenticated: isAuth ? false : null, message })
  }
}

export async function probeProviderConnection(input: ProbeProviderConnectionInput): Promise<ModelProviderTestResult> {
  const { providerId, models, customConfig, isRuntimeProvider = false, stash, fetchImpl = globalThis.fetch, signal: parentSignal, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, maxResponseBytes = MAX_PROBE_RESPONSE_BYTES } = input
  const cleanId = providerId.trim()
  const provider = models.getProvider(cleanId)
  if (!provider) throw new HelmxError('model_provider_not_found', `Provider '${cleanId}' is not registered or is disabled`, 404)

  const start = Date.now()
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal
  const make = (protocol: string, fields: Omit<ModelProviderTestResult, 'provider' | 'protocol' | 'latencyMs'>): ModelProviderTestResult => ({
    provider: cleanId,
    protocol,
    latencyMs: Date.now() - start,
    ...fields,
  })

  let authResult: AuthResult | undefined
  try {
    authResult = await raceWithSignal(models.getAuth(cleanId, { signal }), signal)
  } catch (err) {
    const message = redactDiagnostic(err instanceof Error ? err.message : String(err), stash, [])
    const net = isTimeoutOrAbort(err, signal) || isNetworkUnreachable(err)
    return make(customConfig?.protocol ?? cleanId, { ok: false, status: net ? 'unreachable' : 'auth_failed', reachable: false, authenticated: net ? null : false, message })
  }

  if (authResult === undefined && !(customConfig?.enabled) && !isRuntimeProvider) {
    throw new HelmxError('model_provider_not_configured', `Provider '${cleanId}' is not configured; save credentials or gateway configuration before testing`, 400)
  }
  if (typeof provider.refreshModels === 'function') {
    return probeDynamicProvider(provider, authResult, stash, signal, start)
  }

  const configuredModels = models.getModels(cleanId)
  const spec = resolveProbeSpec(provider, configuredModels, customConfig, authResult)
  if (spec.kind === 'unsupported') {
    return make(spec.protocol, { ok: false, status: 'unsupported', reachable: false, authenticated: authResult !== undefined ? true : null, message: spec.reason })
  }

  const extraSecrets = collectSecrets(authResult)
  let response: Response
  try {
    response = await raceWithSignal(fetchImpl(spec.url, { method: 'GET', headers: spec.headers, redirect: 'manual', signal }), signal)
  } catch (err) {
    return make(spec.protocol, { ok: false, status: 'unreachable', reachable: false, authenticated: null, message: redactDiagnostic(err instanceof Error ? err.message : String(err), stash, extraSecrets) })
  }

  if ((response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect') {
    await response.body?.cancel().catch(() => {})
    return make(spec.protocol, { ok: false, status: 'endpoint_error', reachable: true, authenticated: null, message: `Endpoint returned HTTP ${response.status} redirect; redirects are blocked so credentials are never forwarded across origins.` })
  }

  let bodyText = ''
  try {
    bodyText = await readBoundedText(response, maxResponseBytes, signal)
  } catch (err) {
    const message = redactDiagnostic(err instanceof Error ? err.message : String(err), stash, extraSecrets)
    const tooLarge = err instanceof HelmxError && err.code === 'probe_payload_too_large'
    const net = !tooLarge && (isTimeoutOrAbort(err, signal) || isNetworkUnreachable(err))
    return make(spec.protocol, { ok: false, status: net ? 'unreachable' : 'endpoint_error', reachable: !net, authenticated: null, message })
  }

  const snippet = redactDiagnostic(classifyHttpFailureMessage(response.status, bodyText), stash, extraSecrets)
  if (response.status === 401 || response.status === 403 || (response.status === 400 && /API_KEY_INVALID|invalid api key|api key not valid/i.test(bodyText))) {
    return make(spec.protocol, { ok: false, status: 'auth_failed', reachable: true, authenticated: false, message: snippet })
  }
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    return make(spec.protocol, { ok: false, status: 'unsupported', reachable: true, authenticated: null, message: `Endpoint reached (HTTP ${response.status}), but this URL does not expose a read-only model catalog endpoint (${spec.protocol}).` })
  }
  if (!response.ok) {
    return make(spec.protocol, { ok: false, status: 'endpoint_error', reachable: true, authenticated: null, message: snippet })
  }

  let parsedJson: unknown
  try {
    parsedJson = bodyText.trim() ? JSON.parse(bodyText) : {}
  } catch {
    return make(spec.protocol, { ok: false, status: 'endpoint_error', reachable: true, authenticated: null, message: 'Endpoint returned HTTP 200 but the response body was not valid JSON catalog output.' })
  }

  const catalog = extractDiscoveredModels(parsedJson)
  if (!catalog) {
    return make(spec.protocol, { ok: false, status: 'endpoint_error', reachable: true, authenticated: null, message: 'Endpoint returned HTTP 200 without a recognized model catalog array (data/models).' })
  }

  const expectedIds = customConfig ? customConfig.models : configuredModels.map((m) => m.id)
  const matchedCount = expectedIds.filter((id) => catalog.allIds.has(id)).length
  const matchInfo = expectedIds.length > 0 ? { matchedConfiguredModels: matchedCount, configuredModelCount: expectedIds.length } : {}

  if (catalog.totalCount === 0) {
    return make(spec.protocol, { ok: false, status: 'model_unavailable', reachable: true, authenticated: true, modelCount: 0, discoveredModels: [], ...matchInfo, message: 'Connected and authenticated, but the endpoint returned 0 available models.' })
  }
  if (customConfig && customConfig.models.length > 0 && matchedCount === 0) {
    return make(spec.protocol, { ok: false, status: 'model_unavailable', reachable: true, authenticated: true, modelCount: catalog.totalCount, discoveredModels: catalog.sampleIds, matchedConfiguredModels: 0, configuredModelCount: customConfig.models.length, message: `Catalog reachable (${catalog.totalCount} remote models), but none of the ${customConfig.models.length} configured model IDs matched.` })
  }
  return make(spec.protocol, {
    ok: true,
    status: 'ok',
    reachable: true,
    authenticated: true,
    modelCount: catalog.totalCount,
    discoveredModels: catalog.sampleIds,
    ...matchInfo,
    message:
      customConfig && customConfig.models.length > 0
        ? `Connected; ${catalog.totalCount} remote models (${matchedCount}/${customConfig.models.length} configured matched).`
        : `Connected; ${catalog.totalCount} models listed by provider catalog.`,
  })
}
