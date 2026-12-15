import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { createBirpc } from 'birpc'
import { WebSocket, type WebSocket as WsSocket } from 'ws'
import { FileError, err, ok, type BinaryReader, type ExecutionEnv, type FileInfo, type Result } from '@earendil-works/pi-durable/env'
import { HelmxError, type NodeCapabilities, type NodeRegisterInput, type NodeRegisterResult } from '@helmx/protocol'
import { createNodeDaemon, type NodeDaemon } from '@helmx/node'
import { cleanupDir, makeTempDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import {
  attachNodePipeGateway, attachNodeTunnelGateway, attachNodeWsGateway, createEnvFabric, NodeRegistry,
  type EnvFabric, type HubConnectionLocal, type NodeRegistryOptions,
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
  options: { rpc?: Record<string, unknown>; capabilities?: NodeCapabilities; hostname?: string; platform?: string; version?: string; installMode?: NodeRegisterInput['installMode']; health?: NodeRegisterInput['health'] } = {},
): Promise<FakeSocket> {
  const socket = new FakeSocket()
  const rpc: Record<string, unknown> = { $close() {}, ...(options.rpc ?? {}) }
  const outcome = await registry.register(
    socket as unknown as WsSocket,
    {
      nodeId, token: `${nodeId}:secret`, hostname: options.hostname ?? 'h', platform: options.platform ?? 'linux',
      ...(options.version !== undefined ? { version: options.version } : {}),
      ...(options.installMode !== undefined ? { installMode: options.installMode } : {}),
      ...(options.health !== undefined ? { health: options.health } : {}),
      ...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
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

export async function startFabricHub(options: {
  authenticate: (nodeId: string, token: string) => boolean
  withTunnelGateway?: boolean; withPipeGateway?: boolean; attachAll?: boolean; t?: CleanupRegistrar
}) {
  const fabric = createEnvFabric({ authenticate: options.authenticate, heartbeatIntervalMs: 60_000, heartbeatTimeoutMs: 60_000 })
  const { server, port, close: closeServer } = await listenHttpServer()
  const registry = testRegistryOf(fabric)
  const closers: Array<() => Promise<void>> = []
  if (options.attachAll) {
    const all = fabric.control.attach(server); closers.push(() => all.close())
  } else {
    const gw = attachNodeWsGateway(server, { registry }); closers.push(() => gw.close())
    if (options.withTunnelGateway) { const tgw = attachNodeTunnelGateway(server, { registry }); closers.push(() => tgw.close()) }
    if (options.withPipeGateway) { const pgw = attachNodePipeGateway(server, { registry }); closers.push(() => pgw.close()) }
  }
  const close = async () => { for (const fn of closers.reverse()) await fn(); await closeServer(); await fabric.dispose() }
  options.t?.onTestFinished(close)
  return { baseUrl: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws/node`, server, fabric, registry, close }
}

export async function startRealDaemon(t: CleanupRegistrar, hubUrl: string, nodeId: string, secret = 'secret', extra?: Partial<Parameters<typeof createNodeDaemon>[0]>): Promise<NodeDaemon> {
  const dataDir = await makeTempDir(`helmx-node-${nodeId}-`)
  const daemon = await createNodeDaemon({
    hubUrl, identity: { nodeId, token: `${nodeId}:${secret}` }, dataDir,
    reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 200, log: () => undefined, ...extra,
  })
  t.onTestFinished(async () => { await daemon.close(); await cleanupDir(dataDir) })
  assert.equal(await daemon.waitUntilRegistered(10_000), true, `daemon ${nodeId} should register`)
  return daemon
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
  opts: { nodeId: string; secret?: string; platform?: string; version?: string; capabilities?: NodeRegisterInput['capabilities']; handlers?: Record<string, (...args: never[]) => unknown> },
) {
  const ws = await openWs(`${wsUrl}?nodeId=${encodeURIComponent(opts.nodeId)}`)
  const receivedFrames: unknown[] = []
  const local: Record<string, unknown> = { onEnvExecOutput: () => undefined, onIpcEvent: () => undefined, onIpcClosed: () => undefined, ...(opts.handlers ?? {}) }
  const rpc = createBirpc<HubConnectionLocal & { register(input: NodeRegisterInput): Promise<NodeRegisterResult> }, Record<string, (...args: unknown[]) => unknown>>(local as never, {
    post: (data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)) },
    on: (fn) => {
      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8'))
          receivedFrames.push(parsed); fn(parsed as never)
        } catch { /* ignore non-JSON */ }
      })
    },
    serialize: (d) => d, deserialize: (d) => d as never, timeout: 10_000,
  })
  const close = () => { try { rpc.$close() } catch { /* closed */ } ws.terminate() }
  t.onTestFinished(close)
  const reg = await rpc.register({
    nodeId: opts.nodeId, token: `${opts.nodeId}:${opts.secret ?? 'secret'}`, hostname: 'fake-node',
    platform: 'platform' in opts ? (opts.platform ?? '') : 'linux',
    ...(opts.version !== undefined ? { version: opts.version } : {}),
    ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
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

export async function readNodeStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

export async function readWebStream(stream: ReadableStream<Uint8Array>): Promise<{ chunks: Uint8Array[]; bytes: Uint8Array }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  try {
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value) }
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let offset = 0
  for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength }
  return { chunks, bytes }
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
