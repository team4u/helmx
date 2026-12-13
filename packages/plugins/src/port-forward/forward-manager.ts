/**
 * Hub-side TCP listener & EnvFabric tunnel forwarding manager for `builtin:port-forward`.
 *
 * Guarantees: per-rule serial lock (`createKeyedQueue`), post-listen race guard, throttled
 * transient `runtime` doc (`durable: false`), and complete teardown inside `stop()`.
 */
import net from 'node:net'
import type { Duplex } from 'node:stream'
import {
  HelmxError,
  type HelmxHostApi,
  type LocalizedText,
  type PluginDocHandle,
  type PluginInUseItem,
  type ScreenActivityItem,
} from '@helmx/protocol'
import { compactOneLine } from '../search-utils.js'
import { createKeyedQueue, errorMessageOf } from '../shared-helpers.js'
import type {
  PortForwardActivityDoc,
  PortForwardRule,
  PortForwardRuntimeDoc,
  PortForwardRuntimeEntry,
} from './contracts.js'
import { assertListenHostAllowed } from './validation.js'

const DEFAULT_RUNTIME_THROTTLE_MS = 1000
const ACTIVITY_SUBTITLE_MAX_CHARS = 160
const LISTEN_FAILED_LABEL: LocalizedText = { en: 'Listen failed', 'zh-CN': '监听失败' }

interface ActiveRuleRuntime {
  ruleId: string
  specKey: string
  ruleSnapshot: PortForwardRule
  server: net.Server
  pendingOpens: Set<AbortController>
  inFlightOpens: Set<Promise<void>>
  liveTunnels: Map<Duplex, Promise<void>>
  activeSockets: Set<net.Socket>
  stopped: boolean
  stopPromise: Promise<void> | undefined
}

export interface PortForwardManagerOptions {
  host: HelmxHostApi
  runtimeDoc: PluginDocHandle<PortForwardRuntimeDoc>
  activityDoc: PluginDocHandle<PortForwardActivityDoc>
  getRules: () => ReadonlyArray<PortForwardRule>
  getAllowPublicBind: () => boolean
  throttleMs?: number
}

const formatEndpoint = (host: string, port: number): string =>
  host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`

function truncateSingleLine(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
}

function emptyActivityDoc(): PortForwardActivityDoc {
  return { errorCount: 0, tone: 'neutral', items: [] }
}

export function arePortForwardActivitiesEqual(a: PortForwardActivityDoc, b: PortForwardActivityDoc): boolean {
  if (a.errorCount !== b.errorCount || a.tone !== b.tone || a.items.length !== b.items.length) return false
  return a.items.every((x, i) => {
    const y = b.items[i]!
    return (
      x.id === y.id &&
      x.title === y.title &&
      x.subtitle === y.subtitle &&
      x.statusTone === y.statusTone
    )
  })
}

const specKeyOf = (r: PortForwardRule): string =>
  `${r.nodeId}\0${r.listenHost}\0${r.listenPort}\0${r.targetHost}\0${r.targetPort}`
const emptyRuntimeEntry = (): PortForwardRuntimeEntry => ({
  listenerState: 'stopped',
  activeConnections: 0,
  totalConnections: 0,
})

function closeNetServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve())
    } catch {
      resolve()
    }
  })
}

function trackTunnelClose(tunnel: Duplex): Promise<void> {
  if (tunnel.destroyed && tunnel.closed) return new Promise((resolve) => setImmediate(resolve))
  return new Promise((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      tunnel.removeListener('close', done)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, 1_000)
    timer.unref?.()
    tunnel.once('close', done)
  })
}

export class PortForwardManager {
  readonly #host: HelmxHostApi
  readonly #runtimeDoc: PluginDocHandle<PortForwardRuntimeDoc>
  readonly #activityDoc: PluginDocHandle<PortForwardActivityDoc>
  readonly #getRules: () => ReadonlyArray<PortForwardRule>
  readonly #getAllowPublicBind: () => boolean
  readonly #throttleMs: number
  readonly #ruleLocks = createKeyedQueue<string>()
  readonly #runtimes = new Map<string, ActiveRuleRuntime>()
  readonly #entries = new Map<string, PortForwardRuntimeEntry>()

  #disposed = false
  #paused = false
  #flushTimer: ReturnType<typeof setTimeout> | undefined
  #lastPublishedActivity: PortForwardActivityDoc | undefined

  constructor(options: PortForwardManagerOptions) {
    this.#host = options.host
    this.#runtimeDoc = options.runtimeDoc
    this.#activityDoc = options.activityDoc
    this.#getRules = options.getRules
    this.#getAllowPublicBind = options.getAllowPublicBind
    this.#throttleMs = options.throttleMs ?? DEFAULT_RUNTIME_THROTTLE_MS
  }

  resetForStart(): void {
    this.#disposed = false
    this.#paused = false
    this.#lastPublishedActivity = undefined
  }

  getRuntimeEntry(ruleId: string): PortForwardRuntimeEntry {
    const entry = this.#entries.get(ruleId)
    return entry ? { ...entry } : emptyRuntimeEntry()
  }

  inUseItems(): PluginInUseItem[] {
    const out: PluginInUseItem[] = []
    for (const rt of this.#runtimes.values()) {
      if (rt.stopped) continue
      const r = rt.ruleSnapshot
      out.push({
        kind: 'port_forward',
        id: r.id,
        label: `${r.name} (${r.listenHost}:${r.listenPort} -> ${r.nodeId}:${r.targetHost}:${r.targetPort})`,
      })
    }
    return out
  }

  runRuleLocked<T>(ruleId: string, fn: () => Promise<T>): Promise<T> {
    return this.#ruleLocks.enqueue(ruleId, fn)
  }

  startRule(rule: PortForwardRule, opts: { suppressErrorThrow?: boolean } = {}): Promise<void> {
    return this.#ruleLocks.enqueue(rule.id, () => this.#startRuleUnlocked(rule, opts))
  }

  stopRule(ruleId: string, opts: { removeEntry?: boolean } = {}): Promise<void> {
    return this.#ruleLocks.enqueue(ruleId, () => this.#stopRuleUnlocked(ruleId, opts))
  }

  clearEntry(ruleId: string): void {
    if (!this.#disposed && this.#entries.delete(ruleId)) this.#publishRuntime(true)
  }

  syncActivity(): void {
    this.#publishActivity()
  }

  async reconcile(): Promise<void> {
    if (this.#disposed) return
    this.#paused = false
    for (const rule of this.#getRules()) {
      if (this.#disposed) break
      if (rule.enabled) await this.#ruleLocks.enqueue(rule.id, () => this.#startRuleUnlocked(rule, { suppressErrorThrow: true }))
    }
  }

  async pauseAllRuntime(): Promise<{ stoppedListeners: number; closedConnections: number }> {
    this.#paused = true
    const active = [...this.#runtimes.values()].filter((rt) => !rt.stopped)
    const closedConnections = active.reduce((sum, rt) => sum + rt.liveTunnels.size, 0)
    await Promise.allSettled(
      active.map((rt) => this.#ruleLocks.enqueue(rt.ruleId, () => this.#stopRuleUnlocked(rt.ruleId, { removeEntry: false }))),
    )
    this.#publishRuntime(true)
    return { stoppedListeners: active.length, closedConnections }
  }

  async stop(): Promise<void> {
    this.#disposed = true
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer)
      this.#flushTimer = undefined
    }
    await Promise.allSettled([...this.#runtimes.values()].map((rt) => this.#closeActiveRuntime(rt)))
    this.#runtimes.clear()
    this.#entries.clear()
    await this.#ruleLocks.drain()
    this.#runtimeDoc.set({ byId: {} })
    const cleared = emptyActivityDoc()
    this.#lastPublishedActivity = cleared
    this.#activityDoc.set(cleared)
  }

  async #startRuleUnlocked(rule: PortForwardRule, opts: { suppressErrorThrow?: boolean }): Promise<void> {
    if (this.#disposed) return
    this.#paused = false
    const wantedKey = specKeyOf(rule)
    const existing = this.#runtimes.get(rule.id)
    if (existing && !existing.stopped) {
      if (existing.specKey === wantedKey) {
        existing.ruleSnapshot = { ...rule }
        return
      }
      await this.#closeActiveRuntime(existing)
      this.#runtimes.delete(rule.id)
    }

    try {
      assertListenHostAllowed(rule.listenHost, this.#getAllowPublicBind())
    } catch (err) {
      this.#setErrorEntry(rule.id, this.#redactError(err))
      this.#publishRuntime(true)
      if (opts.suppressErrorThrow) return
      throw err
    }

    const pendingOpens = new Set<AbortController>()
    const inFlightOpens = new Set<Promise<void>>()
    const liveTunnels = new Map<Duplex, Promise<void>>()
    const activeSockets = new Set<net.Socket>()
    let runtimeRef: ActiveRuleRuntime | undefined

    const server = net.createServer((socket) => {
      const rt = runtimeRef
      if (!rt || rt.stopped || this.#disposed) {
        socket.destroy()
        return
      }
      socket.on('error', () => undefined)
      this.#ensureEntry(rule.id).totalConnections += 1

      const controller = new AbortController()
      pendingOpens.add(controller)
      let socketGone = false
      const onSocketGone = (): void => {
        socketGone = true
        controller.abort()
      }
      socket.once('close', onSocketGone)
      socket.once('error', onSocketGone)

      const openTask = (async () => {
        let tunnel: Duplex
        try {
          tunnel = await this.#host.openTunnel(rule.nodeId, { host: rule.targetHost, port: rule.targetPort }, controller.signal)
        } catch (err) {
          if (!socketGone && !rt.stopped && !this.#disposed) {
            const cur = this.#ensureEntry(rule.id)
            const msg = this.#redactError(err)
            if (cur.lastError !== msg) {
              cur.lastError = msg
              this.#publishRuntime(true)
            }
          }
          socket.destroy()
          return
        } finally {
          pendingOpens.delete(controller)
          socket.removeListener('close', onSocketGone)
          socket.removeListener('error', onSocketGone)
        }

        const tunnelClosed = trackTunnelClose(tunnel).finally(() => liveTunnels.delete(tunnel))
        liveTunnels.set(tunnel, tunnelClosed)
        if (socketGone || rt.stopped || this.#disposed) {
          tunnel.destroy()
          socket.destroy()
          await tunnelClosed
          return
        }

        activeSockets.add(socket)
        const activeEntry = this.#ensureEntry(rule.id)
        const prevActive = activeEntry.activeConnections
        const hadError = activeEntry.lastError !== undefined
        activeEntry.activeConnections = prevActive + 1
        delete activeEntry.lastError
        this.#publishRuntime(prevActive === 0 || hadError)

        let cleaned = false
        const cleanup = (): void => {
          if (cleaned) return
          cleaned = true
          socket.removeListener('close', cleanup)
          socket.removeListener('error', cleanup)
          tunnel.removeListener('close', cleanup)
          tunnel.removeListener('error', cleanup)
          activeSockets.delete(socket)
          socket.destroy()
          tunnel.destroy()
          if (!rt.stopped && !this.#disposed) {
            const cur = this.#entries.get(rule.id)
            if (cur) {
              cur.activeConnections = Math.max(0, cur.activeConnections - 1)
              this.#publishRuntime(cur.activeConnections === 0)
            }
          }
        }
        socket.once('close', cleanup)
        socket.once('error', cleanup)
        tunnel.once('close', cleanup)
        tunnel.once('error', cleanup)
        socket.pipe(tunnel)
        tunnel.pipe(socket)
      })()
      inFlightOpens.add(openTask)
      void openTask.finally(() => inFlightOpens.delete(openTask))
    })

    try {
      await new Promise<void>((resolve, reject) => {
        const onListenError = (err: NodeJS.ErrnoException): void => {
          reject(
            new HelmxError('port_forward_listen_failed', `Failed to listen on ${rule.listenHost}:${rule.listenPort}: ${err.message}`, 409, {
              ruleId: rule.id,
              listenHost: rule.listenHost,
              listenPort: rule.listenPort,
              ...(err.code !== undefined ? { code: err.code } : {}),
            }),
          )
        }
        server.once('error', onListenError)
        server.listen(
          { host: rule.listenHost, port: rule.listenPort, ...(rule.listenHost === '::' ? { ipv6Only: true } : {}) },
          () => {
            server.removeListener('error', onListenError)
            server.on('error', (err) => {
              if (this.#disposed || runtimeRef?.stopped) return
              this.#ensureEntry(rule.id).lastError = this.#redactError(err)
              this.#publishRuntime(true)
            })
            resolve()
          },
        )
      })
    } catch (err) {
      await closeNetServer(server)
      if (!this.#disposed) {
        this.#setErrorEntry(rule.id, this.#redactError(err))
        this.#publishRuntime(true)
      }
      if (opts.suppressErrorThrow) return
      throw err
    }

    if (this.#disposed || this.#paused) {
      await closeNetServer(server)
      return
    }

    const rt: ActiveRuleRuntime = {
      ruleId: rule.id,
      specKey: wantedKey,
      ruleSnapshot: { ...rule },
      server,
      pendingOpens,
      inFlightOpens,
      liveTunnels,
      activeSockets,
      stopped: false,
      stopPromise: undefined,
    }
    runtimeRef = rt
    this.#runtimes.set(rule.id, rt)
    this.#entries.set(rule.id, {
      listenerState: 'listening',
      activeConnections: 0,
      totalConnections: this.#entries.get(rule.id)?.totalConnections ?? 0,
      startedAt: Date.now(),
    })
    this.#publishRuntime(true)
  }

  async #stopRuleUnlocked(ruleId: string, opts: { removeEntry?: boolean }): Promise<void> {
    const rt = this.#runtimes.get(ruleId)
    if (rt) {
      await this.#closeActiveRuntime(rt)
      if (this.#runtimes.get(ruleId) === rt) this.#runtimes.delete(ruleId)
    }
    if (this.#disposed) return
    if (opts.removeEntry) {
      this.#entries.delete(ruleId)
    } else {
      this.#entries.set(ruleId, {
        listenerState: 'stopped',
        activeConnections: 0,
        totalConnections: this.#entries.get(ruleId)?.totalConnections ?? 0,
      })
    }
    this.#publishRuntime(true)
  }

  #closeActiveRuntime(rt: ActiveRuleRuntime): Promise<void> {
    if (rt.stopPromise) return rt.stopPromise
    rt.stopped = true
    rt.stopPromise = (async () => {
      for (const controller of [...rt.pendingOpens]) controller.abort()
      rt.pendingOpens.clear()
      const tunnelCloses: Array<Promise<void>> = []
      for (const [tunnel, closedPromise] of rt.liveTunnels) {
        tunnelCloses.push(closedPromise)
        tunnel.destroy()
      }
      for (const socket of [...rt.activeSockets]) socket.destroy()
      rt.activeSockets.clear()
      await Promise.allSettled([...tunnelCloses, ...rt.inFlightOpens, closeNetServer(rt.server)])
    })()
    return rt.stopPromise
  }

  #ensureEntry(ruleId: string): PortForwardRuntimeEntry {
    let entry = this.#entries.get(ruleId)
    if (!entry) {
      entry = emptyRuntimeEntry()
      this.#entries.set(ruleId, entry)
    }
    return entry
  }

  #setErrorEntry(ruleId: string, lastError: string): void {
    this.#entries.set(ruleId, {
      listenerState: 'error',
      activeConnections: 0,
      totalConnections: this.#entries.get(ruleId)?.totalConnections ?? 0,
      lastError,
    })
  }

  #redactError = (err: unknown): string => this.#host.redact(errorMessageOf(err))

  #buildSnapshot(): PortForwardRuntimeDoc {
    const byId: Record<string, PortForwardRuntimeEntry> = {}
    for (const [id, entry] of this.#entries) byId[id] = { ...entry }
    return { byId }
  }

  #buildActivitySnapshot(): PortForwardActivityDoc {
    const items: ScreenActivityItem[] = []
    for (const rule of this.#getRules()) {
      const entry = this.#entries.get(rule.id)
      if (entry?.listenerState !== 'error') continue
      const listenEndpoint = formatEndpoint(rule.listenHost, rule.listenPort)
      const targetEndpoint = formatEndpoint(rule.targetHost, rule.targetPort)
      const title = compactOneLine(this.#host.redact(rule.name)) ?? listenEndpoint
      const redactedError = compactOneLine(
        entry.lastError !== undefined ? this.#host.redact(entry.lastError) : undefined,
      )
      const rawSubtitle =
        redactedError !== undefined
          ? `${listenEndpoint} · ${redactedError}`
          : this.#host.redact(`${listenEndpoint} -> ${rule.nodeId} (${targetEndpoint})`)
      items.push({
        id: rule.id,
        title,
        subtitle: truncateSingleLine(rawSubtitle, ACTIVITY_SUBTITLE_MAX_CHARS),
        statusTone: 'failed',
        statusLabel: LISTEN_FAILED_LABEL,
      })
    }
    return {
      errorCount: items.length,
      tone: items.length > 0 ? 'error' : 'neutral',
      items,
    }
  }

  #publishActivity(force = false): void {
    if (this.#disposed) return
    const next = this.#buildActivitySnapshot()
    if (!force && this.#lastPublishedActivity !== undefined && arePortForwardActivitiesEqual(this.#lastPublishedActivity, next)) {
      return
    }
    this.#lastPublishedActivity = next
    this.#activityDoc.set(next)
  }

  #publishRuntime(immediate: boolean): void {
    if (this.#disposed) return
    this.#publishActivity()
    if (immediate) {
      if (this.#flushTimer !== undefined) {
        clearTimeout(this.#flushTimer)
        this.#flushTimer = undefined
      }
      this.#runtimeDoc.set(this.#buildSnapshot())
      return
    }
    if (this.#flushTimer !== undefined) return
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined
      if (!this.#disposed) this.#runtimeDoc.set(this.#buildSnapshot())
    }, this.#throttleMs)
    this.#flushTimer.unref?.()
  }
}
