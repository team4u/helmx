import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { createBirpc } from 'birpc'
import { WebSocket, type WebSocket as WsSocket } from 'ws'
import { FileError, err, ok, type BinaryReader, type ExecutionEnv, type FileInfo, type Result } from '@earendil-works/pi-durable/env'
import { HelmxError, NODE_RPC_OFFER, pickDefinedFields, type NodeCapabilities, type NodeRegisterInput, type NodeRegisterResult } from '@helmx/protocol'
import { createNodeDaemon, type NodeDaemon } from '@helmx/node'
import { useTempDir as makeDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import {
  attachNodePipeGateway, attachNodeTunnelGateway, attachNodeWsGateway, createEnvFabric, NodeRegistry,
  type EnvFabric, type HubConnectionLocal, type NodeRegistryOptions, type NodePipeGatewayOptions,
} from '../../src/index.js'

export type FabricOpts = Parameters<typeof createEnvFabric>[0]
import { testRegistryOf } from '../../src/testing.js'

export const isHelmx = (code: string, status?: number) => (error: unknown): boolean =>
  error instanceof HelmxError && error.code === code && (status === undefined || error.status === status)

export const detailsOf = (e: unknown): Record<string, unknown> =>
  e instanceof HelmxError && typeof e.details === 'object' && e.details !== null ? (e.details as Record<string, unknown>) : {}

export const rejectsHelmx = (fn: Promise<unknown> | (() => Promise<unknown>), code: string, status?: number, extra?: (e: HelmxError) => boolean) =>
  assert.rejects(fn, (e: unknown) => isHelmx(code, status)(e) && (!extra || extra(e as HelmxError)))

export class FakeSocket extends EventEmitter {
  OPEN = 1; CLOSED = 3; readyState = 1; destroyed = false
  close(): void { this.readyState = 3; this.emit('close') }
  destroy(): this { this.destroyed = true; return this }
}

export function createTestRegistry(t: CleanupRegistrar, options?: NodeRegistryOptions): NodeRegistry {
  const registry = new NodeRegistry(options ?? { authenticate: () => true })
  t.onTestFinished(() => registry.close())
  return registry
}

export function createTestFabric(t: CleanupRegistrar, options: FabricOpts = {}): EnvFabric {
  const fabric = createEnvFabric(options)
  t.onTestFinished(() => fabric.dispose())
  return fabric
}

export async function registerFakeNode(
  registry: NodeRegistry,
  nodeId: string,
  options: Partial<Pick<NodeRegisterInput, 'hostname' | 'platform' | 'version' | 'installMode' | 'health'>> & { capabilities?: Partial<NodeCapabilities>; rpc?: Record<string, unknown> } = {},
): Promise<FakeSocket> {
  const socket = new FakeSocket()
  const rpc: Record<string, unknown> = { $close() {}, ...(options.rpc ?? {}) }
  const outcome = await registry.register(
    socket as unknown as WsSocket,
    {
      nodeId, token: `${nodeId}:secret`, hostname: options.hostname ?? 'h', platform: options.platform ?? 'linux',
      ...NODE_RPC_OFFER, capabilities: { ...NODE_RPC_OFFER.capabilities, upgrades: false, ...options.capabilities },
      ...pickDefinedFields(options, 'version', 'installMode', 'health'),
    },
    () => rpc as never,
  )
  assert.equal(outcome.accepted, true)
  return socket
}

export async function listenHttpServer(t?: CleanupRegistrar): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const close = () => new Promise<void>((r) => server.close(() => r()))
  t?.onTestFinished(close)
  return { server, port: (server.address() as net.AddressInfo).port, close }
}

export async function startTcpServer(t: CleanupRegistrar, onConn: (socket: net.Socket) => void) {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((s) => {
    sockets.add(s); s.on('error', () => undefined); s.once('close', () => sockets.delete(s)); onConn(s)
  })
  server.on('error', () => undefined)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.onTestFinished(async () => { for (const s of sockets) s.destroy(); await new Promise<void>((r) => server.close(() => r())) })
  return { port: (server.address() as net.AddressInfo).port, server }
}

export async function openStreamGateway(
  t: CleanupRegistrar, kind: 'pipe' | 'tunnel',
  { registry: registryOptions, ...options }: Omit<NodePipeGatewayOptions, 'registry'> & { registry?: NodeRegistryOptions },
) {
  const registry = createTestRegistry(t, registryOptions)
  const { server, port } = await listenHttpServer(t)
  const attach = kind === 'pipe' ? attachNodePipeGateway : attachNodeTunnelGateway
  const gateway = attach(server, { registry, ...options })
  t.onTestFinished(() => gateway.close())
  return { registry, url: `ws://127.0.0.1:${port}/ws/node-${kind}` }
}

export async function startFabricHub(t: CleanupRegistrar, authenticate: NodeRegistryOptions['authenticate'], mode: 'node' | 'tunnel' | 'all' = 'node') {
  const fabric = createTestFabric(t, { authenticate, heartbeatIntervalMs: 60_000, heartbeatTimeoutMs: 60_000 })
  const { server, port } = await listenHttpServer(t)
  const registry = testRegistryOf(fabric)
  const gateway = mode === 'all' ? fabric.control.attach(server) : attachNodeWsGateway(server, { registry })
  t.onTestFinished(() => gateway.close())
  if (mode === 'tunnel') {
    const tunnel = attachNodeTunnelGateway(server, { registry })
    t.onTestFinished(() => tunnel.close())
  }
  return { baseUrl: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws/node`, fabric, registry }
}

export async function startTestHub(t: CleanupRegistrar, nodeId: string, secret = 'secret', mode: 'node' | 'tunnel' | 'all' = 'node') {
  const token = `${nodeId}:${secret}`
  const hub = await startFabricHub(t, (id, value) => id === nodeId && value === token, mode)
  async function startDaemon(): Promise<NodeDaemon> {
    const daemon = await createNodeDaemon({
      hubUrl: hub.baseUrl, identity: { nodeId, token }, dataDir: makeDir(t, `helmx-node-${nodeId}-`),
      reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 200, log: () => undefined,
    })
    t.onTestFinished(() => daemon.close())
    assert.equal(await daemon.waitUntilRegistered(10_000), true, `daemon ${nodeId} should register`)
    return daemon
  }
  return { ...hub, startDaemon }
}

export async function openWs(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url)
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject) })
  return ws
}

export async function sendWsFrame(url: string, payload: string | ArrayBuffer | Buffer): Promise<{ frames: string[]; closeCode: number }> {
  const ws = new WebSocket(url)
  const frames: string[] = []
  let closeCode = -1
  await new Promise<void>((resolve) => {
    ws.on('open', () => ws.send(payload))
    ws.on('message', (raw) => frames.push(raw.toString('utf8')))
    ws.on('close', (code) => { closeCode = code; resolve() })
  })
  return { frames, closeCode }
}

export async function connectRawBirpcNode(
  t: CleanupRegistrar,
  wsUrl: string,
  opts: { nodeId: string; secret?: string; platform?: string; version?: string; capabilities?: Partial<NodeCapabilities>; handlers?: Record<string, (...args: never[]) => unknown> },
) {
  const ws = await openWs(`${wsUrl}?nodeId=${encodeURIComponent(opts.nodeId)}`)
  const receivedFrames: unknown[] = []
  const local = { onEnvExecOutput: () => undefined, onIpcEvent: () => undefined, onIpcClosed: () => undefined, ...opts.handlers }
  const rpc = createBirpc<HubConnectionLocal & { register(input: NodeRegisterInput): Promise<NodeRegisterResult> }, typeof local>(local, {
    post: (data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)) },
    on: (fn) => {
      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8'))
          receivedFrames.push(parsed); fn(parsed)
        } catch { /* ignore non-JSON */ }
      })
    },
    serialize: (d) => d, deserialize: (d) => d, timeout: 10_000,
  })
  const close = () => { try { rpc.$close() } catch { /* closed */ } ws.terminate() }
  t.onTestFinished(close)
  const reg = await rpc.register({
    nodeId: opts.nodeId, token: `${opts.nodeId}:${opts.secret ?? 'secret'}`, hostname: 'fake-node',
    platform: 'platform' in opts ? (opts.platform ?? '') : 'linux',
    ...(opts.version !== undefined ? { version: opts.version } : {}),
    ...NODE_RPC_OFFER, capabilities: { ...NODE_RPC_OFFER.capabilities, upgrades: false, envScanTree: false, envWatch: false, ...opts.capabilities },
  })
  return { ws, rpc, reg, receivedFrames, close }
}

export function trackUnhandled(t: CleanupRegistrar): unknown[] {
  const unhandled: unknown[] = []
  const onUnhandled = (r: unknown) => { unhandled.push(r) }
  process.on('unhandledRejection', onUnhandled)
  t.onTestFinished(() => { process.off('unhandledRejection', onUnhandled) })
  return unhandled
}

export async function readWebStream(stream: ReadableStream<Uint8Array>): Promise<{ chunks: Uint8Array[]; bytes: Uint8Array }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  try {
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value) }
  } finally { reader.releaseLock() }
  return { chunks, bytes: new Uint8Array(Buffer.concat(chunks)) }
}

export type MockFsEntry = { kind: 'file' | 'directory' | 'symlink'; bytes?: Uint8Array; canonical?: string }

export function makeRemoteMockEnv(nodeId: string, shape: 'posix' | 'win32', files: Map<string, MockFsEntry>): ExecutionEnv {
  const sep = shape === 'win32' ? '\\' : '/'
  const normKey = (p: string) => shape === 'win32' ? p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : p === '/' ? '/' : p.replace(/\/+$/, '')
  const joinSegs = (rest: string) => {
    const segs: string[] = []
    for (const seg of rest.split(sep)) { if (seg && seg !== '.') { if (seg === '..') segs.pop(); else segs.push(seg) } }
    return segs
  }
  const notFound = <T,>(p: string): Result<T, FileError> => err(new FileError('not_found', 'not found', p))
  const mock: Partial<ExecutionEnv> = {
    id: `remote:${nodeId}`,
    absolutePath: async (p) => ok(p),
    joinPath: async (parts) => {
      if (shape === 'win32') {
        const joined = parts.join('\\').replace(/\//g, '\\')
        const prefix = /^[A-Za-z]:/.exec(joined)?.[0] ?? ''
        return ok(`${prefix}\\${joinSegs(prefix ? joined.slice(prefix.length) : joined).join('\\')}`)
      }
      return ok(`/${joinSegs(parts.join('/')).join('/')}`)
    },
    canonicalPath: async (p) => { const e = files.get(normKey(p)); return e ? ok(e.canonical ?? p) : notFound(p) },
    fileInfo: async (p): Promise<Result<FileInfo, FileError>> => {
      const e = files.get(normKey(p))
      return e ? ok({ name: p.split(sep).pop() ?? p, path: p, kind: e.kind, size: e.bytes?.byteLength ?? 0, mtimeMs: 12345 }) : notFound(p)
    },
    readBinaryFile: async (p) => { const e = files.get(normKey(p)); return e?.kind === 'file' && e.bytes ? ok(new Uint8Array(e.bytes)) : notFound(p) },
    readTextFile: async (p) => { const e = files.get(normKey(p)); return e?.kind === 'file' && e.bytes ? ok(new TextDecoder().decode(e.bytes)) : notFound(p) },
    writeFile: async (p, content) => {
      files.set(normKey(p), { kind: 'file', bytes: typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content), canonical: p })
      return ok(undefined)
    },
    openBinaryReader: async (p, opts): Promise<Result<BinaryReader, FileError>> => {
      const e = files.get(normKey(p))
      if (!e) return notFound(p)
      if (opts?.noFollow && e.kind === 'symlink') return err(new FileError('invalid', 'ELOOP', p))
      const data = e.bytes ?? new Uint8Array(0)
      return ok({
        info: async () => ok({ name: p.split(sep).pop() ?? p, path: p, kind: e.kind, size: data.byteLength, mtimeMs: 12345 }),
        read: async (offset, length) => ok(data.slice(offset, offset + length)),
        scanLines: async () => err(new FileError('not_supported', 'not supported', p)),
        close: async () => {},
      })
    },
  }
  return mock as ExecutionEnv
}
