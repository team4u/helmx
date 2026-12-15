/**
 * Hub-side foreground TCP port forwarding over `EnvFabric.openTunnel` with holder-lease lifecycle.
 */
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { HelmxError, type NodeForwardEvent, type NodeForwardInput, type NodeForwardSession } from '@helmx/protocol'
import type { Duplex } from 'node:stream'
import type { ExecutionPort } from './fabric.js'

export type { NodeForwardEvent, NodeForwardInput, NodeForwardSession } from '@helmx/protocol'

const NODE_FORWARD_LEASE_TIMEOUT_MS = 15_000

interface ActiveForward {
  session: NodeForwardSession
  server: net.Server
  tunnels: Set<Duplex>
  events: EventEmitter
  stopWaiters: Set<() => void>
  holders: number
  leaseTimer: NodeJS.Timeout | undefined
  stopPromise: Promise<void> | undefined
  sessionRemoved: boolean
  stopped(): boolean
  stop(reason: string): Promise<void>
}

export class NodeForwardService {
  readonly #fabric: Pick<ExecutionPort, 'openTunnel'>
  readonly #forwards = new Map<string, ActiveForward>()
  #closed = false

  constructor(
    fabric: Pick<ExecutionPort, 'openTunnel'>,
    private readonly leaseTimeoutMs: number = NODE_FORWARD_LEASE_TIMEOUT_MS,
    private readonly options?: { assertWritable?: () => void },
  ) {
    this.#fabric = fabric
  }

  async start(nodeId: string, input: NodeForwardInput): Promise<NodeForwardSession> {
    if (this.#closed) throw new HelmxError('node_offline', 'forwarding service is closed', 409)
    this.options?.assertWritable?.()
    const forwardId = `fwd-${randomUUID()}`
    const targetHost = input.targetHost ?? '127.0.0.1'
    const session: NodeForwardSession = {
      forwardId, nodeId, listenHost: input.listenHost, listenPort: input.listenPort,
      targetHost, targetPort: input.targetPort, activeConnections: 0, totalConnections: 0,
    }
    const tunnels = new Set<Duplex>()
    const pendingOpens = new Set<AbortController>()
    const events = new EventEmitter()
    let forward: ActiveForward | undefined

    const server = net.createServer((socket) => {
      const fwd = forward
      if (!fwd || fwd.sessionRemoved) { socket.destroy(); return }
      socket.on('error', () => undefined)
      session.totalConnections += 1
      const controller = new AbortController()
      pendingOpens.add(controller)
      let socketGone = false
      const onGone = () => { socketGone = true; controller.abort() }
      socket.once('close', onGone)
      socket.once('error', onGone)
      void (async () => {
        let tunnel: Duplex
        try {
          tunnel = await this.#fabric.openTunnel(nodeId, { host: targetHost, port: input.targetPort }, controller.signal)
        } catch (error) {
          if (!socketGone) {
            const message = error instanceof Error ? error.message : String(error)
            session.lastError = message
            events.emit('event', { type: 'error', message } satisfies NodeForwardEvent)
          }
          socket.destroy()
          return
        } finally {
          pendingOpens.delete(controller)
          socket.removeListener('close', onGone)
          socket.removeListener('error', onGone)
        }
        if (socketGone || fwd.sessionRemoved) { tunnel.destroy(); socket.destroy(); return }
        tunnels.add(tunnel)
        session.activeConnections += 1
        events.emit('event', { type: 'connection', count: session.activeConnections } satisfies NodeForwardEvent)
        let cleaned = false
        const cleanup = () => {
          if (cleaned) return
          cleaned = true
          socket.removeListener('close', cleanup); socket.removeListener('error', cleanup)
          tunnel.removeListener('close', cleanup); tunnel.removeListener('error', cleanup)
          tunnels.delete(tunnel)
          session.activeConnections = Math.max(0, session.activeConnections - 1)
          socket.destroy()
          tunnel.destroy()
        }
        socket.once('close', cleanup); socket.once('error', cleanup)
        tunnel.once('close', cleanup); tunnel.once('error', cleanup)
        socket.pipe(tunnel)
        tunnel.pipe(socket)
      })()
    })

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(new HelmxError('node_forward_listen_failed', `failed to listen on ${input.listenHost}:${input.listenPort}: ${err.message}`, 409, { listenHost: input.listenHost, listenPort: input.listenPort }))
      server.once('error', onError)
      server.listen(input.listenPort, input.listenHost, () => {
        server.removeListener('error', onError)
        server.on('error', (err) => { session.lastError = err.message; events.emit('event', { type: 'error', message: err.message } satisfies NodeForwardEvent) })
        resolve()
      })
    })

    if (this.#closed) {
      await new Promise<void>((r) => server.close(() => r()))
      throw new HelmxError('node_offline', 'forwarding service is closed', 409)
    }

    const fwd: ActiveForward = {
      session, server, tunnels, events, stopWaiters: new Set(), holders: 0, leaseTimer: undefined, stopPromise: undefined, sessionRemoved: false,
      stopped: () => fwd.stopPromise !== undefined,
      stop: (_reason: string) => {
        if (fwd.stopPromise) return fwd.stopPromise
        fwd.sessionRemoved = true
        if (fwd.leaseTimer !== undefined) clearTimeout(fwd.leaseTimer)
        return (fwd.stopPromise = (async () => {
          fwd.events.emit('event', { type: 'stopped' } satisfies NodeForwardEvent)
          for (const w of [...fwd.stopWaiters]) w()
          fwd.stopWaiters.clear()
          for (const c of [...pendingOpens]) c.abort()
          pendingOpens.clear()
          for (const t of [...fwd.tunnels]) t.destroy()
          fwd.tunnels.clear()
          await new Promise<void>((r) => fwd.server.close(() => r()))
          this.#forwards.delete(forwardId)
          fwd.events.removeAllListeners()
        })())
      },
    }
    forward = fwd
    this.#forwards.set(forwardId, fwd)
    fwd.leaseTimer = setTimeout(() => { if (fwd.holders === 0 && !fwd.stopped()) void fwd.stop('lease_timeout').catch(() => undefined) }, this.leaseTimeoutMs)
    fwd.leaseTimer.unref?.()
    events.emit('event', { type: 'started', listenHost: session.listenHost, listenPort: session.listenPort } satisfies NodeForwardEvent)
    return { ...session }
  }

  #mustGet(forwardId: string): ActiveForward {
    const fwd = this.#forwards.get(forwardId)
    if (!fwd) throw new HelmxError('not_found', `forwarding session ${forwardId} not found`, 404, { forwardId })
    return fwd
  }

  onEvent(forwardId: string, listener: (event: NodeForwardEvent) => void): () => void {
    const fwd = this.#mustGet(forwardId)
    fwd.events.on('event', listener)
    return () => fwd.events.removeListener('event', listener)
  }

  acquireLease(forwardId: string): () => void {
    const fwd = this.#mustGet(forwardId)
    if (fwd.stopped()) return () => undefined
    if (fwd.leaseTimer !== undefined) { clearTimeout(fwd.leaseTimer); fwd.leaseTimer = undefined }
    fwd.holders += 1
    return () => {
      if (fwd.stopped()) return
      fwd.holders = Math.max(0, fwd.holders - 1)
      if (fwd.holders === 0) void fwd.stop('last_holder_released').catch(() => undefined)
    }
  }

  onStopped(forwardId: string, listener: () => void): () => void {
    const fwd = this.#forwards.get(forwardId)
    if (!fwd || fwd.stopped()) { queueMicrotask(listener); return () => undefined }
    fwd.stopWaiters.add(listener)
    return () => { fwd.stopWaiters.delete(listener) }
  }

  get(forwardId: string): NodeForwardSession | undefined {
    const fwd = this.#forwards.get(forwardId)
    return fwd ? { ...fwd.session } : undefined
  }

  list(): NodeForwardSession[] { return [...this.#forwards.values()].map((f) => ({ ...f.session })) }
  async stop(forwardId: string): Promise<void> { await this.#mustGet(forwardId).stop('explicit') }
  async close(): Promise<void> {
    this.#closed = true
    await Promise.allSettled([...this.#forwards.values()].map((f) => f.stop('service_closed')))
  }
}
