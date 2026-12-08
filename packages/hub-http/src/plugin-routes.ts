/**
 * Plugin HTTP routes: `/api/plugins` (host governance, management port operations — doctor /
 * reload / rescan / install / update / remove via `PluginManagementPort` — config, docs including
 * dedicated sessionDoc SSE, `client.mjs`, and dynamic `routes/` dispatch) and `/api/actions`
 * (action manifest and invocation).
 *
 * Disable double-gate: re-checks plugin enabled status via summary before dispatch (409 if disabled)
 * and tracks handler execution in `liveTasks` (shared with actions/tools for disable blocking).
 */
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import {
  CORE_OPERATIONS,
  HelmxError,
  isPluginSummaryActive,
  PLUGIN_CORE_OPERATIONS,
  redactJsonValue,
  type CoreOperationSpec,
  type PluginManagementPort,
} from '@helmx/protocol'
import {
  readSanitizedPluginConfig,
  resolvePluginDoctorTarget,
  parseActionInvokeBody,
  parseDocNameParam,
  parseIdParam,
  requireIdParam,
  ValidationError,
  type PluginHost,
  type SecretStash,
  type SessionDocEventHub,
} from '@helmx/kernel'
import { createCoreOperationRouter } from './core-operation-router.js'
import { compressGzip, markStreamingJsonBody } from './gzip.js'
import { errorResponse, jsonOk, readJsonBody, type JsonRedactor } from './http-utils.js'
import {
  assertProcessRequestAuth,
  assertScopedProcessActionAllowed,
  isActionAllowedByProcessScope,
  isScopedProcessToken,
} from './process-auth.js'
import { decodeSegment, findPluginRoute } from './route-match.js'
import { snapshotDocOf } from './session-doc-routes.js'
import { eventStreamResponse } from './sse.js'
import { concatUint8Arrays, readBoundedChunks, stitchRemainingStream } from './stream-utils.js'
import {
  assertPort,
  dispatchOrNotFound,
  parseOptionalJsonObjectBody,
  routeNotFound,
  routeNotSupported,
  type RouteContext,
} from './route-context.js'

export type PluginRoutesHost = Pick<
  PluginHost,
  | 'list'
  | 'enable'
  | 'disable'
  | 'listActions'
  | 'invokeAction'
  | 'getConfig'
  | 'getConfigSchema'
  | 'setConfig'
  | 'listRoutes'
  | 'getPublicDoc'
  | 'getPublicSessionDoc'
  | 'getClientModule'
> &
  Partial<
    Pick<
      PluginHost,
      | 'getConfigSources'
      | 'get'
      | 'getManifest'
      | 'listConfigCatalog'
      | 'withTask'
      | 'beginTask'
      | 'endTask'
      | 'assertConversationActionGuard'
      | 'issueChannelTicket'
      | 'consumeChannelTicket'
      | 'getChannelConfig'
    >
  >

export type PluginRoutesStash = Pick<SecretStash, 'redact'> &
  Partial<Pick<SecretStash, 'createStreamingRedactor'>>

export interface PluginRoutesTarget {
  readonly plugins: PluginRoutesHost
  /** External plugin management port (`undefined` in kernels assembled without a provider). */
  readonly pluginManagement?: PluginManagementPort
  readonly sessionDocEvents?: Pick<SessionDocEventHub, 'seq' | 'openStream'>
  readonly stash?: PluginRoutesStash
}

/** Management operations reject explicitly with `501 unsupported_plugin_management` when unwired (no phantom routes). */
function requireManagement(kernel: Pick<PluginRoutesTarget, 'pluginManagement'>): PluginManagementPort {
  assertPort(
    kernel.pluginManagement,
    'Current kernel has not wired external plugin management (doctor / reload / rescan / package install, update, remove unavailable)',
    'unsupported_plugin_management',
  )
  return kernel.pluginManagement
}

const dispatchPluginJsonRoutes = createCoreOperationRouter(PLUGIN_CORE_OPERATIONS, (kernel: Pick<PluginRoutesTarget, 'plugins' | 'pluginManagement' | 'stash'>) => ({
    'plugins.list': () => kernel.plugins.list(),

    'plugins.config_catalog': (_input, { redactor }) => {
      if (kernel.plugins.listConfigCatalog === undefined) {
        return routeNotSupported(redactor, 'Current kernel does not support plugin config catalog')
      }
      return kernel.plugins.listConfigCatalog()
    },

    'plugins.manifest': (input, { redactor }) => {
      if (kernel.plugins.getManifest === undefined) {
        return routeNotSupported(redactor, 'Current kernel does not support plugin manifest projection')
      }
      return kernel.plugins.getManifest(input.id as string)
    },

    'plugins.doc': {
      validate: (input) => {
        parseDocNameParam(input.name as string)
      },
      handle: (input) => {
        const pluginId = input.pluginId as string
        const name = input.name as string
        const conversationId = input.conversationId as number | undefined
        if (conversationId === undefined) {
          return kernel.plugins.getPublicDoc(pluginId, name)
        }
        return kernel.plugins.getPublicSessionDoc(pluginId, name, conversationId)
      },
    },

    'plugins.config_get': (input) =>
      readSanitizedPluginConfig(
        kernel.plugins,
        input.id as string,
        kernel.stash !== undefined ? (text) => kernel.stash!.redact(text) : undefined,
      ),

    'plugins.doctor': {
      validate: (input) => {
        resolvePluginDoctorTarget(
          input as { path?: string; id?: string },
          { allowTarget: false },
        )
      },
      handle: (input) => {
        const target = resolvePluginDoctorTarget(
          input as { path?: string; id?: string },
          { allowTarget: false },
        )
        return requireManagement(kernel).doctor(target)
      },
    },

    'plugins.config_set': async (input) => {
      await kernel.plugins.setConfig(input.id as string, { ...(input.values as Record<string, unknown>) })
      return { ok: true }
    },

    'plugins.enable': async (input) => {
      await kernel.plugins.enable(input.id as string)
      return kernel.plugins.list()
    },

    'plugins.disable': async (input, { body, query }) => {
      const force = body.force === true || query.force === true
      await kernel.plugins.disable(input.id as string, force ? { force: true } : undefined)
      return kernel.plugins.list()
    },

    'plugins.reload': (input) => requireManagement(kernel).reload(input.id as string),

    'plugins.rescan': () => requireManagement(kernel).rescan(),

    'plugins.install': (input) => {
      const source = input.source as string
      return requireManagement(kernel).install(
        source,
        input.enable !== undefined ? { enable: input.enable as boolean } : {},
      )
    },

    'plugins.update': (input) => {
      const opts = input.source !== undefined ? { source: input.source as string } : {}
      return requireManagement(kernel).update(input.id as string, opts)
    },

    'plugins.remove': (input) => requireManagement(kernel).remove(input.id as string),
  }))

export async function handlePluginsDomain(
  ctx: RouteContext,
  kernel: PluginRoutesTarget,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const { method, segments } = ctx
  const second = segments[1]
  const third = segments[2]
  const fourth = segments[3]
  const fifth = segments[4]

  // Streaming, channel ticket issuance, compiled module bundle, and dynamic plugin sub-routes stay outside CORE_OPERATIONS.
  if (
    second !== undefined &&
    third === 'channels' &&
    fourth !== undefined &&
    fifth === 'ticket' &&
    segments.length === 5 &&
    method === 'POST'
  ) {
    const pluginId = requireIdParam(second, 'pluginId')
    const channelId = requireIdParam(fourth, 'channelId')
    return issueChannelTicketResponse(ctx, kernel, redactor, pluginId, channelId)
  }
  if (second !== undefined && third === 'docs' && fourth !== undefined && fifth === 'events' && segments.length === 5 && method === 'GET') {
    const pluginId = requireIdParam(second, 'pluginId')
    return sessionDocEventsResponse(ctx, kernel, redactor, pluginId, decodeSegment(fourth))
  }
  if (second !== undefined && third === 'client.mjs' && (method === 'GET' || method === 'HEAD') && fourth === undefined) {
    const pluginId = requireIdParam(second, 'pluginId')
    return serveClientModule(ctx, kernel, pluginId)
  }
  if (second !== undefined && third === 'routes') {
    requireIdParam(second, 'pluginId')
    return dispatchPluginRoute(kernel, redactor, ctx.request, method, segments)
  }

  return dispatchOrNotFound(dispatchPluginJsonRoutes, kernel, ctx, redactor)
}

// ---------------------------------------------------------------------------
// /api/actions
// ---------------------------------------------------------------------------

const CORE_OPERATION_BY_ACTION: ReadonlyMap<string, CoreOperationSpec> = new Map(
  CORE_OPERATIONS.map((op) => [`core:${op.domain}:${op.id}`, op] as const),
)

export async function handleActionsDomain(
  ctx: RouteContext,
  kernel: Pick<PluginRoutesTarget, 'plugins'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const { method, segments } = ctx
  const second = segments[1]
  const third = segments[2]
  const fourth = segments[3]
  if (second === undefined && method === 'GET') {
    const actions = await kernel.plugins.listActions()
    if (ctx.authKind === 'process' && isScopedProcessToken(ctx.processScope)) {
      return jsonOk(
        redactor,
        actions.filter(
          (action) =>
            action.visibility === 'public' &&
            isActionAllowedByProcessScope(ctx.processScope, action.pluginId, action.id),
        ),
      )
    }
    return jsonOk(
      redactor,
      actions.filter((action) => action.visibility !== 'internal'),
    )
  }
  const pluginId = requireIdParam(second ?? '', 'pluginId')
  const actionId = requireIdParam(third ?? '', 'actionId')
  if (method === 'POST' && fourth === undefined) {
    const isScoped = ctx.authKind === 'process' && isScopedProcessToken(ctx.processScope)
    if (ctx.authKind === 'process') {
      if (isScoped) {
        assertScopedProcessActionAllowed(ctx, pluginId, actionId)
        const actions = await kernel.plugins.listActions()
        const targetManifest = actions.find((a) => a.pluginId === pluginId && a.id === actionId)
        if (targetManifest !== undefined && targetManifest.visibility !== 'public') {
          throw new HelmxError(
            'process_token_action_forbidden',
            `Scoped process token cannot invoke non-public action ${pluginId}.${actionId}`,
            403,
            {
              pluginId,
              actionId,
              visibility: targetManifest.visibility,
              ...(ctx.processScope?.principal !== undefined ? { principal: ctx.processScope.principal } : {}),
            },
          )
        }
      }
      const coreOp = CORE_OPERATION_BY_ACTION.get(`${pluginId}:${actionId}`)
      if (coreOp !== undefined) {
        const policy = coreOp.http.processAuth ?? 'allow'
        await assertProcessRequestAuth(ctx, policy, {
          pluginId,
          actionId,
          idempotent:
            coreOp.http.method === 'GET' ||
            (coreOp.action !== false && coreOp.action.idempotent === true),
        })
      } else if (ctx.processScope?.conversationId !== undefined) {
        const actions = await kernel.plugins.listActions()
        const targetManifest = actions.find((a) => a.pluginId === pluginId && a.id === actionId)
        await assertProcessRequestAuth(ctx, 'allow', {
          pluginId,
          actionId,
          idempotent: targetManifest?.idempotent === true,
        })
      }
    }
    const body = await readJsonBody(ctx.request)
    const { input, conversationId: bodyConversationId } = parseActionInvokeBody(body)
    const scopedConversationId =
      ctx.authKind === 'process' ? ctx.processScope?.conversationId : undefined
    // Scoped (`hxr~`) process tokens must never accept caller-supplied conversationId from the HTTP body.
    const effectiveConversationId = isScoped ? scopedConversationId : (scopedConversationId ?? bodyConversationId)
    const result = await kernel.plugins.invokeAction(
      pluginId,
      actionId,
      input,
      effectiveConversationId !== undefined ? { conversationId: effectiveConversationId } : undefined,
      {
        surface: 'http',
        ...(ctx.authKind !== undefined ? { authKind: ctx.authKind } : {}),
        ...(ctx.authKind === 'process' && ctx.processScope?.principal !== undefined
          ? { callerPrincipal: ctx.processScope.principal }
          : {}),
      },
    )
    // Null is a valid action output; undefined violates the output contract so reject it explicitly.
    return jsonOk(redactor, result)
  }
  return routeNotFound(redactor)
}

// ---------------------------------------------------------------------------
// Internal helpers: channel tickets / doc SSE / client.mjs / dynamic route dispatch
// ---------------------------------------------------------------------------

/**
 * `POST /api/plugins/:pluginId/channels/:channelId/ticket`: issues a resource-bound one-time
 * channel ticket for user-authenticated callers (`authKind === 'user'` only).
 */
async function issueChannelTicketResponse(
  ctx: RouteContext,
  kernel: Pick<PluginRoutesTarget, 'plugins'>,
  redactor: JsonRedactor | undefined,
  pluginId: string,
  channelId: string,
): Promise<Response> {
  if (ctx.authKind !== 'user') {
    return errorResponse(
      redactor,
      403,
      'forbidden',
      'channel ticket issuance requires user authentication',
    )
  }
  if (kernel.plugins.issueChannelTicket === undefined) {
    return routeNotSupported(redactor, 'Current kernel does not support plugin channels')
  }
  const rawScope = await parseOptionalJsonObjectBody(ctx.request, (body) => body)
  const result = await kernel.plugins.issueChannelTicket(pluginId, channelId, rawScope, {
    authKind: 'user',
  })
  return jsonOk(redactor, result)
}

/** Parses `?conversationId=N` query param as a positive safe integer (400 otherwise). */
function parseConversationIdQuery(url: URL): number | undefined {
  const raw = url.searchParams.get('conversationId')
  return raw === null ? undefined : parseIdParam(raw, 'conversationId')
}

/**
 * Dedicated sessionDoc SSE: `GET /api/plugins/:id/docs/:name/events?conversationId=N`.
 * - Auth shares hub middleware; returns structured JSON 401 when unauthorized;
 * - Sync snapshot provider runs after registering the buffered subscription to prevent missed frames;
 * - Stream closes cleanly on `plugin.changed` (`enabled=false`) or `conversation.deleted` events;
 * - Returns 501 if `sessionDocEvents` port is unavailable (no polling/in-memory fallback); SSE framing,
 *   keepalive and byte budgets come from the shared transport adapter (`sse.ts`).
 */
async function sessionDocEventsResponse(
  ctx: RouteContext,
  kernel: Pick<PluginRoutesTarget, 'plugins' | 'sessionDocEvents'>,
  redactor: JsonRedactor | undefined,
  pluginId: string,
  rawName: string,
): Promise<Response> {
  const name = parseDocNameParam(rawName)
  const conversationId = parseConversationIdQuery(ctx.url)
  if (conversationId === undefined) {
    throw new ValidationError('sessionDoc subscription requires ?conversationId=<positive integer>')
  }
  const port = kernel.sessionDocEvents
  assertPort(
    port,
    'Current runtime does not support sessionDoc event streams (sessionDocEvents port missing)',
  )
  const target = { pluginId, name, conversationId }
  const snapshot = () => {
    const doc = snapshotDocOf(kernel.plugins, pluginId, name, conversationId)
    return { seq: port.seq, doc }
  }
  if (ctx.request.signal.aborted) {
    throw new HelmxError('aborted', 'request aborted before subscription was established', 499)
  }
  return eventStreamResponse((sink) => port.openStream(sink, { snapshot, target }), { request: ctx.request, ...ctx.sse })
}

/** GET/HEAD `/api/plugins/:id/client.mjs`: validates module/chunk/hash params and handles ETag/304 + gzip. */
async function serveClientModule(
  ctx: RouteContext,
  kernel: Pick<PluginRoutesTarget, 'plugins'>,
  pluginId: string,
): Promise<Response> {
  const { request, method, url } = ctx
  const moduleRef = url.searchParams.get('module')
  if (moduleRef === null || moduleRef.length === 0) {
    throw new ValidationError('missing module query parameter (relative .ts/.tsx path under clientRoot)')
  }
  if (moduleRef.length > 256 || moduleRef.includes('..') || moduleRef.startsWith('/') || moduleRef.includes('\\')) {
    throw new ValidationError('module must be a relative .ts/.tsx path inside clientRoot (absolute paths and .. are disallowed)')
  }
  const chunk = url.searchParams.get('chunk') ?? undefined
  const hash = url.searchParams.get('hash') ?? undefined
  if (chunk !== undefined) {
    if (!/^[A-Za-z0-9._-]+\.js$/.test(chunk) || chunk.includes('..')) {
      throw new HelmxError('invalid_client_module', 'Invalid chunk name (must match /^[A-Za-z0-9._-]+\\.js$/ without ..)', 400)
    }
  }
  const ifNoneMatch = request.headers.get('if-none-match')
  const probeMetaOnly = method === 'HEAD' || ifNoneMatch !== null
  const moduleOptions = {
    ...(chunk !== undefined ? { chunk } : {}),
    ...(hash !== undefined ? { hash } : {}),
  }
  let compiled = await kernel.plugins.getClientModule(pluginId, moduleRef, {
    ...moduleOptions,
    ...(probeMetaOnly ? { metadataOnly: true } : {}),
  })
  if (hash !== undefined && (hash.length === 0 || hash !== compiled.contentHash)) {
    throw new HelmxError(
      chunk !== undefined ? 'client_chunk_stale' : 'client_module_stale',
      `plugin ${pluginId} client module ${moduleRef} hash (${hash}) does not match current artifact hash (${compiled.contentHash})`,
      409,
      {
        pluginId,
        module: moduleRef,
        ...(chunk !== undefined ? { chunk } : {}),
        hash,
        currentHash: compiled.contentHash,
      },
    )
  }
  const etag = chunk !== undefined ? `"${compiled.contentHash}:${chunk}"` : `"${compiled.contentHash}"`
  const isImmutable = hash !== undefined && hash.length > 0 && hash === compiled.contentHash
  const cacheControl = isImmutable ? 'private, max-age=31536000, immutable' : 'private, no-cache'

  const etagMatched = ifNoneMatch === etag || ifNoneMatch === `W/${etag}`
  if (ifNoneMatch && etagMatched) {
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        'x-helmx-client-hash': compiled.contentHash,
        'cache-control': cacheControl,
        vary: 'Accept-Encoding',
      },
    })
  }

  const headers: Record<string, string> = {
    'content-type': 'text/javascript; charset=utf-8',
    'x-helmx-client-hash': compiled.contentHash,
    etag,
    'cache-control': cacheControl,
    vary: 'Accept-Encoding',
  }

  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers })
  }

  if (probeMetaOnly && compiled.code === '') {
    compiled = await kernel.plugins.getClientModule(pluginId, moduleRef, moduleOptions)
  }

  const acceptEncoding = request.headers.get('accept-encoding') ?? ''
  if (/\bgzip\b/i.test(acceptEncoding)) {
    headers['content-encoding'] = 'gzip'
    let gzBuffer = compiled.gzipped
    if (gzBuffer === undefined) {
      gzBuffer = await compressGzip(Buffer.from(compiled.code, 'utf8'))
      compiled.gzipped = gzBuffer
    }
    return new Response(gzBuffer as unknown as BodyInit, {
      status: 200,
      headers,
    })
  }

  return new Response(compiled.code, {
    status: 200,
    headers,
  })
}

/** Maximum byte budget for buffering `application/json` / `*+json` plugin route bodies before falling back to streaming redaction. */
export const PLUGIN_ROUTE_JSON_REDACT_MAX_BYTES = 4 * 1024 * 1024

interface RouteTaskHandle {
  readonly tracked: boolean
  end(): void
  waitIfEnded(): Promise<void>
}

function acquireRouteTask(
  plugins: PluginRoutesHost,
  pluginId: string,
  label: string,
): RouteTaskHandle {
  if (plugins.beginTask !== undefined && plugins.endTask !== undefined) {
    plugins.beginTask(pluginId, label)
    let ended = false
    return {
      tracked: true,
      end() {
        if (ended) return
        ended = true
        plugins.endTask!(pluginId, label)
      },
      waitIfEnded: async () => {},
    }
  }
  if (plugins.withTask !== undefined) {
    let release!: () => void
    const done = new Promise<void>((resolve) => {
      release = resolve
    })
    let ended = false
    const taskPromise = plugins.withTask(pluginId, label, () => done).catch(() => {})
    return {
      tracked: true,
      end() {
        if (ended) return
        ended = true
        release()
      },
      async waitIfEnded() {
        if (ended) await taskPromise
      },
    }
  }
  return {
    tracked: false,
    end() {},
    waitIfEnded: async () => {},
  }
}

/**
 * Wraps a plugin route's outbound `ReadableStream` so `liveTasks` stays active until the stream
 * completes, errors, is cancelled, or the request signal aborts. Runs a non-blocking microtask
 * probe so already-buffered single-chunk responses (`Response.json`, `new Response('text')`, etc.)
 * settle and release their task immediately without hanging `liveTasks` if unread.
 */
async function trackReadableStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  onEnd: () => void,
): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader()
  const buffered: Uint8Array[] = []
  let inFlight: Promise<void> | null = null
  let streamClosed = false
  let streamErrored = false
  let streamError: unknown
  let finished = false

  const finish = (): void => {
    if (finished) return
    finished = true
    signal?.removeEventListener('abort', onAbort)
    onEnd()
  }

  const onAbort = (): void => {
    buffered.length = 0
    streamClosed = true
    finish()
    void reader.cancel(signal?.reason).catch(() => {})
  }

  if (signal !== undefined) {
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  }

  const startRead = (): Promise<void> => {
    if (inFlight !== null) return inFlight
    if (streamClosed || streamErrored) return Promise.resolve()
    inFlight = reader.read().then(
      (res) => {
        inFlight = null
        if (streamClosed) return
        if (res.done) {
          streamClosed = true
          finish()
        } else if (res.value !== undefined) {
          buffered.push(res.value)
        }
      },
      (err) => {
        inFlight = null
        if (streamClosed) return
        streamErrored = true
        streamError = err
        finish()
      },
    )
    return inFlight
  }

  if (!finished) {
    void startRead()
    await Promise.resolve()
    await Promise.resolve()
    if (inFlight === null && !streamClosed && !streamErrored && buffered.length === 1) {
      void startRead()
      await Promise.resolve()
      await Promise.resolve()
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        if (buffered.length > 0) {
          controller.enqueue(buffered.shift()!)
          if (buffered.length === 0 && streamClosed) {
            controller.close()
            finish()
          }
          return
        }
        if (streamErrored) {
          finish()
          controller.error(streamError)
          return
        }
        if (streamClosed) {
          finish()
          controller.close()
          return
        }
        await startRead()
      }
    },
    async cancel(reason) {
      buffered.length = 0
      streamClosed = true
      finish()
      await reader.cancel(reason).catch(() => {})
    },
  })
}

/**
 * Dispatches dynamic plugin routes (`/api/plugins/<id>/routes/...`) using `findPluginRoute`.
 * Re-checks plugin enabled state via summary (409 if disabled) and tracks both handler execution
 * and open outbound response streams in `liveTasks` until completion, error, cancellation, or abort.
 */
async function dispatchPluginRoute(
  kernel: Pick<PluginRoutesTarget, 'plugins' | 'stash'>,
  redactor: JsonRedactor | undefined,
  request: Request,
  method: string,
  segments: string[],
): Promise<Response> {
  const routes = kernel.plugins.listRoutes()
  const found = findPluginRoute(routes, method, ['api', ...segments])
  if (found === undefined) {
    const rest = segments.slice(4).join('/')
    return errorResponse(redactor, 404, 'route_not_found', `Plugin route not found: ${method} /${rest}`)
  }
  const summary = kernel.plugins.get?.(found.pluginId)
  if (summary !== undefined && !isPluginSummaryActive(summary)) {
    throw new HelmxError('plugin_disabled', `Plugin ${found.pluginId} is disabled; route unavailable`, 409, {
      pluginId: found.pluginId,
    })
  }
  const taskLabel = `route:${found.route.method} ${found.route.path}`
  const task = acquireRouteTask(kernel.plugins, found.pluginId, taskLabel)
  try {
    const response = await Promise.resolve(found.route.handler(request, { params: found.params }))
    if (!(response instanceof Response)) {
      throw new HelmxError('invalid_route_handler_output', 'Plugin route handler must return a Response', 500)
    }
    let trackedResponse = response
    if (response.body === null) {
      task.end()
    } else if (task.tracked) {
      const trackedBody = await trackReadableStream(response.body, request.signal, () => task.end())
      trackedResponse = new Response(trackedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers),
      })
    }
    const finalResponse = await redactPluginRouteResponse(trackedResponse, kernel.stash)
    await task.waitIfEnded()
    // Mark responses emitted by a plugin route handler so Web clients distinguish
    // plugin-level 401s (e.g. OAuth/webhook auth) from Hub token invalidation.
    const headers = new Headers(finalResponse.headers)
    headers.set('x-helmx-plugin-route', '1')
    return new Response(finalResponse.body, {
      status: finalResponse.status,
      statusText: finalResponse.statusText,
      headers,
    })
  } catch (err) {
    task.end()
    await task.waitIfEnded()
    throw err
  }
}

function classifyPluginRouteMediaType(contentType: string | null): 'json' | 'stream-text' | 'other' {
  if (contentType === null) return 'other'
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) return 'json'
  if (mediaType === 'application/x-ndjson' || mediaType === 'application/ndjson' || mediaType.startsWith('text/')) {
    return 'stream-text'
  }
  return 'other'
}

function createRedactingTextStream(
  source: ReadableStream<Uint8Array>,
  stash: PluginRoutesStash,
): ReadableStream<Uint8Array> {
  const reader = source.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const streamRedactor = stash.createStreamingRedactor?.()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            reader.releaseLock()
            const tail = decoder.decode()
            const out = streamRedactor
              ? (tail.length > 0 ? streamRedactor.push(tail) : '') + streamRedactor.flush()
              : tail.length > 0
                ? stash.redact(tail)
                : ''
            if (out.length > 0) controller.enqueue(encoder.encode(out))
            controller.close()
            return
          }
          if (value === undefined || value.byteLength === 0) continue
          const text = decoder.decode(value, { stream: true })
          const out = streamRedactor ? streamRedactor.push(text) : stash.redact(text)
          if (out.length > 0) {
            controller.enqueue(encoder.encode(out))
            return
          }
        }
      } catch (err) {
        reader.releaseLock()
        controller.error(err)
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
    },
  })
}

/**
 * Automatically redacts text/JSON plugin route responses through `SecretStash` while preserving status
 * and headers:
 * - `text/*` (including `text/event-stream`) and `application/x-ndjson` stream chunk-by-chunk via
 *   `TransformStream` with zero full-body buffering;
 * - `application/json` / `*+json` preserve exact JSON-aware redaction (`redactJsonValue`) up to
 *   `maxJsonBytes` (default 4 MiB), seamlessly falling back to streaming `TransformStream` redaction
 *   for oversized payloads without unbounded memory growth or truncation;
 * - Binary/non-text and encoded responses pass through untouched without buffering.
 */
const PLUGIN_ROUTE_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024

type KnownCompressedEncoding = 'gzip' | 'x-gzip' | 'deflate' | 'br'

function isKnownCompressedEncoding(encoding: string): encoding is KnownCompressedEncoding {
  return encoding === 'gzip' || encoding === 'x-gzip' || encoding === 'deflate' || encoding === 'br'
}

async function decompressPluginRouteBody(
  body: ReadableStream<Uint8Array>,
  encoding: KnownCompressedEncoding,
  maxBytes = PLUGIN_ROUTE_MAX_DECOMPRESSED_BYTES,
): Promise<Uint8Array> {
  const decompressor =
    encoding === 'br'
      ? createBrotliDecompress({ maxOutputLength: maxBytes })
      : encoding === 'deflate'
        ? createInflate({ maxOutputLength: maxBytes })
        : createGunzip({ maxOutputLength: maxBytes })
  const outChunks: Uint8Array[] = []
  let totalOut = 0
  const reader = body.getReader()
  let settled = false

  const outputDone = new Promise<Uint8Array>((resolve, reject) => {
    const fail = (err: HelmxError) => {
      if (settled) return
      settled = true
      decompressor.destroy()
      void reader.cancel().catch(() => undefined)
      reject(err)
    }
    decompressor.on('data', (chunk: Buffer) => {
      totalOut += chunk.byteLength
      if (totalOut > maxBytes) {
        fail(
          new HelmxError(
            'plugin_response_too_large',
            `Decompressed plugin response exceeds ${maxBytes} bytes limit`,
            502,
            { maxBytes, contentEncoding: encoding },
          ),
        )
        return
      }
      outChunks.push(chunk)
    })
    decompressor.once('end', () => {
      if (settled) return
      settled = true
      resolve(concatUint8Arrays(outChunks, totalOut))
    })
    decompressor.once('error', (err: NodeJS.ErrnoException) => {
      if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
        fail(
          new HelmxError(
            'plugin_response_too_large',
            `Decompressed plugin response exceeds ${maxBytes} bytes limit`,
            502,
            { maxBytes, contentEncoding: encoding },
          ),
        )
        return
      }
      fail(
        new HelmxError(
          'invalid_plugin_response_encoding',
          `Failed to decode ${encoding} plugin response: ${err instanceof Error ? err.message : String(err)}`,
          502,
          { contentEncoding: encoding },
        ),
      )
    })
  })

  try {
    let totalIn = 0
    while (!settled) {
      const { done, value } = await reader.read()
      if (done) {
        reader.releaseLock()
        decompressor.end()
        break
      }
      if (value === undefined || value.byteLength === 0) continue
      totalIn += value.byteLength
      if (totalIn > maxBytes) {
        throw new HelmxError(
          'plugin_response_too_large',
          `Compressed plugin response exceeds ${maxBytes} bytes limit`,
          502,
          { maxBytes, contentEncoding: encoding },
        )
      }
      if (!decompressor.write(value) && !settled) {
        await new Promise<void>((resolve) => {
          decompressor.once('drain', resolve)
          decompressor.once('close', resolve)
        })
      }
    }
    return await outputDone
  } catch (err) {
    if (!settled) {
      settled = true
      decompressor.destroy()
      await reader.cancel().catch(() => undefined)
      void outputDone.catch(() => undefined)
    }
    throw err
  }
}

function redactJsonOrText(rawText: string, stash: PluginRoutesStash): string {
  try {
    const parsed: unknown = JSON.parse(rawText)
    return JSON.stringify(redactJsonValue(parsed, (text) => stash.redact(text)))
  } catch {
    return stash.redact(rawText)
  }
}

/**
 * Secrets defense-in-depth on dynamic plugin HTTP responses: redacts `text/*`, `application/json`, `*+json`, and
 * NDJSON responses through `SecretStash` before returning them to HTTP callers. Decompresses known pre-compressed
 * encodings (`gzip`, `deflate`, `br`) within 16 MiB and rejects unknown encodings when redaction is active.
 */
async function redactPluginRouteResponse(
  response: Response,
  stash: PluginRoutesStash | undefined,
  maxJsonBytes = PLUGIN_ROUTE_JSON_REDACT_MAX_BYTES,
): Promise<Response> {
  if (stash === undefined || response.body === null) return response

  const kind = classifyPluginRouteMediaType(response.headers.get('content-type'))
  if (kind === 'other') return response

  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase()
  const headers = new Headers(response.headers)
  headers.delete('content-length')

  if (encoding !== undefined && encoding !== '' && encoding !== 'identity') {
    if (!isKnownCompressedEncoding(encoding)) {
      await response.body.cancel().catch(() => undefined)
      throw new HelmxError(
        'unsupported_plugin_response_encoding',
        `Plugin response uses unsupported content-encoding "${encoding}" while SecretStash redaction is active`,
        502,
        { contentEncoding: encoding },
      )
    }
    const decompressed = await decompressPluginRouteBody(response.body, encoding)
    headers.delete('content-encoding')
    const rawText = new TextDecoder().decode(decompressed)
    const redactedText =
      kind === 'json' ? redactJsonOrText(rawText, stash) : stash.redact(rawText)
    return new Response(redactedText, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  if (kind === 'stream-text') {
    return new Response(createRedactingTextStream(response.body, stash), {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  const reader = response.body.getReader()
  const { chunks, totalBytes, exceeded } = await readBoundedChunks(reader, maxJsonBytes)

  if (!exceeded) {
    reader.releaseLock()
    const rawText = new TextDecoder().decode(concatUint8Arrays(chunks, totalBytes))
    return new Response(redactJsonOrText(rawText, stash), {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  return new Response(markStreamingJsonBody(createRedactingTextStream(stitchRemainingStream(chunks, reader), stash)), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
