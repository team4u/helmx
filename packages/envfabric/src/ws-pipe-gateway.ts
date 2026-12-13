/**
 * Dedicated gateway for cross-node bidirectional pipe processes: `/ws/node-pipe`.
 * Delegates first-frame JSON auth and Duplex handoff to `ws-stream-gateway.ts`.
 */
import type { Server as HttpServer } from 'node:http'
import {
  NODE_PIPE_HELLO_MAX_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeHello,
} from '@helmx/protocol'
import type { NodeRegistry } from './registry.js'
import {
  attachNodeStreamGateway,
  normalizeHelloFrame,
  type NodeStreamGatewayHandle,
} from './ws-stream-gateway.js'

export interface NodePipeGatewayOptions {
  registry: NodeRegistry
  path?: string
  /** First-frame hello timeout (ms), defaults to 10s. */
  helloTimeoutMs?: number
  /** Override RFC 6455 ping keepalive interval in ms (defaults to 20s; <= 0 disables). */
  keepaliveIntervalMs?: number
  /** Override consecutive missed pongs before terminating idle dead pipes (defaults to 3). */
  keepaliveMaxMissedPongs?: number
  log?: (message: string) => void
}

export type NodePipeGateway = NodeStreamGatewayHandle

const DEFAULT_HELLO_TIMEOUT_MS = 10_000

const isPipeHello = (data: unknown): data is NodePipeHello =>
  data !== null &&
  typeof data === 'object' &&
  !Array.isArray(data) &&
  typeof (data as Record<string, unknown>)['pipeId'] === 'string' &&
  typeof (data as Record<string, unknown>)['nodeId'] === 'string' &&
  typeof (data as Record<string, unknown>)['token'] === 'string'

/** Normalize an inbound WebSocket `RawData` first hello frame and enforce `NODE_PIPE_HELLO_MAX_BYTES`. */
export function normalizePipeHelloFrame(
  raw: unknown,
  maxBytes = NODE_PIPE_HELLO_MAX_BYTES,
): { ok: true; text: string } | { ok: false; message: string } {
  return normalizeHelloFrame(raw, 'pipe', maxBytes)
}

export function attachNodePipeGateway(server: HttpServer, options: NodePipeGatewayOptions): NodePipeGateway {
  const {
    registry,
    path = '/ws/node-pipe',
    helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS,
    keepaliveIntervalMs,
    keepaliveMaxMissedPongs,
    log = (message: string) => console.error(`[helmx] node pipe gateway: ${message}`),
  } = options
  return attachNodeStreamGateway<NodePipeHello>(server, {
    label: 'pipe',
    path,
    helloMaxBytes: NODE_PIPE_HELLO_MAX_BYTES,
    helloTimeoutMs,
    streamHighWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
    ...(keepaliveIntervalMs !== undefined ? { keepaliveIntervalMs } : {}),
    ...(keepaliveMaxMissedPongs !== undefined ? { keepaliveMaxMissedPongs } : {}),
    log,
    idField: 'pipeId',
    isHello: isPipeHello,
    accept: (nodeId, token, pipeId) => registry.acceptPipe(nodeId, token, pipeId),
    grant: (pipeId, duplex) => registry.grantPipe(pipeId, duplex),
    reject: (pipeId, error) => registry.rejectPipe(pipeId, error),
    closedErrorCode: 'node_pipe_open_failed',
    rejectSendOkFailure: true,
    authFailureMessage: 'pipe rejected: invalid pipeId, superseded node epoch, or auth failure',
  })
}
