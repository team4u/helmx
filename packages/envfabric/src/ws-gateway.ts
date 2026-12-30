/** Node gateway: one birpc instance per `/ws/node` connection, shared by control plane and env RPC. */
import { errorMessageOf, nodeRpcAllowed, type NodeProtocol } from '@helmx/protocol'
import type { Server as HttpServer } from 'node:http'
import type { WebSocket } from 'ws'
import { createSocketBirpcEvents } from '@helmx/env-io/internal/ws'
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

export class NodeTransportClosedError extends Error {
  readonly code = 'node_transport_closed' as const
  readonly readyState: number
  constructor(readyState: number, message = `node connection is not open (readyState=${readyState})`) {
    super(message)
    this.name = 'NodeTransportClosedError'
    this.readyState = readyState
  }
}

const DEFAULT_MAX_WS_PAYLOAD_BYTES = 128 * 1024 * 1024
const PRE_REGISTER_MAX_BYTES = 64 * 1024

function formatTransportError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && !Array.isArray(error) && Object.keys(error).length === 0) {
    return 'remote RPC rejected without error details'
  }
  return String(error)
}

export function attachNodeWsGateway(server: HttpServer, options: NodeWsGatewayOptions): NodeWsGateway {
  const {
    registry,
    path = '/ws/node',
    registerTimeoutMs = 10_000,
    maxPayload = DEFAULT_MAX_WS_PAYLOAD_BYTES,
    log = (message: string) => console.error(`[helmx] node gateway: ${message}`),
  } = options
  const route = attachWsUpgradeRoute(server, {
    path, maxPayload,
    onConnection: (ws, url) => handleConnection(ws, url.searchParams.get('nodeId')),
    onClose: () => registry.close(),
  })

  function handleConnection(ws: WebSocket, routedNodeId: string | null): void {
    let callbacks: HubConnectionLocal | undefined
    let registering = false
    let registered = false
    let protocol: NodeProtocol | undefined
    let release!: () => void
    const registrationSent = new Promise<void>(resolve => { release = resolve })
    const registerTimer = setTimeout(() => ws.close(4001, 'register timeout'), registerTimeoutMs)
    registerTimer.unref()
    const writeRejectors = new WeakMap<object, (err: Error) => void>()

    const toSendError = (err: unknown): Error =>
      ws.readyState !== ws.OPEN
        ? new NodeTransportClosedError(ws.readyState, errorMessageOf(err))
        : err instanceof Error ? err : new Error(String(err))

    const terminateIfClosed = () => {
      if (ws.readyState !== ws.OPEN) queueMicrotask(() => { if (ws.readyState !== ws.OPEN) ws.terminate() })
    }

    const local = {
      async register(input: NodeRegisterInput): Promise<NodeRegisterResult> {
        if (registering || protocol || !input || (routedNodeId !== null && routedNodeId !== input.nodeId)) {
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
        protocol = outcome.protocol
        return { ok: true, heartbeatMs: outcome.heartbeatMs, protocol }
      },
      heartbeat: (nodeId: string, input?: NodeHeartbeatInput) => registry.noteHeartbeat(nodeId, ws, input),
      onEnvWatchEvent: (event: Parameters<HubConnectionLocal['onEnvWatchEvent']>[0]) => callbacks?.onEnvWatchEvent(event),
      onEnvExecOutput: (event: Parameters<HubConnectionLocal['onEnvExecOutput']>[0]) => callbacks?.onEnvExecOutput(event),
    }

    const rpc = createBirpc<NodeSideFunctions, typeof local>(local, {
      onRequest: async (req, next) => {
        // Publication can synchronously wake work. Send the negotiated result before the first call.
        if (!registered && req.m !== 'nodeProbeUpgrade') await registrationSent
        let rejectWrite: ((err: Error) => void) | undefined
        const writeFailed = new Promise<never>((_, reject) => { rejectWrite = reject })
        writeRejectors.set(req, (err) => {
          const reject = rejectWrite
          if (!reject) return
          rejectWrite = undefined
          queueMicrotask(() => reject(err))
        })
        let callPromise: Promise<unknown>
        try { callPromise = next() } finally { writeRejectors.delete(req) }
        try { await Promise.race([callPromise, writeFailed]) } finally { rejectWrite = undefined }
      },
      post: (data) => {
        // birpc events bypass onRequest, so enforce the negotiated set at the write boundary.
        if (data.t === 'q' && !(registering && data.m === 'nodeProbeUpgrade') &&
            (!registered || !protocol || !nodeRpcAllowed(protocol, data.m))) {
          throw new Error(`RPC ${data.m} was not negotiated`)
        }
        const onWriteErr = typeof data === 'object' && data !== null ? writeRejectors.get(data) : undefined
        if (onWriteErr) writeRejectors.delete(data)
        if (ws.readyState !== ws.OPEN) {
          const closedError = new NodeTransportClosedError(ws.readyState)
          if (onWriteErr) { onWriteErr(closedError); return }
          throw closedError
        }
        try {
          ws.send(JSON.stringify(data), (err) => {
            if (err == null) return
            const sendError = toSendError(err)
            if (onWriteErr) { onWriteErr(sendError); return }
            if (!(sendError instanceof NodeTransportClosedError)) log(`node RPC transport error (async-send): ${formatTransportError(sendError)}`)
            terminateIfClosed()
          })
          if (protocol && data?.r?.protocol === protocol) {
            registered = true
            clearTimeout(registerTimer)
            release()
          }
        } catch (err) {
          const sendError = toSendError(err)
          if (onWriteErr) { onWriteErr(sendError); return }
          throw sendError
        }
      },
      ...createSocketBirpcEvents(ws, (_, kind) => {
        if (kind === 'size') ws.close(1009, 'register frame exceeds byte limit')
        else ws.close(1007, kind === 'json' ? 'invalid JSON' : 'invalid RPC frame')
      }, {
        maxBytes: () => registered ? undefined : PRE_REGISTER_MAX_BYTES,
        onDispatchError(err) {
          if (err instanceof NodeTransportClosedError) return
          log(`node RPC dispatch failed: ${errorMessageOf(err)}`)
        },
      }),
      onGeneralError: (error, functionName) => {
        log(`node RPC transport error (${functionName ?? 'outbound'}): ${formatTransportError(error)}`)
        terminateIfClosed()
        return false
      },
      serialize: (data) => data,
      deserialize: (data) => {
        if (data?.t === 'q' && data.m === 'register' && !data.i) {
          ws.close(4003, 'registration requires a reply')
          throw new Error('registration requires a reply')
        }
        return data
      },
      timeout: 35 * 60 * 1000,
    })

    const cleanup = () => { clearTimeout(registerTimer); rpc.$close(); protocol = undefined; release() }
    ws.once('close', cleanup)
    ws.once('error', () => { cleanup(); ws.terminate() })
  }

  return {
    get onlineCount() { return registry.list().filter(c => c.protocol.rpcVersion !== null).length },
    close: route.close,
  }
}
