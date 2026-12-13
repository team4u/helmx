/**
 * Read-only provider connection, authentication, and model catalog availability probe.
 *
 * Security invariants:
 * - Targets strictly user-configured or explicitly enabled registered providers (never arbitrary URLs).
 * - Never sends generation/inference requests (uses read-only catalog endpoints or read-only dynamic refresh).
 * - Rejects redirects (`redirect: 'manual'`) so credentials never forward across origins.
 * - Enforces request timeout and bounded response body reads.
 * - Redacts all resolved credentials and token patterns from diagnostics.
 */
import type { Api, AuthResult, Model, Models, Provider, RefreshModelsContext } from '@earendil-works/pi-ai'
import type { ModelProviderTestResult, ProviderConfig } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import type { SecretStash } from '../services/index.js'

const DEFAULT_PROBE_TIMEOUT_MS = 10_000
const MAX_PROBE_RESPONSE_BYTES = 1_048_576
const MAX_DISCOVERED_MODELS = 50
const ANTHROPIC_API_VERSION = '2023-06-01'

const UNSUPPORTED_PROVIDER_IDS = new Set([
  'amazon-bedrock',
  'google-vertex',
  'azure',
  'openai-codex',
  'github-copilot',
  'cloudflare-workers-ai',
  'cloudflare-ai-gateway',
  'opencode',
  'opencode-go',
  'typesafe',
])

const UNSUPPORTED_APIS = new Set([
  'bedrock-converse-stream',
  'google-vertex',
  'azure-openai-responses',
  'openai-codex-responses',
])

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
  const out: string[] = []
  if (!authResult) return out
  if (typeof authResult.auth.apiKey === 'string' && authResult.auth.apiKey.trim().length >= 4) {
    out.push(authResult.auth.apiKey.trim())
  }
  if (authResult.auth.headers) {
    for (const val of Object.values(authResult.auth.headers)) {
      if (typeof val === 'string' && val.trim().length >= 4) {
        out.push(val.trim())
      }
    }
  }
  return out
}

function redactDiagnosticText(raw: string, stash: SecretStash, extraSecrets: ReadonlyArray<string>): string {
  let out = stash.redact(raw)
  for (const secret of extraSecrets) {
    if (secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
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

function joinEndpointPath(baseUrl: string, suffix: string, query?: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '')
  const cleanSuffix = suffix.replace(/^\/+/, '')
  const url = new URL(`${cleanBase}/${cleanSuffix}`)
  if (query) url.search = query
  return url.toString()
}

function buildAnthropicModelsUrl(baseUrl: string): string {
  const parsed = normalizeUrlBase(baseUrl)
  const pathname = parsed.pathname.replace(/\/+$/, '')
  const modelsPath = pathname.endsWith('/v1') ? `${pathname}/models` : `${pathname}/v1/models`
  parsed.pathname = modelsPath.startsWith('/') ? modelsPath : `/${modelsPath}`
  parsed.search = '?limit=100'
  return parsed.toString()
}

function buildMistralModelsUrl(baseUrl: string): string {
  const parsed = normalizeUrlBase(baseUrl)
  const pathname = parsed.pathname.replace(/\/+$/, '')
  const modelsPath = pathname.endsWith('/v1') ? `${pathname}/models` : `${pathname}/v1/models`
  parsed.pathname = modelsPath.startsWith('/') ? modelsPath : `/${modelsPath}`
  return parsed.toString()
}

function resolveBaseHeaders(provider: Provider, authResult: AuthResult | undefined): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (provider.headers) {
    for (const [k, v] of Object.entries(provider.headers)) {
      if (typeof v === 'string') headers[k] = v
    }
  }
  if (authResult?.auth.headers) {
    for (const [k, v] of Object.entries(authResult.auth.headers)) {
      if (typeof v === 'string') headers[k] = v
    }
  }
  return headers
}

function hasHeaderCaseInsensitive(headers: Readonly<Record<string, string>>, target: string): boolean {
  const lower = target.toLowerCase()
  return Object.keys(headers).some((k) => k.toLowerCase() === lower)
}

function resolveProbeSpec(
  provider: Provider,
  configuredModels: ReadonlyArray<Model<Api>>,
  customConfig: ProviderConfig | undefined,
  authResult: AuthResult | undefined,
): ProbeSpec {
  const primaryApi =
    customConfig !== undefined
      ? customConfig.protocol === 'anthropic'
        ? 'anthropic-messages'
        : 'openai-completions'
      : configuredModels[0]?.api

  if (!customConfig && (UNSUPPORTED_PROVIDER_IDS.has(provider.id) || (primaryApi && UNSUPPORTED_APIS.has(primaryApi)))) {
    return {
      kind: 'unsupported',
      protocol: primaryApi ?? provider.id,
      reason: `Provider '${provider.id}' uses '${primaryApi ?? provider.id}' without a standardized read-only model catalog endpoint.`,
    }
  }

  const baseUrl = authResult?.auth.baseUrl ?? provider.baseUrl
  if (!baseUrl) {
    return {
      kind: 'unsupported',
      protocol: primaryApi ?? provider.id,
      reason: `Provider '${provider.id}' does not expose a base URL for catalog probing.`,
    }
  }

  normalizeUrlBase(baseUrl)
  const headers = resolveBaseHeaders(provider, authResult)
  const apiKey = authResult?.auth.apiKey?.trim()

  if (customConfig?.protocol === 'anthropic' || primaryApi === 'anthropic-messages') {
    if (apiKey && !hasHeaderCaseInsensitive(headers, 'x-api-key') && !hasHeaderCaseInsensitive(headers, 'authorization')) {
      headers['x-api-key'] = apiKey
    }
    if (!hasHeaderCaseInsensitive(headers, 'anthropic-version')) {
      headers['anthropic-version'] = ANTHROPIC_API_VERSION
    }
    return { kind: 'http', protocol: 'anthropic', url: buildAnthropicModelsUrl(baseUrl), headers }
  }

  if (primaryApi === 'google-generative-ai') {
    if (apiKey && !hasHeaderCaseInsensitive(headers, 'x-goog-api-key') && !hasHeaderCaseInsensitive(headers, 'authorization')) {
      headers['x-goog-api-key'] = apiKey
    }
    return {
      kind: 'http',
      protocol: 'google-generative-ai',
      url: joinEndpointPath(baseUrl, 'models', '?pageSize=100'),
      headers,
    }
  }

  if (provider.id === 'openrouter') {
    if (apiKey && !hasHeaderCaseInsensitive(headers, 'authorization')) {
      headers['authorization'] = `Bearer ${apiKey}`
    }
    const path = hasHeaderCaseInsensitive(headers, 'authorization') ? 'models/user' : 'models'
    return { kind: 'http', protocol: 'openrouter', url: joinEndpointPath(baseUrl, path), headers }
  }

  if (provider.id === 'mistral' || primaryApi === 'mistral-conversations') {
    if (apiKey && !hasHeaderCaseInsensitive(headers, 'authorization')) {
      headers['authorization'] = `Bearer ${apiKey}`
    }
    return { kind: 'http', protocol: 'mistral', url: buildMistralModelsUrl(baseUrl), headers }
  }

  if (apiKey && !hasHeaderCaseInsensitive(headers, 'authorization')) {
    headers['authorization'] = `Bearer ${apiKey}`
  }
  return {
    kind: 'http',
    protocol: primaryApi ?? 'openai-completions',
    url: joinEndpointPath(baseUrl, 'models'),
    headers,
  }
}

async function readBoundedText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const lengthHeader = response.headers.get('content-length')
  if (lengthHeader !== null) {
    const parsedLength = Number(lengthHeader)
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new HelmxError('probe_payload_too_large', `Catalog response exceeded ${maxBytes} byte limit`, 502)
    }
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  const decoder = new TextDecoder()
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {})
        throw signal.reason instanceof Error ? signal.reason : new Error('Connection test aborted')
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
    if (signal.aborted) {
      await reader.cancel().catch(() => {})
    }
    throw err
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return decoder.decode(merged)
}

function extractDiscoveredModels(payload: unknown): { totalCount: number; sampleIds: string[]; allIds: Set<string> } | null {
  let rawEntries: unknown[] | undefined
  if (Array.isArray(payload)) {
    rawEntries = payload
  } else if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    if (Array.isArray(record['data'])) rawEntries = record['data']
    else if (Array.isArray(record['models'])) rawEntries = record['models']
  }
  if (!rawEntries) return null

  const seen = new Set<string>()
  const ordered: string[] = []
  for (const item of rawEntries) {
    if (typeof item === 'string' && item.trim() !== '') {
      const id = item.trim()
      if (!seen.has(id)) {
        seen.add(id)
        ordered.push(id)
      }
      continue
    }
    if (item !== null && typeof item === 'object') {
      const obj = item as Record<string, unknown>
      const rawId =
        typeof obj['id'] === 'string'
          ? obj['id']
          : typeof obj['name'] === 'string'
            ? obj['name']
            : undefined
      if (rawId && rawId.trim() !== '') {
        const clean = rawId.trim().replace(/^models\//, '')
        if (!seen.has(clean)) {
          seen.add(clean)
          ordered.push(clean)
        }
      }
    }
  }
  return { totalCount: ordered.length, sampleIds: ordered.slice(0, MAX_DISCOVERED_MODELS), allIds: seen }
}

function combineProbeSignals(timeoutMs: number, parentSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal
}

function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException(String(signal.reason ?? 'Connection test aborted'), 'AbortError')
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReasonError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReasonError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

function isTimeoutOrAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  let cur: unknown = err
  for (let depth = 0; depth < 6 && cur !== undefined && cur !== null; depth += 1) {
    if (cur instanceof Error) {
      if (cur.name === 'TimeoutError' || cur.name === 'AbortError') return true
      const code = (cur as { code?: unknown }).code
      if (code === 'ABORT_ERR' || code === 'ETIMEDOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
        return true
      }
      if (/\b(timeout|timed out|aborted)\b/i.test(cur.message)) return true
      cur = cur.cause
      continue
    }
    break
  }
  return false
}

function isNetworkUnreachableError(err: unknown): boolean {
  let cur: unknown = err
  for (let depth = 0; depth < 6 && cur !== undefined && cur !== null; depth += 1) {
    if (cur instanceof Error) {
      const code = (cur as { code?: unknown }).code
      if (
        code === 'ECONNREFUSED' ||
        code === 'ENOTFOUND' ||
        code === 'ECONNRESET' ||
        code === 'EHOSTUNREACH' ||
        code === 'ENETUNREACH' ||
        code === 'EAI_AGAIN'
      ) {
        return true
      }
      if (/\b(ECONNREFUSED|ENOTFOUND|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|fetch failed)\b/i.test(cur.message)) {
        return true
      }
      cur = cur.cause
      continue
    }
    break
  }
  return false
}

const MAX_HTTP_EXCERPT_CHARS = 120

function extractJsonErrorExcerpt(trimmed: string): string | undefined {
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      const nestedError = rec['error']
      const raw =
        nestedError !== null && typeof nestedError === 'object' && typeof (nestedError as Record<string, unknown>)['message'] === 'string'
          ? ((nestedError as Record<string, unknown>)['message'] as string)
          : typeof nestedError === 'string'
            ? nestedError
            : typeof rec['message'] === 'string'
              ? (rec['message'] as string)
              : typeof rec['detail'] === 'string'
                ? (rec['detail'] as string)
                : undefined
      if (raw !== undefined) {
        const clean = raw.replace(/\s+/g, ' ').trim()
        return clean.length > MAX_HTTP_EXCERPT_CHARS ? `${clean.slice(0, MAX_HTTP_EXCERPT_CHARS)}…` : clean
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

function classifyHttpFailureMessage(status: number, bodyText: string): string {
  const trimmed = bodyText.trim()
  if (!trimmed) return `HTTP ${status}`
  const jsonExcerpt = extractJsonErrorExcerpt(trimmed)
  if (jsonExcerpt) return `HTTP ${status}: ${jsonExcerpt}`
  // Suppress raw HTML/XML error pages or large structured dumps from leaking into diagnostics.
  if (/^(?:<!doctype|<html|<head|<body|<\?xml)/i.test(trimmed) || /<[a-z!/][^>]*>/i.test(trimmed)) {
    return `HTTP ${status}`
  }
  const singleLine = trimmed.replace(/\s+/g, ' ')
  const capped = singleLine.length > MAX_HTTP_EXCERPT_CHARS ? `${singleLine.slice(0, MAX_HTTP_EXCERPT_CHARS)}…` : singleLine
  return `HTTP ${status}: ${capped}`
}

function isGoogleInvalidKeyResponse(status: number, bodyText: string): boolean {
  return (
    status === 400 &&
    /API_KEY_INVALID|invalid api key|api key not valid/i.test(bodyText)
  )
}

async function probeDynamicProvider(
  provider: Provider,
  authResult: AuthResult | undefined,
  stash: SecretStash,
  signal: AbortSignal,
  start: number,
): Promise<ModelProviderTestResult> {
  const extraSecrets = collectSecrets(authResult)
  let capturedIds: string[] | undefined

  try {
    const credential =
      authResult?.auth.apiKey !== undefined
        ? ({ type: 'api_key' as const, key: authResult.auth.apiKey })
        : undefined
    const ctx: RefreshModelsContext = {
      ...(credential !== undefined ? { credential } : {}),
      allowNetwork: true,
      force: true,
      signal,
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      // Read-only test: observe returned catalog without writing `modelsStore` or mutating provider memory.
      publish: async (publication) => {
        if (signal.aborted) return false
        if (publication.persist === null) {
          capturedIds = []
        } else if (publication.persist?.models) {
          capturedIds = publication.persist.models.map((m) => m.id)
        }
        return true
      },
    }
    await raceWithSignal(provider.refreshModels!(ctx), signal)
    if (signal.aborted) {
      throw abortReasonError(signal)
    }
    const liveIds =
      capturedIds ??
      (provider.getAllModels ? provider.getAllModels() : provider.getModels()).map((m) => m.id)
    const unique = [...new Set(liveIds)]
    const latencyMs = Date.now() - start
    if (unique.length === 0) {
      return {
        provider: provider.id,
        ok: false,
        status: 'model_unavailable',
        reachable: true,
        authenticated: authResult !== undefined ? true : null,
        modelCount: 0,
        discoveredModels: [],
        latencyMs,
        protocol: 'dynamic',
        message: `Connected to dynamic provider '${provider.id}', but 0 models are currently available.`,
      }
    }
    return {
      provider: provider.id,
      ok: true,
      status: 'ok',
      reachable: true,
      authenticated: authResult !== undefined ? true : null,
      modelCount: unique.length,
      discoveredModels: unique.slice(0, MAX_DISCOVERED_MODELS),
      latencyMs,
      protocol: 'dynamic',
      message: `Connected; ${unique.length} dynamic models available.`,
    }
  } catch (err) {
    const msg = redactDiagnosticText(err instanceof Error ? err.message : String(err), stash, extraSecrets)
    const latencyMs = Date.now() - start
    if (isTimeoutOrAbortError(err, signal) || isNetworkUnreachableError(err)) {
      return {
        provider: provider.id,
        ok: false,
        status: 'unreachable',
        reachable: false,
        authenticated: null,
        latencyMs,
        protocol: 'dynamic',
        message: msg,
      }
    }
    const isAuthErr = /\b(401|403|unauthorized|forbidden|invalid api key|auth)\b/i.test(msg)
    return {
      provider: provider.id,
      ok: false,
      status: isAuthErr ? 'auth_failed' : 'endpoint_error',
      reachable: true,
      authenticated: isAuthErr ? false : null,
      latencyMs,
      protocol: 'dynamic',
      message: msg,
    }
  }
}

export async function probeProviderConnection(input: ProbeProviderConnectionInput): Promise<ModelProviderTestResult> {
  const {
    providerId,
    models,
    customConfig,
    isRuntimeProvider = false,
    stash,
    fetchImpl = globalThis.fetch,
    signal: parentSignal,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    maxResponseBytes = MAX_PROBE_RESPONSE_BYTES,
  } = input

  const cleanId = providerId.trim()
  const provider = models.getProvider(cleanId)
  if (!provider) {
    throw new HelmxError('model_provider_not_found', `Provider '${cleanId}' is not registered or is disabled`, 404)
  }

  const start = Date.now()
  const signal = combineProbeSignals(timeoutMs, parentSignal)

  let authResult: AuthResult | undefined
  try {
    authResult = await raceWithSignal(models.getAuth(cleanId, { signal }), signal)
  } catch (err) {
    const startMsg = redactDiagnosticText(err instanceof Error ? err.message : String(err), stash, [])
    const latencyMs = Date.now() - start
    const isTimeoutOrNet = isTimeoutOrAbortError(err, signal) || isNetworkUnreachableError(err)
    return {
      provider: cleanId,
      ok: false,
      status: isTimeoutOrNet ? 'unreachable' : 'auth_failed',
      reachable: false,
      authenticated: isTimeoutOrNet ? null : false,
      latencyMs,
      protocol: customConfig?.protocol ?? cleanId,
      message: startMsg,
    }
  }

  const isDynamic = typeof provider.refreshModels === 'function'
  const isCustomEnabled = customConfig !== undefined && customConfig.enabled
  if (authResult === undefined && !isCustomEnabled && !isRuntimeProvider) {
    throw new HelmxError(
      'model_provider_not_configured',
      `Provider '${cleanId}' is not configured; save credentials or gateway configuration before testing`,
      400,
    )
  }

  if (isDynamic) {
    return probeDynamicProvider(provider, authResult, stash, signal, start)
  }

  const configuredModels = models.getModels(cleanId)
  const spec = resolveProbeSpec(provider, configuredModels, customConfig, authResult)
  if (spec.kind === 'unsupported') {
    return {
      provider: cleanId,
      ok: false,
      status: 'unsupported',
      reachable: false,
      authenticated: authResult !== undefined ? true : null,
      latencyMs: Date.now() - start,
      protocol: spec.protocol,
      message: spec.reason,
    }
  }

  const extraSecrets = collectSecrets(authResult)

  let response: Response
  try {
    response = await raceWithSignal(
      fetchImpl(spec.url, {
        method: 'GET',
        headers: spec.headers,
        redirect: 'manual',
        signal,
      }),
      signal,
    )
  } catch (err) {
    const msg = redactDiagnosticText(err instanceof Error ? err.message : String(err), stash, extraSecrets)
    return {
      provider: cleanId,
      ok: false,
      status: 'unreachable',
      reachable: false,
      authenticated: null,
      latencyMs: Date.now() - start,
      protocol: spec.protocol,
      message: msg,
    }
  }

  if ((response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect') {
    await response.body?.cancel().catch(() => {})
    return {
      provider: cleanId,
      ok: false,
      status: 'endpoint_error',
      reachable: true,
      authenticated: null,
      latencyMs: Date.now() - start,
      protocol: spec.protocol,
      message: `Endpoint returned HTTP ${response.status} redirect; redirects are blocked so credentials are never forwarded across origins.`,
    }
  }

  let bodyText = ''
  try {
    bodyText = await readBoundedText(response, maxResponseBytes, signal)
  } catch (err) {
    const msg = redactDiagnosticText(err instanceof Error ? err.message : String(err), stash, extraSecrets)
    const isPayloadTooLarge = err instanceof HelmxError && err.code === 'probe_payload_too_large'
    const isTimeoutOrNet = !isPayloadTooLarge && (isTimeoutOrAbortError(err, signal) || isNetworkUnreachableError(err))
    return {
      provider: cleanId,
      ok: false,
      status: isTimeoutOrNet ? 'unreachable' : 'endpoint_error',
      reachable: !isTimeoutOrNet,
      authenticated: null,
      latencyMs: Date.now() - start,
      protocol: spec.protocol,
      message: msg,
    }
  }

  const latencyMs = Date.now() - start
  const redactedSnippet = redactDiagnosticText(classifyHttpFailureMessage(response.status, bodyText), stash, extraSecrets)

  if (response.status === 401 || response.status === 403 || isGoogleInvalidKeyResponse(response.status, bodyText)) {
    return {
      provider: cleanId,
      ok: false,
      status: 'auth_failed',
      reachable: true,
      authenticated: false,
      latencyMs,
      protocol: spec.protocol,
      message: redactedSnippet,
    }
  }

  if (response.status === 404 || response.status === 405 || response.status === 501) {
    return {
      provider: cleanId,
      ok: false,
      status: 'unsupported',
      reachable: true,
      authenticated: null,
      latencyMs,
      protocol: spec.protocol,
      message: `Endpoint reached (HTTP ${response.status}), but this URL does not expose a read-only model catalog endpoint (${spec.protocol}).`,
    }
  }

  if (!response.ok) {
    return {
      provider: cleanId,
      ok: false,
      status: 'endpoint_error',
      reachable: true,
      authenticated: null,
      latencyMs,
      protocol: spec.protocol,
      message: redactedSnippet,
    }
  }

  let parsedJson: unknown
  try {
    parsedJson = bodyText.trim() ? JSON.parse(bodyText) : {}
  } catch {
    return {
      provider: cleanId,
      ok: false,
      status: 'endpoint_error',
      reachable: true,
      authenticated: null,
      latencyMs,
      protocol: spec.protocol,
      message: 'Endpoint returned HTTP 200 but the response body was not valid JSON catalog output.',
    }
  }

  const catalog = extractDiscoveredModels(parsedJson)
  if (!catalog) {
    return {
      provider: cleanId,
      ok: false,
      status: 'endpoint_error',
      reachable: true,
      authenticated: null,
      latencyMs,
      protocol: spec.protocol,
      message: 'Endpoint returned HTTP 200 without a recognized model catalog array (data/models).',
    }
  }

  const expectedIds = customConfig ? customConfig.models : configuredModels.map((m) => m.id)
  const matchedCount = expectedIds.filter((id) => catalog.allIds.has(id)).length

  if (catalog.totalCount === 0) {
    return {
      provider: cleanId,
      ok: false,
      status: 'model_unavailable',
      reachable: true,
      authenticated: true,
      modelCount: 0,
      discoveredModels: [],
      ...(expectedIds.length > 0 ? { matchedConfiguredModels: 0, configuredModelCount: expectedIds.length } : {}),
      latencyMs,
      protocol: spec.protocol,
      message: `Connected and authenticated, but the endpoint returned 0 available models.`,
    }
  }

  if (customConfig && customConfig.models.length > 0 && matchedCount === 0) {
    return {
      provider: cleanId,
      ok: false,
      status: 'model_unavailable',
      reachable: true,
      authenticated: true,
      modelCount: catalog.totalCount,
      discoveredModels: catalog.sampleIds,
      matchedConfiguredModels: 0,
      configuredModelCount: customConfig.models.length,
      latencyMs,
      protocol: spec.protocol,
      message: `Catalog reachable (${catalog.totalCount} remote models), but none of the ${customConfig.models.length} configured model IDs matched.`,
    }
  }

  return {
    provider: cleanId,
    ok: true,
    status: 'ok',
    reachable: true,
    authenticated: true,
    modelCount: catalog.totalCount,
    discoveredModels: catalog.sampleIds,
    ...(expectedIds.length > 0 ? { matchedConfiguredModels: matchedCount, configuredModelCount: expectedIds.length } : {}),
    latencyMs,
    protocol: spec.protocol,
    message:
      customConfig && customConfig.models.length > 0
        ? `Connected; ${catalog.totalCount} remote models (${matchedCount}/${customConfig.models.length} configured matched).`
        : `Connected; ${catalog.totalCount} models listed by provider catalog.`,
  }
}
