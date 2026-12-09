/**
 * Node domain routes: /api/nodes (list/issue/remove/upgrade/port-forwarding) and
 * POST /api/env/exec (cross-node command execution, NDJSON streaming or single JSON response).
 * The JSON operations execute the kernel `core:nodes` commands (the same execution behind
 * `core:nodes.*` actions); `nodes.issue`, the foreground forward routes and `/api/env/exec` are HTTP-only.
 */
import {
  HelmxError,
  NODE_CORE_OPERATIONS,
  isValidForwardId,
  isValidNodeId,
  REQUEST_SCHEMAS,
  redactJsonValue,
  isAbsoluteTargetPath,
  type EnvExecStreamFrame,
  type NodeIssuedToken,
} from '@helmx/protocol'
import {
  assertBodySchema,
  requireHttpUrl,
  requireUtf16LengthAtMost,
  ValidationError,
  createNodeCommands,
  ForwardSessionNotFoundError,
  type NodeCommandsDeps,
  type NodeManager,
  type SecretStash,
} from '@helmx/kernel'
import type { NodeForwardService } from '@helmx/envfabric'
import { jsonOk, errorResponse, readJsonBody, type JsonRedactor } from './http-utils.js'
import { assertProcessRequestAuth } from './process-auth.js'
import {
  bindCoreOperationCommands,
  createCoreOperationRouter,
  type CoreOperationHttpHandler,
} from './core-operation-router.js'
import { decodeSegment } from './route-match.js'
import {
  assertPort,
  createStreamingTextRedactor,
  dispatchOrNotFound,
  parseOptionalJsonObjectBody,
  routeNotFound,
  type RouteContext,
} from './route-context.js'

export interface NodeRoutesTarget extends NodeCommandsDeps {
  readonly nodes: NodeCommandsDeps['nodes'] &
    Pick<NodeManager, 'execEnv'> & {
      issueNodeToken(nodeId: string, opts?: { hubUrl?: string }): Promise<NodeIssuedToken>
    }
  readonly nodeForward: NodeCommandsDeps['nodeForward'] &
    Partial<Pick<NodeForwardService, 'start' | 'onEvent' | 'onStopped' | 'acquireLease'>>
  readonly stash?: Pick<SecretStash, 'redact'> & Partial<Pick<SecretStash, 'createStreamingRedactor'>>
}

const NODE_FORWARD_UNSUPPORTED = 'current runtime does not support node port forwarding'

function requireNodeForwardPort<K extends keyof NonNullable<NodeRoutesTarget['nodeForward']>>(
  kernel: Pick<NodeRoutesTarget, 'nodeForward'>,
  ...keys: K[]
): NonNullable<NodeRoutesTarget['nodeForward']> &
  Required<Pick<NonNullable<NodeRoutesTarget['nodeForward']>, K>> {
  const port = kernel.nodeForward
  assertPort(port, NODE_FORWARD_UNSUPPORTED)
  for (const key of keys) {
    assertPort(port[key], NODE_FORWARD_UNSUPPORTED)
  }
  return port as NonNullable<NodeRoutesTarget['nodeForward']> &
    Required<Pick<NonNullable<NodeRoutesTarget['nodeForward']>, K>>
}

/** The forward detail/stop routes answer a missing session with their historical id-free 404 body (actions keep the kernel message). */
function forwardNotFoundAsResponse(handler: CoreOperationHttpHandler): CoreOperationHttpHandler {
  return async (input, ctx) => {
    try {
      return await (typeof handler === 'function' ? handler : handler.handle)(input, ctx)
    } catch (error) {
      if (error instanceof ForwardSessionNotFoundError) {
        return errorResponse(ctx.redactor, 404, 'not_found', 'forwarding session not found or already stopped')
      }
      throw error
    }
  }
}

const dispatchNodeJsonRoutes = createCoreOperationRouter(NODE_CORE_OPERATIONS, (kernel: NodeRoutesTarget) => {
  const commands = bindCoreOperationCommands(createNodeCommands(kernel))
  return {
    ...commands,
    'nodes.forward_inspect': forwardNotFoundAsResponse(commands['nodes.forward_inspect']),
    'nodes.forward_stop': forwardNotFoundAsResponse(commands['nodes.forward_stop']),
    'nodes.issue': {
      validate: (input) => {
        if (input.hubUrl !== undefined) {
          requireHttpUrl(input.hubUrl, 'hubUrl')
        }
      },
      handle: async (input) => {
        const opts = input.hubUrl !== undefined ? { hubUrl: input.hubUrl as string } : undefined
        const issued = await kernel.nodes.issueNodeToken(input.nodeId as string, opts)
        return {
          nodeId: issued.nodeId,
          token: issued.token,
          createdAt: issued.createdAt,
          ...(issued.hubAccess !== undefined ? { hubAccess: issued.hubAccess } : {}),
          ...(issued.connectGuide !== undefined ? { connectGuide: issued.connectGuide } : {}),
        }
      },
    },
  }
})

export async function handleNodeDomain(
  ctx: RouteContext,
  kernel: NodeRoutesTarget,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const { method, segments } = ctx
  const second = segments[1]
  const third = segments[2]
  const fourth = segments[3]
  const fifth = segments[4]

  // Foreground port forwarding: POST /:id/forward and NDJSON event stream GET /forward/:id/events
  if (second !== undefined && third === 'forward' && fourth === undefined && method === 'POST') {
    await assertProcessRequestAuth(ctx, 'allow', {
      pluginId: 'core:nodes',
      actionId: 'forward',
      idempotent: false,
    })
    const forward = requireNodeForwardPort(kernel, 'start')
    const nodeId = requireNodeSegment(second)
    const body = await parseOptionalJsonObjectBody(ctx.request, parseNodeForwardBody)
    return jsonOk(redactor, await forward.start(nodeId, body), { status: 201 })
  }
  if (second === 'forward' && third !== undefined && fourth === 'events' && fifth === undefined && method === 'GET') {
    return getNodeForwardEvents(ctx, kernel, requireForwardSegment(third))
  }

  return dispatchOrNotFound(dispatchNodeJsonRoutes, kernel, ctx, redactor)
}

// ---------------------------------------------------------------------------
// /api/env/exec
// ---------------------------------------------------------------------------

/** Node ID path segment: starts with ASCII alphanumeric, may contain . _ - (matches issue validation). */
function requireNodeSegment(raw: string): string {
  const decoded = decodeSegment(raw)
  if (!isValidNodeId(decoded)) {
    throw new ValidationError('nodeId must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ (starts with an alphanumeric character, may contain . _ -)')
  }
  return decoded
}

/**
 * POST /api/nodes/:id/forward body: listenHost/listenPort/targetPort required,
 * targetHost optional; shape (hostname without whitespace/control chars) is enforced by schema,
 * and UTF-16 length cap (<= 255 code units) is kept hand-written to match existing rules.
 */
function parseNodeForwardBody(
  body: Record<string, unknown>,
): { listenHost: string; listenPort: number; targetHost?: string; targetPort: number } {
  assertBodySchema(REQUEST_SCHEMAS.nodeForward, body, 'node forward body')
  requireUtf16LengthAtMost('listenHost', body.listenHost as string, 255)
  if (body.targetHost !== undefined) requireUtf16LengthAtMost('targetHost', body.targetHost as string, 255)
  return {
    listenHost: body.listenHost as string,
    listenPort: body.listenPort as number,
    ...(body.targetHost !== undefined ? { targetHost: body.targetHost as string } : {}),
    targetPort: body.targetPort as number,
  }
}

/**
 * POST /api/env/exec:
 * - stream=true: application/x-ndjson stream; each line is `{"type":"output","stream":...,"text":...}`
 *   (text redacted across chunks via StreamingRedactor), followed by `{"type":"exit",...}`;
 * - otherwise returns JSON EnvExecResponse once (all text redacted after aggregation).
 */
export async function handleEnvExecDomain(
  ctx: RouteContext,
  kernel: Pick<NodeRoutesTarget, 'nodes' | 'stash'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  if (ctx.segments[1] !== 'exec' || ctx.method !== 'POST' || ctx.segments[2] !== undefined) {
    return routeNotFound(redactor)
  }
  await assertProcessRequestAuth(ctx, 'allow', {
    pluginId: 'core:env',
    actionId: 'exec',
    idempotent: false,
  })
  const body = await readJsonBody(ctx.request)
  assertBodySchema(REQUEST_SCHEMAS.envExec, body, 'env exec body')
  // Cross-platform cwd absoluteness: POSIX / and Windows drive-absolute/UNC are valid;
  // drive-relative (e.g. C:relative) and relative paths are rejected (matches CLI string cwd rules).
  if (body.cwd !== undefined && !isAbsoluteTargetPath(body.cwd as string)) {
    throw new ValidationError(
      'cwd must be an absolute path (POSIX /..., Windows drive, or UNC; drive-relative and relative paths are rejected)',
    )
  }
  const request = {
    command: body.command as string | string[],
    ...(body.nodeId !== undefined ? { nodeId: body.nodeId as string } : {}),
    ...(body.cwd !== undefined ? { cwd: body.cwd as string } : {}),
    ...(body.conversationId !== undefined ? { conversationId: body.conversationId as number } : {}),
    ...(body.env !== undefined ? { env: { ...(body.env as Record<string, string>) } } : {}),
    ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs as number } : {}),
    ...(body.stream !== undefined ? { stream: body.stream as boolean } : {}),
  }
  const redactText = (text: string): string =>
    kernel.stash !== undefined ? kernel.stash.redact(text) : text

  if (body.stream === true) {
    // Streaming: StreamingRedactor retains tail buffer to prevent secrets split across chunk boundaries from leaking; flushed on finish.
    // Frame protocol aligns with @helmx/protocol EnvExecStreamFrame:
    // - per chunk `{ type: 'output', stream, text }` (redacted across chunks);
    // - final frame on completion `{ type: 'exit', ok, exitCode, timedOut }` (must follow tail flush);
    // - mid-stream error `{ type: 'error', error: { code, message, details? } }` (never fabricate exit).
    const encoder = new TextEncoder()
    const stdoutRedactor = createStreamingTextRedactor(kernel.stash)
    const stderrRedactor = createStreamingTextRedactor(kernel.stash)
    const streamAbort = new AbortController()
    const executionSignal = AbortSignal.any([ctx.request.signal, streamAbort.signal])
    // Named `readableStream` to avoid shadowing the outer `stream` boolean flag in request body.
    const readableStream = new ReadableStream<Uint8Array>({
      start(controller) {
        void (async () => {
        const write = (payload: EnvExecStreamFrame): void => {
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`))
          } catch {
            streamAbort.abort()
          }
        }
        try {
          const result = await kernel.nodes.execEnv(request, (chunk) => {
            const activeRedactor = chunk.stream === 'stderr' ? stderrRedactor : stdoutRedactor
            const safe = activeRedactor.push(chunk.text)
            if (safe !== '') write({ type: 'output', stream: chunk.stream, text: safe })
          }, executionSignal)
          // Final frame must come after flushing both per-stream tail buffers so interleaved stdout/stderr never corrupt partial secret matches.
          const stdoutTail = stdoutRedactor.flush()
          if (stdoutTail !== '') {
            write({ type: 'output', stream: 'stdout' as const, text: stdoutTail })
          }
          const stderrTail = stderrRedactor.flush()
          if (stderrTail !== '') {
            write({ type: 'output', stream: 'stderr' as const, text: stderrTail })
          }
          write({
            type: 'exit',
            ok: result.ok,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
          })
        } catch (error) {
          // Mid-stream exception: emit redacted error frame without fabricating an exit frame.
          if (error instanceof HelmxError) {
            write({
              type: 'error',
              error: {
                code: error.code,
                message: redactText(error.message),
                ...(error.details !== undefined ? { details: redactJsonValue(error.details, redactText) } : {}),
              },
            })
          } else {
            const message = error instanceof Error ? error.message : String(error)
            write({ type: 'error', error: { code: 'internal_error', message: redactText(message) } })
          }
        } finally {
          try {
            controller.close()
          } catch {
            /* already closed */
          }
        }
        })()
      },
      cancel() { streamAbort.abort() },
    })
    return new Response(readableStream, {
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-cache',
      },
    })
  }
  return jsonOk(redactor, await kernel.nodes.execEnv(request, undefined, ctx.request.signal))
}

// ---------------------------------------------------------------------------
// Node foreground port-forwarding event stream
// ---------------------------------------------------------------------------

/** forwardId path segment: `fwd-<uuid>`. */
function requireForwardSegment(raw: string): string {
  const decoded = decodeSegment(raw)
  if (!isValidForwardId(decoded)) {
    throw new ValidationError('forwardId must be in fwd-<uuid> format')
  }
  return decoded
}

/**
 * GET /api/nodes/forward/:id/events: NDJSON event stream, which itself holds a foreground lease:
 * acquired on start, released on abort/cancel—so forwarding stops when the last holder leaves (Hub
 * leaves no orphaned listeners). Emits a terminal `stopped` frame then closes cleanly (no hanging monitors);
 * if already stopped at subscribe time, emits `stopped` and closes immediately.
 */
async function getNodeForwardEvents(
  ctx: RouteContext,
  kernel: Pick<NodeRoutesTarget, 'nodeForward'>,
  forwardId: string,
): Promise<Response> {
  // Abort preflight (mirrors SSE streams in events.ts): the client may have disconnected while awaiting
  // auth (verifyToken)—adding an abort listener to an already-aborted signal never fires, so `finish`
  // would never run and the lease would leak. This body has no awaits, so there is no interleaving window
  // between this preflight and ReadableStream construction (`start` runs synchronously); no resources are
  // acquired yet, so returning immediately requires no cleanup.
  if (ctx.request.signal.aborted) {
    return errorResponse(undefined, 409, 'client_disconnected', 'client disconnected; refusing to open forwarding monitor stream')
  }
  const nodeForward = requireNodeForwardPort(kernel, 'get', 'onEvent')
  const session = nodeForward.get(forwardId)
  if (session === undefined) {
    return errorResponse(undefined, 404, 'not_found', 'forwarding session not found or already stopped')
  }
  const encoder = new TextEncoder()
  // Shared teardown bridge between start and cancel (cancel cannot see variables closed over inside start;
  // each stream instance is independent so there is no concurrency interference).
  const teardown = { run: (): void => undefined }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Single idempotent `finished` terminal flag: failed sends must NOT merely set a flag
      // (which would make `finish` short-circuit and leak the lease/subscriptions/stop hooks);
      // failures must always run the full `finish` cleanup path.
      let finished = false
      let releaseLease: (() => void) | undefined
      let offEvents: (() => void) | undefined
      const offStops: (() => void)[] = []
      const send = (event: unknown): void => {
        if (finished) return
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
        } catch {
          // Enqueue failed (downstream closed/errored): equivalent to disconnect, run full cleanup.
          finish()
        }
      }
      const finish = (): void => {
        if (finished) return
        finished = true
        releaseLease?.()
        releaseLease = undefined
        offEvents?.()
        offEvents = undefined
        for (const stop of offStops.splice(0)) stop()
        try { controller.close() } catch { /* already closed */ }
      }
      teardown.run = finish
      // Register stop listener first (handles already-stopped race via immediate microtask callback), then
      // bind lease / emit initial frame / subscribe—guarantees either the `stopped` frame or stop callback
      // closes the stream on race, and both paths release the lease.
      if (nodeForward.onStopped !== undefined) {
        offStops.push(nodeForward.onStopped(forwardId, () => finish()))
      }
      if (nodeForward.acquireLease !== undefined) {
        releaseLease = nodeForward.acquireLease(forwardId)
      }
      if (nodeForward.onEvent !== undefined) {
        offEvents = nodeForward.onEvent(forwardId, send)
      }
      send({ type: 'started', listenHost: session.listenHost, listenPort: session.listenPort })
      ctx.request.signal.addEventListener('abort', finish, { once: true })
    },
    cancel() {
      // Client cancelled stream (`body.cancel()`): release lease too (stops forwarding once last holder leaves).
      teardown.run()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' },
  })
}
