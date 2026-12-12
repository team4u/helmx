/**
 * Shared test fixtures for `@helmx/envfabric` (`FakeSocket`, `registerFakeNode`, auto-closing `NodeRegistry`).
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import type { WebSocket as WsSocket } from 'ws'
import { HelmxError, type NodeCapabilities } from '@helmx/protocol'
import type { CleanupRegistrar } from '@helmx/test-kit/node'

export const isHelmx =
  (code: string, status?: number) =>
  (error: unknown): boolean =>
    error instanceof HelmxError && error.code === code && (status === undefined || error.status === status)
import {
  attachNodeTunnelGateway,
  attachNodeWsGateway,
  createEnvFabric,
  NodeRegistry,
  type EnvFabric,
  type NodeRegistryOptions,
} from '../../src/index.js'
import { testRegistryOf } from '../../src/testing.js'

/** Dual-purpose socket stub supporting both WebSocket (`readyState`/`close`) and raw net (`destroyed`) shapes. */
export class FakeSocket extends EventEmitter {
  OPEN = 1
  CLOSED = 3
  readyState = 1
  destroyed = false
  close(): void {
    this.readyState = 3
    this.emit('close')
  }
  destroy(): this {
    this.destroyed = true
    return this
  }
}

export function createTestRegistry(t: CleanupRegistrar, options?: NodeRegistryOptions): NodeRegistry {
  const registry = new NodeRegistry(options ?? { authenticate: () => true })
  t.onTestFinished(async () => {
    await registry.close()
  })
  return registry
}

export async function registerFakeNode(
  registry: NodeRegistry,
  nodeId: string,
  options: {
    rpc?: Record<string, unknown>
    capabilities?: NodeCapabilities
    hostname?: string
    platform?: string
  } = {},
): Promise<FakeSocket> {
  const socket = new FakeSocket()
  const rpc: Record<string, unknown> = { $close() {}, ...(options.rpc ?? {}) }
  const outcome = await registry.register(
    socket as unknown as WsSocket,
    {
      nodeId,
      token: `${nodeId}:secret`,
      hostname: options.hostname ?? 'h',
      platform: options.platform ?? 'linux',
      ...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
    },
    () => rpc as never,
  )
  assert.equal(outcome.accepted, true)
  return socket
}

/** Minimal EnvFabric Hub (HTTP server + WS node gateway + optional tunnel gateway). */
export async function startFabricHub(options: {
  authenticate: (nodeId: string, token: string) => boolean
  withTunnelGateway?: boolean
  t?: CleanupRegistrar
}): Promise<{ baseUrl: string; server: http.Server; fabric: EnvFabric; close: () => Promise<void> }> {
  const fabric = createEnvFabric({
    authenticate: options.authenticate,
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 60_000,
  })
  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const registry = testRegistryOf(fabric)
  const gateway = attachNodeWsGateway(server, { registry })
  const tunnelGateway = options.withTunnelGateway ? attachNodeTunnelGateway(server, { registry }) : undefined
  const close = async () => {
    if (tunnelGateway) await tunnelGateway.close()
    await gateway.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await fabric.dispose()
  }
  options.t?.onTestFinished(close)
  return { baseUrl: `http://127.0.0.1:${address.port}`, server, fabric, close }
}
