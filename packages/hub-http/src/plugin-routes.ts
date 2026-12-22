/**
 * Plugin HTTP routes: channel tickets, compiled `client.mjs`, dynamic `routes/` dispatch
 * (with `liveTasks` stream tracking, bounded decompression, and SecretStash redaction),
 * plus `/api/actions` manifest listing and invocation.
 */
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { HelmxError, isPluginSummaryActive, redactJsonValue, type PluginManagementPort } from '@helmx/protocol'
import { parseActionInvokeBody, parseActionInvokeIntent, requireIdParam, ValidationError, type PluginHost, type SecretStash, type SessionDocEventHub } from '@helmx/kernel'
import { CORE_OPERATION_BY_ACTION } from './core-operation-router.js'
import {
  compressGzip,
  concatUint8Arrays,
  decodeSegment,
  errorResponse,
  findPluginRoute,
  jsonOk,
  markStreamingJsonBody,
  readOptionalJsonBody,
  readBoundedChunks,
  readJsonBody,
  routeNotFound,
  stitchRemainingStream,
  type JsonRedactor,
  type RouteContext,
} from './http-utils.js'
import { assertProcessRequestAuth, assertScopedProcessActionAllowed, isActionAllowedByProcessScope, isScopedProcessToken } from './process-auth.js'
import { sessionDocEventsResponse } from './special-routes.js'

export type PluginRoutesHost = Pick<
  PluginHost,
  | 'list' | 'get' | 'getManifest' | 'listConfigCatalog' | 'enable' | 'disable'
  | 'listActions' | 'invokeAction' | 'getConfig' | 'getConfigSchema' | 'getConfigSources'
  | 'setConfig' | 'listRoutes' | 'getPublicDoc' | 'getPublicSessionDoc' | 'getClientModule'
  | 'beginTask' | 'endTask' | 'assertConversationActionGuard'
  | 'issueChannelTicket' | 'consumeChannelTicket' | 'getChannelConfig'
>
export type PluginRoutesStash = Pick<SecretStash, 'redact'> & Partial<Pick<SecretStash, 'createStreamingRedactor'>>
export interface PluginRoutesTarget {
  readonly plugins: PluginRoutesHost
  readonly pluginManagement?: PluginManagementPort
  readonly sessionDocEvents: Pick<SessionDocEventHub, 'seq' | 'openStream'>
  readonly stash?: PluginRoutesStash
}

export const PLUGIN_ROUTE_JSON_REDACT_MAX_BYTES = 4 * 1024 * 1024
const PLUGIN_ROUTE_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024
type CompressedEncoding = 'gzip' | 'x-gzip' | 'deflate' | 'br'

export async function handlePluginSpecialRoute(ctx: RouteContext, kernel: PluginRoutesTarget, redactor: JsonRedactor | undefined): Promise<Response | undefined> {
  const { method, segments } = ctx
  const [, second, third, fourth, fifth] = segments
  if (second === undefined) return undefined
  if (third === 'channels' && fourth !== undefined && fifth === 'ticket' && segments.length === 5 && method === 'POST') {
    if (ctx.authKind !== 'user') return errorResponse(redactor, 403, 'forbidden', 'channel ticket issuance requires user authentication')
    const rawScope = await readOptionalJsonBody(ctx.request)
    return jsonOk(redactor, await kernel.plugins.issueChannelTicket(requireIdParam(second, 'pluginId'), requireIdParam(fourth, 'channelId'), rawScope, { authKind: 'user' }))
  }
  if (third === 'docs' && fourth !== undefined && fifth === 'events' && segments.length === 5 && method === 'GET') {
    return sessionDocEventsResponse(ctx, kernel, requireIdParam(second, 'pluginId'), decodeSegment(fourth))
  }
  if (third === 'client.mjs' && (method === 'GET' || method === 'HEAD') && fourth === undefined) {
    return serveClientModule(ctx, kernel, requireIdParam(second, 'pluginId'))
  }
  if (third === 'routes') {
    requireIdParam(second, 'pluginId')
    return dispatchPluginRoute(kernel, redactor, ctx.request, method, segments)
  }
  return undefined
}

export async function handleActionsDomain(ctx: RouteContext, kernel: Pick<PluginRoutesTarget, 'plugins'>, redactor: JsonRedactor | undefined): Promise<Response> {
  const { method, segments } = ctx
  const [, second, third, fourth] = segments
  if (second === undefined && method === 'GET') {
    const actions = await kernel.plugins.listActions()
    return jsonOk(redactor, ctx.authKind === 'process' && isScopedProcessToken(ctx.processScope)
      ? actions.filter((a) => a.visibility === 'public' && isActionAllowedByProcessScope(ctx.processScope, a.pluginId, a.id))
      : actions.filter((a) => a.visibility !== 'internal'))
  }
  const pluginId = requireIdParam(second ?? '', 'pluginId')
  const actionId = requireIdParam(third ?? '', 'actionId')
  if (method !== 'POST' || fourth !== undefined) return routeNotFound(redactor)

  const isScoped = ctx.authKind === 'process' && isScopedProcessToken(ctx.processScope)
  if (ctx.authKind === 'process') {
    let cachedActions: Awaited<ReturnType<PluginRoutesHost['listActions']>> | undefined
    const findAction = async () => (cachedActions ??= await kernel.plugins.listActions()).find((a) => a.pluginId === pluginId && a.id === actionId)
    if (isScoped) {
      assertScopedProcessActionAllowed(ctx, pluginId, actionId)
      const target = await findAction()
      if (target && target.visibility !== 'public') {
        throw new HelmxError('process_token_action_forbidden', `Scoped process token cannot invoke non-public action ${pluginId}.${actionId}`, 403, {
          pluginId, actionId, visibility: target.visibility,
          ...(ctx.processScope?.principal !== undefined ? { principal: ctx.processScope.principal } : {}),
        })
      }
    }
    const coreOp = CORE_OPERATION_BY_ACTION.get(`${pluginId}:${actionId}`)
    if (coreOp) {
      await assertProcessRequestAuth(ctx, coreOp.http.processAuth ?? 'allow', {
        pluginId, actionId, idempotent: coreOp.http.method === 'GET' || (coreOp.action !== false && coreOp.action.idempotent === true),
      })
    } else if (ctx.processScope?.conversationId !== undefined) {
      await assertProcessRequestAuth(ctx, 'allow', { pluginId, actionId, idempotent: (await findAction())?.idempotent === true })
    }
  }

  const { input, conversationId: bodyConvId } = parseActionInvokeBody(await readJsonBody(ctx.request))
  // `intent` is a transport-level control parameter, never part of the action input. Strict parse: absent ≠ empty,
  // duplicates and any non-`query` value are rejected before dispatch instead of silently downgrading to "no intent".
  const intent = parseActionInvokeIntent(ctx.url.searchParams)
  const scopedConvId = ctx.authKind === 'process' ? ctx.processScope?.conversationId : undefined
  const convId = isScoped ? scopedConvId : (scopedConvId ?? bodyConvId)
  return jsonOk(redactor, await kernel.plugins.invokeAction(
    pluginId, actionId, input,
    convId !== undefined ? { conversationId: convId, ...(ctx.authKind === 'process' ? { signal: ctx.request.signal } : {}) } : undefined,
    {
      surface: 'http',
      ...(ctx.authKind !== undefined ? { authKind: ctx.authKind } : {}),
      ...(ctx.authKind === 'process' && ctx.processScope?.principal !== undefined ? { callerPrincipal: ctx.processScope.principal } : {}),
      ...(intent !== undefined ? { intent } : {}),
    },
  ))
}

async function serveClientModule(ctx: RouteContext, kernel: Pick<PluginRoutesTarget, 'plugins'>, pluginId: string): Promise<Response> {
  const { request, method, url } = ctx
  const moduleRef = url.searchParams.get('module')
  if (!moduleRef) throw new ValidationError('missing module query parameter (relative .ts/.tsx path under clientRoot)')
  if (moduleRef.length > 256 || moduleRef.includes('..') || moduleRef.startsWith('/') || moduleRef.includes('\\')) {
    throw new ValidationError('module must be a relative .ts/.tsx path inside clientRoot (absolute paths and .. are disallowed)')
  }
  const chunk = url.searchParams.get('chunk') ?? undefined
  const hash = url.searchParams.get('hash') ?? undefined
  if (chunk !== undefined && (!/^[A-Za-z0-9._-]+\.js$/.test(chunk) || chunk.includes('..'))) {
    throw new HelmxError('invalid_client_module', 'Invalid chunk name (must match /^[A-Za-z0-9._-]+\\.js$/ without ..)', 400)
  }
  const ifNoneMatch = request.headers.get('if-none-match')
  const probeMetaOnly = method === 'HEAD' || ifNoneMatch !== null
  const opts = { ...(chunk !== undefined ? { chunk } : {}), ...(hash !== undefined ? { hash } : {}) }
  let compiled = await kernel.plugins.getClientModule(pluginId, moduleRef, { ...opts, ...(probeMetaOnly ? { metadataOnly: true } : {}) })
  if (hash !== undefined && (!hash || hash !== compiled.contentHash)) {
    throw new HelmxError(
      chunk !== undefined ? 'client_chunk_stale' : 'client_module_stale',
      `plugin ${pluginId} client module ${moduleRef} hash (${hash}) does not match current artifact hash (${compiled.contentHash})`,
      409,
      { pluginId, module: moduleRef, ...(chunk !== undefined ? { chunk } : {}), hash, currentHash: compiled.contentHash },
    )
  }
  const etag = chunk !== undefined ? `"${compiled.contentHash}:${chunk}"` : `"${compiled.contentHash}"`
  const baseHeaders: Record<string, string> = {
    etag,
    'x-helmx-client-hash': compiled.contentHash,
    'cache-control': hash && hash === compiled.contentHash ? 'private, max-age=31536000, immutable' : 'private, no-cache',
    vary: 'Accept-Encoding',
  }
  if (ifNoneMatch === etag || ifNoneMatch === `W/${etag}`) return new Response(null, { status: 304, headers: baseHeaders })
  const headers: Record<string, string> = { 'content-type': 'text/javascript; charset=utf-8', ...baseHeaders }
  if (method === 'HEAD') return new Response(null, { status: 200, headers })
  if (probeMetaOnly && compiled.code === '') compiled = await kernel.plugins.getClientModule(pluginId, moduleRef, opts)
  if (/\bgzip\b/i.test(request.headers.get('accept-encoding') ?? '')) {
    headers['content-encoding'] = 'gzip'
    compiled.gzipped ??= await compressGzip(Buffer.from(compiled.code, 'utf8'))
    return new Response(compiled.gzipped as unknown as BodyInit, { status: 200, headers })
  }
  return new Response(compiled.code, { status: 200, headers })
}

async function trackReadableStream(body: ReadableStream<Uint8Array>, signal: AbortSignal | undefined, onEnd: () => void): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader()
  const buffered: Uint8Array[] = []
  let inFlight: Promise<void> | null = null, closed = false, errored = false, finished = false, streamError: unknown
  const finish = () => { if (!finished) { finished = true; signal?.removeEventListener('abort', onAbort); onEnd() } }
  const onAbort = () => { buffered.length = 0; closed = true; finish(); void reader.cancel(signal?.reason).catch(() => {}) }
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }) }

  const startRead = (): Promise<void> => {
    if (inFlight) return inFlight
    if (closed || errored) return Promise.resolve()
    return (inFlight = reader.read().then(
      (res) => { inFlight = null; if (!closed) { if (res.done) { closed = true; finish() } else if (res.value) buffered.push(res.value) } },
      (err) => { inFlight = null; if (!closed) { errored = true; streamError = err; finish() } },
    ))
  }

  if (!finished) {
    void startRead(); await Promise.resolve(); await Promise.resolve()
    if (!inFlight && !closed && !errored && buffered.length === 1) { void startRead(); await Promise.resolve(); await Promise.resolve() }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (buffered.length > 0) {
          controller.enqueue(buffered.shift()!)
          if (buffered.length === 0 && closed) { controller.close(); finish() }
          return
        }
        if (errored) { finish(); controller.error(streamError); return }
        if (closed) { finish(); controller.close(); return }
        await startRead()
      }
    },
    async cancel(reason) { buffered.length = 0; closed = true; finish(); await reader.cancel(reason).catch(() => {}) },
  })
}

async function dispatchPluginRoute(
  kernel: Pick<PluginRoutesTarget, 'plugins' | 'stash'>,
  redactor: JsonRedactor | undefined,
  request: Request,
  method: string,
  segments: string[],
): Promise<Response> {
  const found = findPluginRoute(kernel.plugins.listRoutes(), method, ['api', ...segments])
  if (!found) return errorResponse(redactor, 404, 'route_not_found', `Plugin route not found: ${method} /${segments.slice(4).join('/')}`)
  const summary = kernel.plugins.get(found.pluginId)
  if (summary && !isPluginSummaryActive(summary)) {
    throw new HelmxError('plugin_disabled', `Plugin ${found.pluginId} is disabled; route unavailable`, 409, { pluginId: found.pluginId })
  }
  const taskLabel = `route:${found.route.method} ${found.route.path}`
  kernel.plugins.beginTask(found.pluginId, taskLabel)
  let taskEnded = false
  const endTask = () => { if (!taskEnded) { taskEnded = true; kernel.plugins.endTask(found.pluginId, taskLabel) } }

  try {
    const response = await Promise.resolve(found.route.handler(request, { params: found.params }))
    if (!(response instanceof Response)) throw new HelmxError('invalid_route_handler_output', 'Plugin route handler must return a Response', 500)
    let tracked = response
    if (response.body === null) endTask()
    else tracked = new Response(await trackReadableStream(response.body, request.signal, endTask), { status: response.status, statusText: response.statusText, headers: new Headers(response.headers) })
    const finalRes = await redactPluginRouteResponse(tracked, kernel.stash)
    const headers = new Headers(finalRes.headers)
    headers.set('x-helmx-plugin-route', '1')
    return new Response(finalRes.body, { status: finalRes.status, statusText: finalRes.statusText, headers })
  } catch (err) { endTask(); throw err }
}

function createRedactingTextStream(source: ReadableStream<Uint8Array>, stash: PluginRoutesStash): ReadableStream<Uint8Array> {
  const reader = source.getReader(), decoder = new TextDecoder(), encoder = new TextEncoder(), sr = stash.createStreamingRedactor?.()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            reader.releaseLock()
            const tail = decoder.decode()
            const out = sr ? (tail ? sr.push(tail) : '') + sr.flush() : (tail ? stash.redact(tail) : '')
            if (out) controller.enqueue(encoder.encode(out))
            controller.close(); return
          }
          if (!value?.byteLength) continue
          const text = decoder.decode(value, { stream: true })
          const out = sr ? sr.push(text) : stash.redact(text)
          if (out) { controller.enqueue(encoder.encode(out)); return }
        }
      } catch (err) { reader.releaseLock(); controller.error(err) }
    },
    async cancel(reason) { await reader.cancel(reason).catch(() => {}) },
  })
}

async function decompressPluginRouteBody(body: ReadableStream<Uint8Array>, encoding: CompressedEncoding, maxBytes = PLUGIN_ROUTE_MAX_DECOMPRESSED_BYTES): Promise<Uint8Array> {
  const decompressor = encoding === 'br' ? createBrotliDecompress({ maxOutputLength: maxBytes })
    : encoding === 'deflate' ? createInflate({ maxOutputLength: maxBytes }) : createGunzip({ maxOutputLength: maxBytes })
  const outChunks: Uint8Array[] = []
  let totalOut = 0, settled = false
  const reader = body.getReader()
  const tooLarge = (label: string) => new HelmxError('plugin_response_too_large', `${label} plugin response exceeds ${maxBytes} bytes limit`, 502, { maxBytes, contentEncoding: encoding })

  const outputDone = new Promise<Uint8Array>((resolve, reject) => {
    const fail = (err: HelmxError) => { if (!settled) { settled = true; decompressor.destroy(); void reader.cancel().catch(() => undefined); reject(err) } }
    decompressor.on('data', (chunk: Buffer) => {
      totalOut += chunk.byteLength
      if (totalOut > maxBytes) fail(tooLarge('Decompressed'))
      else outChunks.push(chunk)
    })
    decompressor.once('end', () => { if (!settled) { settled = true; resolve(concatUint8Arrays(outChunks, totalOut)) } })
    decompressor.once('error', (err: NodeJS.ErrnoException) => fail(err?.code === 'ERR_BUFFER_TOO_LARGE'
      ? tooLarge('Decompressed')
      : new HelmxError('invalid_plugin_response_encoding', `Failed to decode ${encoding} plugin response: ${err instanceof Error ? err.message : String(err)}`, 502, { contentEncoding: encoding })))
  })

  try {
    let totalIn = 0
    while (!settled) {
      const { done, value } = await reader.read()
      if (done) { reader.releaseLock(); decompressor.end(); break }
      if (!value?.byteLength) continue
      totalIn += value.byteLength
      if (totalIn > maxBytes) throw tooLarge('Compressed')
      if (!decompressor.write(value) && !settled) {
        await new Promise<void>((r) => { decompressor.once('drain', r); decompressor.once('close', r) })
      }
    }
    return await outputDone
  } catch (err) {
    if (!settled) { settled = true; decompressor.destroy(); await reader.cancel().catch(() => undefined); void outputDone.catch(() => undefined) }
    throw err
  }
}

function redactJsonOrText(rawText: string, stash: PluginRoutesStash): string {
  try { return JSON.stringify(redactJsonValue(JSON.parse(rawText) as unknown, (t) => stash.redact(t))) } catch { return stash.redact(rawText) }
}

async function redactPluginRouteResponse(response: Response, stash: PluginRoutesStash | undefined, maxJsonBytes = PLUGIN_ROUTE_JSON_REDACT_MAX_BYTES): Promise<Response> {
  if (!stash || response.body === null) return response
  const media = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  const kind = media === 'application/json' || media.endsWith('+json') ? 'json'
    : media === 'application/x-ndjson' || media === 'application/ndjson' || media.startsWith('text/') ? 'stream-text' : 'other'
  if (kind === 'other') return response

  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase()
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  const rebuild = (body: BodyInit) => new Response(body, { status: response.status, statusText: response.statusText, headers })

  if (encoding && encoding !== 'identity') {
    if (encoding !== 'gzip' && encoding !== 'x-gzip' && encoding !== 'deflate' && encoding !== 'br') {
      await response.body.cancel().catch(() => undefined)
      throw new HelmxError('unsupported_plugin_response_encoding', `Plugin response uses unsupported content-encoding "${encoding}" while SecretStash redaction is active`, 502, { contentEncoding: encoding })
    }
    const rawText = new TextDecoder().decode(await decompressPluginRouteBody(response.body, encoding))
    headers.delete('content-encoding')
    return rebuild(kind === 'json' ? redactJsonOrText(rawText, stash) : stash.redact(rawText))
  }
  if (kind === 'stream-text') return rebuild(createRedactingTextStream(response.body, stash))

  const reader = response.body.getReader()
  const { chunks, totalBytes, exceeded } = await readBoundedChunks(reader, maxJsonBytes)
  if (!exceeded) {
    reader.releaseLock()
    return rebuild(redactJsonOrText(new TextDecoder().decode(concatUint8Arrays(chunks, totalBytes)), stash))
  }
  return rebuild(markStreamingJsonBody(createRedactingTextStream(stitchRemainingStream(chunks, reader), stash)))
}
