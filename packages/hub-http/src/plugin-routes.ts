/**
 * Plugin HTTP routes: channel tickets, compiled `client.mjs`, dynamic `routes/` dispatch
 * (with `liveTasks` stream tracking, bounded decompression, and SecretStash redaction),
 * plus `/api/actions` manifest listing and invocation.
 */
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import {
  ACTION_CATALOG_HEADERS, ACTION_FINGERPRINT_HEADER, assertPin, errorMessageOf, HelmxError,
  isPluginSummaryActive, omitUndefined, redactJsonValue,
  type ActionManifest, type PluginActionContext, type PluginManagementPort,
} from '@helmx/protocol'
import { MAX_ARTIFACT_BYTES, parseActionInvokeBody, parseActionInvokeIntent, requireIdParam, ValidationError, type PluginHost, type SecretStash, type SessionDocEventHub } from '@helmx/kernel'
import { CORE_OPERATION_BY_ACTION, coreIsIdempotent } from './core-operation-router.js'
import {
  DEFAULT_MAX_BODY_BYTES,
  readActionContractHeaders,
  readBinaryBodyWithLimit,
  compressGzip,
  decodeSegment,
  errorResponse,
  findPluginRoute,
  jsonOk,
  markStreamingJsonBody,
  readOptionalJsonBody,
  readBoundedResponse,
  readJsonBody,
  routeNotFound,
  type JsonRedactor,
  type RouteContext,
} from './http-utils.js'
import { assertProcessRequestAuth, assertScopedProcessActionAllowed, checkConversationGuard, isActionAllowedByProcessScope, isScopedProcessToken } from './process-auth.js'
import { sessionDocEventsResponse } from './special-routes.js'

export type PluginRoutesHost = Pick<
  PluginHost,
  | 'list' | 'get' | 'getManifest' | 'listConfigCatalog' | 'enable' | 'disable'
  | 'listActions' | 'invokeAction' | 'getActionPresentation' | 'getConfig' | 'getConfigSchema' | 'getConfigSources'
  | 'setConfig' | 'listRoutes' | 'getPublicDoc' | 'getPublicSessionDoc' | 'projectPublicDoc' | 'getClientModule' | 'readConversationGroupMemberships'
  | 'beginTask' | 'endTask' | 'assertConversationActionGuard' | 'assertConversationGroupScope'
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
    return dispatchPluginRoute(kernel, redactor, ctx)
  }
  return undefined
}

// Files travel with the action so a rejected draft never uploads to the source conversation.
async function readActionRequest(request: Request) {
  const type = request.headers.get('content-type') ?? ''
  if (!/^multipart\/form-data\b/i.test(type)) return { ...parseActionInvokeBody(await readJsonBody(request)), files: undefined }
  const bytes = await readBinaryBodyWithLimit(request, 4 * MAX_ARTIFACT_BYTES + DEFAULT_MAX_BODY_BYTES)
  let form: FormData
  try { form = await new Response(bytes, { headers: { 'content-type': type } }).formData() }
  catch { throw new ValidationError('Invalid multipart action request') }
  const parts = form.getAll('file')
  const body = form.get('action')
  if (!parts.length || typeof body !== 'string' || [...form.keys()].length !== parts.length + 1) {
    throw new ValidationError('Expected one action and one or more file parts')
  }
  const envelope = parseActionInvokeBody(await readJsonBody(new Request(request.url, { method: 'POST', body })))
  const files = []
  for (const part of parts) {
    if (typeof part === 'string' || !part.name) throw new ValidationError('Expected a named file')
    if (part.size > MAX_ARTIFACT_BYTES) throw new HelmxError('artifact_too_large', 'File exceeds 15 MiB', 413)
    files.push({ name: part.name, mimeType: part.type || 'application/octet-stream', bytes: new Uint8Array(await part.arrayBuffer()) })
  }
  return { ...envelope, files }
}

export function processActionMeta(action: ActionManifest) {
  const op = CORE_OPERATION_BY_ACTION.get(`${action.pluginId}:${action.id}`)
  return { pluginId: action.pluginId, actionId: action.id, idempotent: action.idempotent === true || (op !== undefined && coreIsIdempotent(op)) }
}

/** HTTP catalogs and MCP descriptions expose the same live process permissions. */
export function canDiscoverAction(ctx: RouteContext, kernel: Pick<PluginRoutesTarget, 'plugins'>, action: ActionManifest) {
  if (ctx.authKind !== 'process') return true
  const op = CORE_OPERATION_BY_ACTION.get(`${action.pluginId}:${action.id}`)
  if (op?.http.processAuth === 'forbid' || !isActionAllowedByProcessScope(ctx.processScope, action.pluginId, action.id)) return false
  try {
    checkConversationGuard(ctx, kernel, processActionMeta(action))
    return true
  } catch (err) {
    if (err instanceof HelmxError && err.status === 403) return false
    throw err
  }
}

export async function handleActionsDomain(ctx: RouteContext, kernel: Pick<PluginRoutesTarget, 'plugins'>, redactor: JsonRedactor | undefined): Promise<Response> {
  const { method, segments } = ctx
  const [, second, third, fourth] = segments
  if (second === undefined && method === 'GET') {
    const requested = readActionContractHeaders(ctx.request.headers)
    if (requested && (requested.version !== 1 || requested.fingerprint !== ACTION_CATALOG_HEADERS[ACTION_FINGERPRINT_HEADER])) {
      throw new HelmxError('contract_mismatch', 'Action catalog fingerprint mismatch', 409)
    }
    const actions = await kernel.plugins.listActions()
    const scoped = ctx.authKind === 'process' && isScopedProcessToken(ctx.processScope)
    const visible = actions.filter(action =>
      (scoped ? action.visibility === 'public' : action.visibility !== 'internal') && canDiscoverAction(ctx, kernel, action))
    return jsonOk(redactor, visible, { headers: ACTION_CATALOG_HEADERS })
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
        pluginId, actionId, idempotent: coreIsIdempotent(coreOp),
      })
    } else if (ctx.processScope?.conversationId !== undefined) {
      await assertProcessRequestAuth(ctx, 'allow', { pluginId, actionId, idempotent: (await findAction())?.idempotent === true })
    }
  }

  const { input, conversationId: bodyConvId, files } = await readActionRequest(ctx.request)
  // `intent` is a transport-level control parameter, never part of the action input. Strict parse: absent ≠ empty,
  // duplicates and any non-`query` value are rejected before dispatch instead of silently downgrading to "no intent".
  const intent = parseActionInvokeIntent(ctx.url.searchParams)
  return jsonOk(redactor, await invokeHttpAction(ctx, kernel.plugins, pluginId, actionId, input, bodyConvId, intent, files))
}

/** Both HTTP surfaces stamp identity from verified credentials. A scoped token owns
 * the conversation field even when its grant deliberately omits a conversation. */
export function invokeHttpAction(
  ctx: RouteContext, plugins: Pick<PluginRoutesHost, 'invokeAction'>, pluginId: string, actionId: string,
  input: unknown, bodyConversationId?: number, intent?: 'query', files?: PluginActionContext['files'], selected?: ActionManifest['contract'],
) {
  const pair = readActionContractHeaders(ctx.request.headers)
  const expectedContract = pair ? { pluginId, actionId, ...pair } : selected
  if (selected && expectedContract) assertPin(expectedContract, selected)
  const scope = ctx.authKind === 'process' ? ctx.processScope : undefined
  const conversationId = isScopedProcessToken(scope) ? scope.conversationId : scope?.conversationId ?? bodyConversationId
  return plugins.invokeAction(pluginId, actionId, input,
    omitUndefined({ conversationId, signal: ctx.request.signal, files, expectedContract }),
    omitUndefined({ surface: 'http' as const, authKind: ctx.authKind, callerPrincipal: scope?.principal, allowActions: scope?.allowActions, intent }),
  )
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

/** A task covers the producer lifetime. Observe the source itself so buffered
 * responses release on EOF without a consumer having to request one more chunk. */
function trackReadableStream(body: ReadableStream<Uint8Array>, signal: AbortSignal, onEnd: () => void) {
  const reader = body.getReader()
  const finish = () => {
    signal.removeEventListener('abort', onAbort)
    onEnd()
  }
  const cancel = (reason: unknown) => {
    finish()
    return reader.cancel(reason).catch(() => {})
  }
  const onAbort = () => { void cancel(signal.reason) }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  void reader.closed.then(finish, finish)
  const highWaterMark = 2
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result
      try { result = await reader.read() } catch (error) {
        // Rejecting a pull discards queued chunks. An errored reader rejects again on the next pull.
        if (controller.desiredSize === highWaterMark) throw error
        return
      }
      if (result.done) controller.close()
      else controller.enqueue(result.value)
    },
    cancel,
  }, { highWaterMark })
}

async function dispatchPluginRoute(
  kernel: Pick<PluginRoutesTarget, 'plugins' | 'stash'>,
  redactor: JsonRedactor | undefined,
  { request, method, segments }: RouteContext,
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
    const headers = new Headers(response.headers)
    headers.set('x-helmx-plugin-route', '1')
    const body = response.body && trackReadableStream(response.body, request.signal, endTask)
    if (!body) endTask()
    const payload = body && kernel.stash ? await redactPluginBody(body, headers, kernel.stash) : body
    return new Response(payload, { status: response.status, statusText: response.statusText, headers })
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
    decompressor.once('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(outChunks, totalOut)) } })
    decompressor.once('error', (err: NodeJS.ErrnoException) => fail(err?.code === 'ERR_BUFFER_TOO_LARGE'
      ? tooLarge('Decompressed')
      : new HelmxError('invalid_plugin_response_encoding', `Failed to decode ${encoding} plugin response: ${errorMessageOf(err)}`, 502, { contentEncoding: encoding })))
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

async function redactPluginBody(source: ReadableStream<Uint8Array>, headers: Headers, stash: PluginRoutesStash): Promise<BodyInit> {
  const media = headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  const json = media === 'application/json' || media.endsWith('+json')
  if (!json && media !== 'application/x-ndjson' && media !== 'application/ndjson' && !media.startsWith('text/')) return source

  const encoding = headers.get('content-encoding')?.trim().toLowerCase()
  headers.delete('content-length')
  if (encoding && encoding !== 'identity') {
    if (encoding !== 'gzip' && encoding !== 'x-gzip' && encoding !== 'deflate' && encoding !== 'br') {
      await source.cancel().catch(() => undefined)
      throw new HelmxError('unsupported_plugin_response_encoding', `Plugin response uses unsupported content-encoding "${encoding}" while SecretStash redaction is active`, 502, { contentEncoding: encoding })
    }
    const rawText = new TextDecoder().decode(await decompressPluginRouteBody(source, encoding))
    headers.delete('content-encoding')
    return json ? redactJsonOrText(rawText, stash) : stash.redact(rawText)
  }
  if (!json) return createRedactingTextStream(source, stash)

  const body = await readBoundedResponse(source, PLUGIN_ROUTE_JSON_REDACT_MAX_BYTES)
  return body instanceof Uint8Array
    ? redactJsonOrText(new TextDecoder().decode(body), stash)
    : markStreamingJsonBody(createRedactingTextStream(body, stash))
}
