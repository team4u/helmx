/**
 * Hub-side TCP listener & EnvFabric tunnel forwarding manager for `builtin:port-forward`.
 * Guarantees: per-rule serial lock, post-listen race guard, throttled transient `runtime` doc,
 * and complete teardown inside `stop()`.
 */
import { createKeyedMutex } from '@helmx/env-io'
import net from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import type { Duplex } from 'node:stream'
import {
  HelmxError, type HelmxHostApi, type LocalizedText, type PluginDocHandle,
  type PluginInUseItem, type ScreenActivityItem,
} from '@helmx/protocol'
import { compactOneLine } from '../search-utils.js'
import { errorMessageOf } from '../shared-helpers.js'
import type {
  PortForwardActivityDoc, PortForwardListenerState, StoredRule,
  PortForwardRuntimeDoc, PortForwardRuntimeEntry,
} from './contracts.js'
import { assertListenHostAllowed, formatEndpoint, hubListenPort, normalizePort, sameForwardingEndpoints } from './validation.js'

const DEFAULT_RUNTIME_THROTTLE_MS = 1000
const ACTIVITY_SUBTITLE_MAX_CHARS = 160
const LISTEN_FAILED_LABEL: LocalizedText = { en: 'Listen failed', 'zh-CN': '监听失败' }
const SOCKET_EVENTS = ['close', 'error'] as const

interface ActiveRuleRuntime {
  ruleSnapshot: StoredRule
  server: net.Server
  openings: Map<AbortController, Promise<void>>
  liveTunnels: Map<Duplex, Promise<void>>
  activeSockets: Set<net.Socket>
  stopped: boolean
  stopPromise: Promise<void> | undefined
}

export interface PortForwardManagerOptions {
  host: HelmxHostApi
  runtimeDoc: PluginDocHandle<PortForwardRuntimeDoc>
  activityDoc: PluginDocHandle<PortForwardActivityDoc>
  getRules: () => ReadonlyArray<StoredRule>
  getAllowPublicBind: () => boolean
  assertManage: (rule: StoredRule) => void
  throttleMs?: number
}

const truncateSingleLine = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
const emptyActivityDoc = (): PortForwardActivityDoc => ({ errorCount: 0, tone: 'neutral', items: [] })
const emptyRuntimeEntry = (): PortForwardRuntimeEntry => ({ listenerState: 'stopped', activeConnections: 0, totalConnections: 0 })

const closeNetServer = (server: net.Server): Promise<void> =>
  new Promise((resolve) => { try { server.close(() => resolve()) } catch { resolve() } })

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
  readonly #ports: PortForwardManagerOptions
  readonly #ruleLocks = createKeyedMutex<string>()
  readonly #runtimes = new Map<string, ActiveRuleRuntime>()
  readonly #entries = new Map<string, PortForwardRuntimeEntry>()
  #disposed = false
  #paused = false
  #flushTimer: ReturnType<typeof setTimeout> | undefined
  #lastPublishedActivity: PortForwardActivityDoc | undefined

  constructor(options: PortForwardManagerOptions) {
    this.#ports = { ...options }
  }

  resetForStart(): void { this.#disposed = false; this.#paused = false; this.#lastPublishedActivity = undefined }

  getRuntimeEntry(ruleId: string): PortForwardRuntimeEntry {
    const entry = this.#entries.get(ruleId)
    return entry ? { ...entry } : emptyRuntimeEntry()
  }

  inUseItems(): PluginInUseItem[] {
    return [...this.#runtimes.values()].some(rt => !rt.stopped) ? [{ kind: 'port_forward', id: 'listeners', label: 'Active TCP listeners' }] : []
  }

  startRule(rule: StoredRule, opts: { suppressErrorThrow?: boolean } = {}): Promise<void> {
    return this.#ruleLocks.run(rule.id, () => this.#startRuleUnlocked(rule, opts))
  }
  stopRule(ruleId: string, opts: { removeEntry?: boolean } = {}): Promise<void> {
    return this.#ruleLocks.run(ruleId, () => this.#stopRuleUnlocked(ruleId, opts))
  }
  clearEntry(ruleId: string): void { if (!this.#disposed && this.#entries.delete(ruleId)) this.#publishRuntime(true) }
  syncActivity(): void { this.#publishActivity() }

  #authorized<T>(rule: StoredRule, run: (recheck: () => void) => T): T {
    const { host, assertManage } = this.#ports
    return host.withDelegation(rule.delegation, () => {
      if (rule.delegation.query) throw new HelmxError('action_not_read_only', 'A query cannot open a listener', 403)
      const id = rule.delegation.conversationId
      const checkCaller = id === undefined ? undefined : host.guardConversationAccess(id, 'run')
      const checkRule = () => {
        assertManage(rule)
        if (id !== undefined) host.getConversation(id)
        assertListenHostAllowed(rule.listenHost, this.#ports.getAllowPublicBind())
      }
      checkRule()
      return run(() => { checkCaller?.(); checkRule() })
    })
  }

  async reconcile(): Promise<void> {
    if (this.#disposed) return
    this.#paused = false
    for (const rule of this.#ports.getRules()) {
      if (this.#disposed) break
      if (rule.enabled) await this.startRule(rule, { suppressErrorThrow: true })
    }
  }

  async pauseAllRuntime(): Promise<{ stoppedListeners: number; closedConnections: number }> {
    this.#paused = true
    const active = [...this.#runtimes.values()].filter((rt) => !rt.stopped)
    const closedConnections = active.reduce((sum, rt) => sum + rt.liveTunnels.size, 0)
    await Promise.allSettled(
      active.map((rt) => this.stopRule(rt.ruleSnapshot.id)),
    )
    this.#publishRuntime(true)
    return { stoppedListeners: active.length, closedConnections }
  }

  async stop(): Promise<void> {
    this.#disposed = true
    if (this.#flushTimer !== undefined) { clearTimeout(this.#flushTimer); this.#flushTimer = undefined }
    await Promise.allSettled([...this.#runtimes.values()].map((rt) => this.#closeActiveRuntime(rt)))
    this.#runtimes.clear()
    this.#entries.clear()
    await this.#ruleLocks.drain()
    this.#ports.runtimeDoc.set({ byId: {} })
    const cleared = emptyActivityDoc()
    this.#lastPublishedActivity = cleared
    this.#ports.activityDoc.set(cleared)
  }

  #handleSocket(rule: StoredRule, rt: ActiveRuleRuntime, socket: net.Socket): void {
    socket.on('error', () => undefined)
    this.#ensureEntry(rule.id).totalConnections += 1
    const controller = new AbortController()
    const onSocketGone = () => controller.abort()
    for (const ev of SOCKET_EVENTS) socket.once(ev, onSocketGone)

    const openTask = (async () => {
      let tunnel: Duplex
      try {
        tunnel = await this.#authorized(rule, async recheck => {
          const opened = await this.#ports.host.openTunnel(
            rule.nodeId, { host: rule.targetHost, port: rule.targetPort }, controller.signal,
          )
          try { recheck(); return opened }
          catch (error) { opened.destroy(); throw error }
        })
      } catch (err) {
        if (!controller.signal.aborted && !rt.stopped && !this.#disposed) {
          const cur = this.#ensureEntry(rule.id)
          const msg = this.#redactError(err)
          if (cur.lastError !== msg) { cur.lastError = msg; this.#publishRuntime(true) }
        }
        socket.destroy()
        return
      } finally {
        for (const ev of SOCKET_EVENTS) socket.removeListener(ev, onSocketGone)
      }

      const tunnelClosed = trackTunnelClose(tunnel).finally(() => rt.liveTunnels.delete(tunnel))
      rt.liveTunnels.set(tunnel, tunnelClosed)
      if (controller.signal.aborted || rt.stopped || this.#disposed) {
        tunnel.destroy(); socket.destroy(); await tunnelClosed; return
      }

      rt.activeSockets.add(socket)
      const activeEntry = this.#ensureEntry(rule.id)
      const hadError = activeEntry.lastError !== undefined
      activeEntry.activeConnections = rt.activeSockets.size
      delete activeEntry.lastError
      this.#publishRuntime(rt.activeSockets.size === 1 || hadError)

      const cleanup = (): void => {
        if (!rt.activeSockets.delete(socket)) return
        for (const ev of SOCKET_EVENTS) { socket.removeListener(ev, cleanup); tunnel.removeListener(ev, cleanup) }
        socket.destroy()
        tunnel.destroy()
        if (!rt.stopped && !this.#disposed) {
          const cur = this.#entries.get(rule.id)
          if (cur) {
            cur.activeConnections = rt.activeSockets.size
            this.#publishRuntime(rt.activeSockets.size === 0)
          }
        }
      }
      for (const ev of SOCKET_EVENTS) { socket.once(ev, cleanup); tunnel.once(ev, cleanup) }
      socket.pipe(tunnel)
      tunnel.pipe(socket)
    })()
    rt.openings.set(controller, openTask)
    void openTask.finally(() => rt.openings.delete(controller))
  }

  async #startRuleUnlocked(rule: StoredRule, opts: { suppressErrorThrow?: boolean }): Promise<void> {
    if (this.#disposed) return
    this.#paused = false
    const existing = this.#runtimes.get(rule.id)
    if (existing && !existing.stopped) {
      if (sameForwardingEndpoints(existing.ruleSnapshot, rule) && isDeepStrictEqual(existing.ruleSnapshot.delegation, rule.delegation)) {
        this.#authorized(rule, () => { existing.ruleSnapshot = { ...rule } })
        return
      }
      await this.#closeActiveRuntime(existing)
      this.#runtimes.delete(rule.id)
    }

    let runtimeRef: ActiveRuleRuntime | undefined
    const server = net.createServer((socket) => {
      if (!runtimeRef || runtimeRef.stopped || this.#disposed) { socket.destroy(); return }
      this.#handleSocket(runtimeRef.ruleSnapshot, runtimeRef, socket)
    })

    try {
      // A restored rule may predate a change to this Hub's listener.
      normalizePort(rule.listenPort, 'listenPort', hubListenPort(this.#ports.host))
      await this.#authorized(rule, recheck => new Promise<void>((resolve, reject) => {
        const onListenError = (err: NodeJS.ErrnoException): void => reject(
          new HelmxError('port_forward_listen_failed', `Failed to listen on ${rule.listenHost}:${rule.listenPort}: ${err.message}`, 409, {
            ruleId: rule.id, listenHost: rule.listenHost, listenPort: rule.listenPort,
            ...(err.code !== undefined ? { code: err.code } : {}),
          }),
        )
        server.once('error', onListenError)
        server.listen({ host: rule.listenHost, port: rule.listenPort, ...(rule.listenHost === '::' ? { ipv6Only: true } : {}) }, () => {
          server.removeListener('error', onListenError)
          server.on('error', (err) => {
            if (this.#disposed || runtimeRef?.stopped) return
            this.#ensureEntry(rule.id).lastError = this.#redactError(err)
            this.#publishRuntime(true)
          })
          resolve()
        })
      }).then(() => { if (!this.#disposed) recheck() }))
    } catch (err) {
      await closeNetServer(server)
      if (!this.#disposed) { this.#setStateEntry(rule.id, 'error', { lastError: this.#redactError(err) }); this.#publishRuntime(true) }
      if (opts.suppressErrorThrow) return
      throw err
    }

    if (this.#disposed || this.#paused) { await closeNetServer(server); return }

    const rt: ActiveRuleRuntime = {
      ruleSnapshot: { ...rule }, server,
      openings: new Map(), liveTunnels: new Map(), activeSockets: new Set(),
      stopped: false, stopPromise: undefined,
    }
    runtimeRef = rt
    this.#runtimes.set(rule.id, rt)
    this.#setStateEntry(rule.id, 'listening', { startedAt: Date.now() })
    this.#publishRuntime(true)
  }

  async #stopRuleUnlocked(ruleId: string, opts: { removeEntry?: boolean }): Promise<void> {
    const rt = this.#runtimes.get(ruleId)
    if (rt) {
      await this.#closeActiveRuntime(rt)
      if (this.#runtimes.get(ruleId) === rt) this.#runtimes.delete(ruleId)
    }
    if (this.#disposed) return
    if (opts.removeEntry) this.#entries.delete(ruleId)
    else this.#setStateEntry(ruleId, 'stopped')
    this.#publishRuntime(true)
  }

  #closeActiveRuntime(rt: ActiveRuleRuntime): Promise<void> {
    if (rt.stopPromise) return rt.stopPromise
    rt.stopped = true
    rt.stopPromise = (async () => {
      for (const controller of rt.openings.keys()) controller.abort()
      for (const tunnel of rt.liveTunnels.keys()) tunnel.destroy()
      for (const socket of rt.activeSockets) socket.destroy()
      await Promise.allSettled([...rt.liveTunnels.values(), ...rt.openings.values(), closeNetServer(rt.server)])
    })()
    return rt.stopPromise
  }

  #ensureEntry(ruleId: string): PortForwardRuntimeEntry {
    let entry = this.#entries.get(ruleId)
    if (!entry) { entry = emptyRuntimeEntry(); this.#entries.set(ruleId, entry) }
    return entry
  }

  #setStateEntry(ruleId: string, listenerState: PortForwardListenerState, extra?: Partial<Pick<PortForwardRuntimeEntry, 'lastError' | 'startedAt'>>): void {
    this.#entries.set(ruleId, { listenerState, activeConnections: 0, totalConnections: this.#entries.get(ruleId)?.totalConnections ?? 0, ...extra })
  }

  #redactError = (err: unknown): string => this.#ports.host.redact(errorMessageOf(err))

  #buildActivitySnapshot(): PortForwardActivityDoc {
    if (![...this.#entries.values()].some((entry) => entry.listenerState === 'error')) return emptyActivityDoc()
    const items: ScreenActivityItem[] = []
    for (const rule of this.#ports.getRules()) {
      const entry = this.#entries.get(rule.id)
      if (entry?.listenerState !== 'error') continue
      const listenEndpoint = formatEndpoint(rule.listenHost, rule.listenPort)
      const targetEndpoint = formatEndpoint(rule.targetHost, rule.targetPort)
      const redactedError = compactOneLine(entry.lastError !== undefined ? this.#ports.host.redact(entry.lastError) : undefined)
      const rawSubtitle = redactedError !== undefined
        ? `${listenEndpoint} · ${redactedError}`
        : this.#ports.host.redact(`${listenEndpoint} -> ${rule.nodeId} (${targetEndpoint})`)
      items.push({
        id: rule.id, title: compactOneLine(this.#ports.host.redact(rule.name)) ?? listenEndpoint,
        subtitle: truncateSingleLine(rawSubtitle, ACTIVITY_SUBTITLE_MAX_CHARS),
        statusTone: 'failed', statusLabel: LISTEN_FAILED_LABEL,
      })
    }
    return { errorCount: items.length, tone: items.length > 0 ? 'error' : 'neutral', items }
  }

  #publishActivity(): void {
    if (this.#disposed) return
    const next = this.#buildActivitySnapshot()
    if (isDeepStrictEqual(this.#lastPublishedActivity, next)) return
    this.#lastPublishedActivity = next
    this.#ports.activityDoc.set(next)
  }

  #publishRuntime(immediate: boolean): void {
    if (this.#disposed) return
    this.#publishActivity()
    const flush = () => {
      this.#flushTimer = undefined
      if (this.#disposed) return
      const byId: PortForwardRuntimeDoc['byId'] = {}
      for (const [id, entry] of this.#entries) byId[id] = { ...entry }
      this.#ports.runtimeDoc.set({ byId })
    }
    if (immediate) {
      clearTimeout(this.#flushTimer)
      return flush()
    }
    if (this.#flushTimer !== undefined) return
    this.#flushTimer = setTimeout(flush, this.#ports.throttleMs ?? DEFAULT_RUNTIME_THROTTLE_MS)
    this.#flushTimer.unref?.()
  }
}
