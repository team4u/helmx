/** Node gateway: one birpc instance per connection, shared by control plane and env RPC. */
import type { Server as HttpServer } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { createBirpc } from 'birpc'
import type { NodeHeartbeatInput, NodeRegisterInput, NodeRegisterResult } from '@helmx/protocol'
import type { HubConnectionLocal, NodeRegistry, NodeSideFunctions } from './registry.js'
import { attachWsUpgradeRoute } from './ws-upgrade-route.js'

export interface NodeWsGatewayOptions {
  registry: NodeRegistry
  path?: string
  registerTimeoutMs?: number
  maxPayload?: number
  log?: (message: string) => void
}
export interface NodeWsGateway { readonly onlineCount: number; close(): Promise<void> }

/**
 * Outbound transport error thrown when sending a node RPC while the WebSocket is no longer OPEN
 * (e.g. `CLOSING` or `CLOSED` before the `close` event has finished evicting the connection).
 */
export class NodeTransportClosedError extends Error {
  readonly code = 'node_transport_closed' as const
  readonly readyState: number
  constructor(readyState: number, message = `node connection is not open (readyState=${readyState})`) {
    super(message)
    this.name = 'NodeTransportClosedError'
    this.readyState = readyState
  }
}

function formatTransportError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (
    typeof error === 'object' &&
    error !== null &&
    !Array.isArray(error) &&
    Object.keys(error as Record<string, unknown>).length === 0
  ) {
    return 'remote RPC rejected without error details'
  }
  return String(error)
}

/** Max WS frame size after registration (accommodates 64 MiB base64 binary transfer + JSON RPC envelope). */
const DEFAULT_MAX_WS_PAYLOAD_BYTES = 128 * 1024 * 1024
/** Tight pre-registration frame cap to reject oversized unauthenticated payloads immediately. */
const PRE_REGISTER_MAX_BYTES = 64 * 1024

export function attachNodeWsGateway(server: HttpServer, options: NodeWsGatewayOptions): NodeWsGateway {
  const {
    registry,
    path = '/ws/node',
    registerTimeoutMs = 10_000,
    maxPayload = DEFAULT_MAX_WS_PAYLOAD_BYTES,
    // Never swallow single-send/dispatch errors silently (honest discipline): defaults to console.error;
    // only terminates the connection when the socket is already non-OPEN (send failure caused by disconnect).
    log = (message: string) => console.error(`[helmx] node gateway: ${message}`),
  } = options
  const wss = new WebSocketServer({ noServer: true, maxPayload })
  let closing: Promise<void> | undefined
  const detachUpgradeRoute = attachWsUpgradeRoute(server, {
    wss,
    path,
    isClosing: () => closing !== undefined,
    onConnection: (ws, url) => handleConnection(ws, url.searchParams.get('nodeId')),
  })

  function handleConnection(ws: WebSocket, routedNodeId: string | null): void {
    let callbacks: HubConnectionLocal | undefined
    let registering = false
    let registered = false
    const registerTimer = setTimeout(() => ws.close(4001, 'register timeout'), registerTimeoutMs)
    registerTimer.unref()
    const local = {
      async register(input: NodeRegisterInput): Promise<NodeRegisterResult> {
        if (registering || registered || !input || (routedNodeId !== null && routedNodeId !== input.nodeId)) {
          ws.close(4003, 'invalid registration')
          return { ok: false, heartbeatMs: 0, reason: 'invalid registration' }
        }
        registering = true
        const outcome = await registry.register(ws, input, (bound) => { callbacks = bound; return rpc })
        registering = false
        if (!outcome.accepted) {
          setTimeout(() => ws.close(4003, 'register rejected'), 10).unref()
          return { ok: false, heartbeatMs: 0, reason: outcome.reason }
        }
        registered = true
        clearTimeout(registerTimer)
        return { ok: true, heartbeatMs: outcome.heartbeatMs ?? registry.heartbeatIntervalMs }
      },
      heartbeat: (nodeId: string, input?: NodeHeartbeatInput) => registry.noteHeartbeat(nodeId, ws, input),
      onEnvExecOutput: (event: Parameters<HubConnectionLocal['onEnvExecOutput']>[0]) => callbacks?.onEnvExecOutput(event),
    }
    // Maps each in-flight outbound `req` object (passed unchanged through identity `serialize`) to a single-use
    // write-failure rejector for the synchronous `next() -> post(req)` handoff; WeakMap + immediate delete prevents leaks.
    const writeRejectors = new WeakMap<object, (err: Error) => void>()

    const toSendError = (err: unknown): Error =>
      ws.readyState !== ws.OPEN
        ? new NodeTransportClosedError(ws.readyState, err instanceof Error ? err.message : String(err))
        : err instanceof Error
          ? err
          : new Error(String(err))

    const reportAsyncFailure = (sendError: Error): void => {
      if (!(sendError instanceof NodeTransportClosedError)) {
        log(`node RPC transport error (async-send): ${formatTransportError(sendError)}`)
      }
      if (ws.readyState !== ws.OPEN) {
        queueMicrotask(() => {
          if (ws.readyState !== ws.OPEN) ws.terminate()
        })
      }
    }

    const rpc = createBirpc<NodeSideFunctions, typeof local>(local, {
      onRequest: async (req, next) => {
        let rejectWrite: ((err: Error) => void) | undefined
        const writeFailed = new Promise<never>((_, reject) => {
          rejectWrite = reject
        })
        const onWriteErr = (err: Error): void => {
          const reject = rejectWrite
          if (reject === undefined) return
          rejectWrite = undefined
          // Defer one microtask so `writeFailed` matches `callPromise`'s 2-hop adoption (`promise -> next() -> race`):
          // whichever settles first in the same event-loop turn (peer reply, `$close()`, or write error) wins FIFO.
          queueMicrotask(() => reject(err))
        }
        writeRejectors.set(req, onWriteErr)
        let callPromise: Promise<unknown>
        try {
          callPromise = next()
        } finally {
          writeRejectors.delete(req)
        }
        try {
          await Promise.race([callPromise, writeFailed])
        } finally {
          rejectWrite = undefined
        }
      },
      post: (data) => {
        const onWriteErr =
          typeof data === 'object' && data !== null ? writeRejectors.get(data) : undefined
        if (onWriteErr !== undefined) writeRejectors.delete(data)
        if (ws.readyState !== ws.OPEN) {
          const closedError = new NodeTransportClosedError(ws.readyState)
          // For outbound requests (`onWriteErr !== undefined`), deliver via `writeFailed` and return normally so
          // birpc's `handler()` finishes `await send(req)` and attaches `callPromise` on the same microtask turn
          // (avoiding `$close()` / fast-reply `unhandledRejection` races). Inbound replies / events throw directly
          // so birpc exits `onMessage` immediately without attempting a second `post({ e })`.
          if (onWriteErr !== undefined) {
            onWriteErr(closedError)
            return
          }
          throw closedError
        }
        try {
          ws.send(JSON.stringify(data), (err) => {
            if (err === undefined || err === null) return
            const sendError = toSendError(err)
            if (onWriteErr !== undefined) {
              onWriteErr(sendError)
              return
            }
            reportAsyncFailure(sendError)
          })
        } catch (err) {
          const sendError = toSendError(err)
          if (onWriteErr !== undefined) {
            onWriteErr(sendError)
            return
          }
          throw sendError
        }
      },
      on: (dispatch) => {
        ws.on('message', (raw) => {
          if (!registered) {
            const bytes = typeof raw === 'string'
              ? Buffer.byteLength(raw)
              : Array.isArray(raw)
                ? raw.reduce((sum, buf) => sum + buf.length, 0)
                : raw instanceof ArrayBuffer
                  ? raw.byteLength
                  : raw.length
            if (bytes > PRE_REGISTER_MAX_BYTES) {
              ws.close(1009, 'register frame exceeds byte limit')
              return
            }
          }
          let data: unknown
          try { data = JSON.parse(raw.toString()) } catch { ws.close(1007, 'invalid JSON'); return }
          if (!data || typeof data !== 'object' || Array.isArray(data)) { ws.close(1007, 'invalid RPC frame'); return }
          Promise.resolve(dispatch(data)).catch((err: unknown) => {
            // Closed/closing inbound reply send failures are already logged and handled by `onGeneralError`;
            // absorb them here without double-logging or leaking an unhandledRejection.
            if (err instanceof NodeTransportClosedError) return
            log(`node RPC dispatch failed: ${err instanceof Error ? err.message : String(err)}`)
          })
        })
      },
      // Outbound failures (`functionName === undefined`) ALWAYS return `false` so callers receive the real
      // rejection (never swallowed into `undefined`). Inbound reply failures (`functionName !== undefined`)
      // also return `false` so birpc exits `onMessage` immediately instead of attempting a second `post({ e })`
      // on a dead socket; `Promise.resolve(dispatch(data)).catch(...)` above safely absorbs closed-socket reply
      // failures with zero unhandled rejections. Defer `ws.terminate()` off birpc's catch frame so birpc's
      // `finally` removes the failed pending id before `$close()` runs.
      onGeneralError: (error, functionName) => {
        log(`node RPC transport error (${functionName ?? 'outbound'}): ${formatTransportError(error)}`)
        if (ws.readyState !== ws.OPEN) {
          queueMicrotask(() => {
            if (ws.readyState !== ws.OPEN) ws.terminate()
          })
        }
        return false
      },
      // Identity `serialize`: `onRequest` keys `writeRejectors` WeakMap on the `req` reference handed to `post`.
      serialize: (data) => data,
      deserialize: (data) => data as never,
      // 35 min (> 30 min ENV_EXEC_MAX_TIMEOUT_MS) so max-timeout envExec + drain/spill never race birpc RPC timeout.
      timeout: 35 * 60 * 1000,
    })
    const cleanup = (): void => { clearTimeout(registerTimer); rpc.$close() }
    ws.once('close', cleanup)
    ws.once('error', () => { cleanup(); ws.terminate() })
  }
  return {
    get onlineCount() { return registry.list().length },
    close() {
      if (!closing) closing = (async () => {
        detachUpgradeRoute()
        for (const socket of wss.clients) socket.terminate()
        await registry.close()
        await new Promise<void>((resolve) => wss.close(() => resolve()))
      })()
      return closing
    },
  }
}
