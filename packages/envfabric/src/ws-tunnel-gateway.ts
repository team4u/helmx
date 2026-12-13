/**
 * Dedicated gateway for node passthrough tunnels: `/ws/node-tunnel`.
 * Delegates first-frame JSON auth and Duplex handoff to `ws-stream-gateway.ts`.
 */
import type { Server as HttpServer } from 'node:http'
import type { NodeTunnelHello } from '@helmx/protocol'
import type { NodeRegistry } from './registry.js'
import {
  attachNodeStreamGateway,
  normalizeHelloFrame,
  type NodeStreamGatewayHandle,
} from './ws-stream-gateway.js'

export interface NodeTunnelGatewayOptions {
  registry: NodeRegistry
  path?: string
  /** First-frame hello timeout (ms), defaults to 10s (matching `/ws/node` gateway). */
  helloTimeoutMs?: number
  /** Override RFC 6455 ping keepalive interval in ms (defaults to 20s; <= 0 disables). */
  keepaliveIntervalMs?: number
  /** Override consecutive missed pongs before terminating idle dead tunnels (defaults to 3). */
  keepaliveMaxMissedPongs?: number
  log?: (message: string) => void
}

export type NodeTunnelGateway = NodeStreamGatewayHandle

const HELLO_MAX_BYTES = 4096
const DEFAULT_HELLO_TIMEOUT_MS = 10_000

const isHello = (data: unknown): data is NodeTunnelHello =>
  data !== null &&
  typeof data === 'object' &&
  !Array.isArray(data) &&
  typeof (data as Record<string, unknown>)['tunnelId'] === 'string' &&
  typeof (data as Record<string, unknown>)['nodeId'] === 'string' &&
  typeof (data as Record<string, unknown>)['token'] === 'string'

/** Normalize an inbound WebSocket `RawData` first hello frame and enforce `HELLO_MAX_BYTES`. */
export function normalizeTunnelHelloFrame(
  raw: unknown,
  maxBytes = HELLO_MAX_BYTES,
): { ok: true; text: string } | { ok: false; message: string } {
  return normalizeHelloFrame(raw, 'tunnel', maxBytes)
}

export function attachNodeTunnelGateway(server: HttpServer, options: NodeTunnelGatewayOptions): NodeTunnelGateway {
  const {
    registry,
    path = '/ws/node-tunnel',
    helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS,
    keepaliveIntervalMs,
    keepaliveMaxMissedPongs,
    log = (message: string) => console.error(`[helmx] node tunnel gateway: ${message}`),
  } = options
  return attachNodeStreamGateway<NodeTunnelHello>(server, {
    label: 'tunnel',
    path,
    helloMaxBytes: HELLO_MAX_BYTES,
    helloTimeoutMs,
    ...(keepaliveIntervalMs !== undefined ? { keepaliveIntervalMs } : {}),
    ...(keepaliveMaxMissedPongs !== undefined ? { keepaliveMaxMissedPongs } : {}),
    log,
    idField: 'tunnelId',
    isHello,
    accept: (nodeId, token, tunnelId) => registry.acceptTunnel(nodeId, token, tunnelId),
    grant: (tunnelId, duplex) => registry.grantTunnel(tunnelId, duplex),
    reject: (tunnelId, error) => registry.rejectTunnel(tunnelId, error),
    closedErrorCode: 'node_tunnel_connect_failed',
    authFailureMessage: 'tunnel rejected: invalid tunnelId, superseded node, or auth failure',
  })
}
