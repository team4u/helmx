/**
 * WebSocket attachment client for `builtin:terminal`:
 * Bearer ticket request -> WS auth -> reset/binary/status/runtime frames,
 * sequence-gap resync, foreground wake probes, and exponential reconnect backoff.
 */
import type { PluginClientContext } from '@helmx/protocol/browser'
import {
  TERMINAL_CHANNEL_ID, TERMINAL_PLUGIN_ID, parseTerminalRuntimeDetail,
  type TerminalClientControlFrame, type TerminalConnectionPhase, type TerminalResetFrame,
  type TerminalRuntimeDetail, type TerminalServerControlFrame, type TerminalStatusFrame,
} from './types.ts'

export const TERMINAL_TICKET_ENDPOINT = `/api/plugins/${encodeURIComponent(TERMINAL_PLUGIN_ID)}/channels/${encodeURIComponent(TERMINAL_CHANNEL_ID)}/ticket`
export const TERMINAL_WS_PATH = `/ws/plugins/${encodeURIComponent(TERMINAL_PLUGIN_ID)}/${encodeURIComponent(TERMINAL_CHANNEL_ID)}`
export const DEFAULT_RECONNECT_DELAYS_MS: readonly number[] = [1000, 2000, 5000, 15000]
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000
export const DEFAULT_WAKE_HEARTBEAT_TIMEOUT_MS = 2_500
export const DEFAULT_VISIBILITY_PROBE_IDLE_MS = 10_000
export const DEFAULT_STALE_CONNECT_WAKE_MS = 8_000

const NON_RETRYABLE_CLOSE_CODES = new Set([4003, 4004, 4009, 4401, 4403, 4404])
const NON_RETRYABLE_HTTP_STATUS = new Set([401, 403, 404, 409])
const HEARTBEAT_TIMEOUT_CLOSE_CODE = 4000
const RESYNC_DEBOUNCE_MS = 250

type Size = { cols: number; rows: number }
type TimerKey = 'reconnect' | 'wake' | 'resync' | 'hbTimeout'

export interface ChannelTicketCapableContext {
  requestChannelTicket?: (channelId: string, scope?: Record<string, unknown>) => Promise<{ ticket: string; expiresAt?: number } | string>
  getAuthHeader?: () => string | null | undefined
}

export interface WebSocketLike {
  binaryType: string
  readonly readyState: number
  readonly bufferedAmount?: number
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: { code?: number; reason?: string }) => void) | null
  onerror: ((event: unknown) => void) | null
  send(data: string | ArrayBuffer | Uint8Array): void
  close(code?: number, reason?: string): void
}

export interface TerminalWsClientOptions {
  terminalId: string
  ctx?: PluginClientContext & ChannelTicketCapableContext
  requestTicket?: (terminalId: string, initialSize?: Size) => Promise<string>
  getInitialSize?: () => Size | null
  canControl?: () => boolean
  getAuthHeader?: () => string | null | undefined
  fetchImpl?: typeof fetch
  webSocketFactory?: (url: string) => WebSocketLike
  origin?: string
  reconnectDelaysMs?: readonly number[]
  resyncDebounceMs?: number
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  wakeHeartbeatTimeoutMs?: number
  visibilityProbeIdleMs?: number
  staleConnectWakeMs?: number
  isActive?: () => boolean
  backgroundWakeDelayMs?: number | (() => number)
  onPhaseChange?: (phase: TerminalConnectionPhase, reason?: string) => void
  onReconnectAttempt?: (attempt: number) => void
  onReset?: (frame: TerminalResetFrame) => void
  onBinaryData?: (bytes: Uint8Array) => void
  onStatus?: (frame: TerminalStatusFrame) => void
  onRuntime?: (detail: TerminalRuntimeDetail) => void
  onError?: (code: string, message: string) => void
  onResyncRequested?: (expectedSeq: number, receivedSeq: number) => void
}

const normalizeSize = (raw?: Size | null): Size | null =>
  raw && Number.isFinite(raw.cols) && Number.isFinite(raw.rows) && raw.cols > 0 && raw.rows > 0
    ? { cols: Math.floor(raw.cols), rows: Math.floor(raw.rows) }
    : null

function resolveWsUrl(originOverride?: string): string {
  if (originOverride) return `${originOverride.replace(/^http/i, 'ws').replace(/\/+$/, '')}${TERMINAL_WS_PATH}`
  if (typeof window !== 'undefined' && window.location) {
    return `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}${TERMINAL_WS_PATH}`
  }
  return `ws://localhost${TERMINAL_WS_PATH}`
}

async function defaultRequestTicket(options: TerminalWsClientOptions, initialSize?: Size | null): Promise<string> {
  const sizePayload = normalizeSize(initialSize) ?? undefined
  if (options.requestTicket !== undefined) return options.requestTicket(options.terminalId, sizePayload)
  const scope: Record<string, unknown> = { terminalId: options.terminalId, ...(sizePayload ?? {}) }
  if (typeof options.ctx?.requestChannelTicket === 'function') {
    const res = await options.ctx.requestChannelTicket(TERMINAL_CHANNEL_ID, scope)
    const ticket = typeof res === 'string' ? res : res?.ticket
    if (typeof ticket === 'string' && ticket.trim()) return ticket
    throw new Error('Channel ticket response missing ticket')
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') throw new Error('fetch is unavailable in this environment')
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const globalToken = (globalThis as Record<string, unknown>).__helmx_auth_token
  const auth = options.getAuthHeader?.() ?? options.ctx?.getAuthHeader?.() ?? (typeof globalToken === 'string' ? `Bearer ${globalToken}` : undefined)
  if (auth) headers['Authorization'] = auth.startsWith('Bearer ') ? auth : `Bearer ${auth}`
  const endpoint = options.origin ? `${options.origin.replace(/\/+$/, '')}${TERMINAL_TICKET_ENDPOINT}` : TERMINAL_TICKET_ENDPOINT
  const res = await fetchFn(endpoint, { method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify(scope) })
  if (!res.ok) {
    let msg = `Ticket request failed (HTTP ${res.status})`
    try { const body = (await res.json()) as { error?: { message?: string } }; if (body?.error?.message) msg = body.error.message } catch { /* ignore */ }
    const err = new Error(msg) as Error & { status?: number }
    err.status = res.status
    throw err
  }
  const payload = (await res.json()) as { ticket?: unknown; data?: { ticket?: unknown } }
  const ticket = typeof payload?.ticket === 'string' ? payload.ticket : typeof payload?.data?.ticket === 'string' ? payload.data.ticket : ''
  if (!ticket.trim()) throw new Error('Server returned an empty channel ticket')
  return ticket
}

export class TerminalWsClient {
  private readonly options: TerminalWsClientOptions
  private ws: WebSocketLike | null = null
  private phase: TerminalConnectionPhase = 'idle'
  private statusPhase: 'ready' | 'reconnecting' | 'hydrating' | 'error' = 'ready'
  private statusReason: string | undefined
  private authenticated = false
  private managedSizeSent: Size | null = null
  private disposed = false
  private connectGen = 0
  private connectStartedAt = 0
  private reconnectAttempt = 0
  private lastActivityAt = 0
  private lastSeq: number | null = null
  private pendingResize: Size | null = null
  private ticketSentSize: Size | null = null
  private pendingFocus: boolean | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private lifecycleCleanup: (() => void) | null = null
  private readonly timers: Partial<Record<TimerKey, ReturnType<typeof setTimeout>>> = {}

  constructor(options: TerminalWsClientOptions) { this.options = options }

  get currentPhase(): TerminalConnectionPhase { return this.phase }
  get lastSequence(): number | null { return this.lastSeq }
  get reconnectFailures(): number { return this.reconnectAttempt }
  get isInputLocked(): boolean {
    return this.options.canControl?.() === false || !this.authenticated || this.phase !== 'connected' || this.statusPhase === 'reconnecting' || this.statusPhase === 'hydrating'
  }

  private isOpenAuthed(): boolean { return this.authenticated && this.ws !== null && this.ws.readyState === 1 }
  private isForegroundActive(): boolean {
    return (typeof document === 'undefined' || document.visibilityState !== 'hidden') && (this.options.isActive ? this.options.isActive() : true)
  }

  private clearTimer(key: TimerKey): void {
    const h = this.timers[key]
    if (h !== undefined) { clearTimeout(h); delete this.timers[key] }
  }

  connect(): void {
    if (this.disposed) return
    this.ensureLifecycleListeners()
    this.startAttempt()
  }

  private startAttempt(preservePhase = false): void {
    this.clearTimer('reconnect')
    this.clearTimer('wake')
    this.releaseSocket()
    const generation = ++this.connectGen
    this.connectStartedAt = Date.now()
    if (!preservePhase) this.setPhase('connecting')
    void this.openWithTicket(generation)
  }

  reconnectNow(): void {
    if (this.disposed) return
    this.clearTimer('wake')
    if (this.isOpenAuthed() && this.statusPhase === 'reconnecting') {
      this.sendControl({ type: 'reconnect' })
      this.sendHeartbeatPing(this.resolveWakeProbeTimeoutMs(), true)
      return
    }
    this.setReconnectAttempt(0)
    this.connect()
  }

  notifyActive(): void {
    if (this.disposed || this.connectGen === 0 || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return
    if (this.timers.wake !== undefined) { this.clearTimer('wake'); this.connect(); return }
    if (this.timers.reconnect !== undefined) { this.setReconnectAttempt(0); this.connect(); return }
    if (this.isOpenAuthed() && this.statusPhase === 'reconnecting') this.sendControl({ type: 'reconnect' })
  }

  sendData(data: string): boolean { return !this.disposed && !this.isInputLocked && data.length > 0 && this.sendControl({ type: 'data', data }) }
  sendResize(cols: number, rows: number): boolean {
    const n = normalizeSize({ cols, rows })
    if (!n) return false
    this.pendingResize = n
    if (!this.authenticated || this.options.canControl?.() === false) return false
    if (this.options.canControl && this.managedSizeSent?.cols === n.cols && this.managedSizeSent.rows === n.rows) return false
    const sent = this.sendControl({ type: 'resize', ...n })
    if (sent && this.options.canControl) this.managedSizeSent = n
    return sent
  }
  sendFocus(focused: boolean): boolean {
    if (focused && this.options.canControl?.() === false) return false
    this.pendingFocus = focused
    return this.authenticated && this.sendControl({ type: 'focus', focused })
  }
  sendRedraw(): boolean { return this.options.canControl?.() !== false && this.authenticated && this.sendControl({ type: 'redraw' }) }
  requestResync(): boolean { return this.authenticated && this.sendControl({ type: 'resync' }) }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.connectGen += 1
    this.clearTimer('reconnect')
    this.clearTimer('wake')
    this.lifecycleCleanup?.(); this.lifecycleCleanup = null
    this.releaseSocket({ code: 1000, reason: 'client_disposed' })
    this.setPhase('closed')
  }

  private async openWithTicket(gen: number): Promise<void> {
    // A managed viewport can lose the pane during ticket issuance. Publish size after auth.
    const initialSize = this.options.canControl ? null : normalizeSize(this.pendingResize ?? this.options.getInitialSize?.() ?? null)
    let ticket: string
    try {
      ticket = await defaultRequestTicket(this.options, initialSize)
    } catch (err) {
      if (this.disposed || gen !== this.connectGen) return
      const status = (err as { status?: number })?.status
      const message = err instanceof Error ? err.message : String(err)
      this.options.onError?.('ticket_error', message)
      if (status !== undefined && NON_RETRYABLE_HTTP_STATUS.has(status)) this.setPhase('error', message)
      else this.scheduleReconnect(message)
      return
    }
    if (this.disposed || gen !== this.connectGen) return
    this.ticketSentSize = this.options.requestTicket === undefined ? initialSize : null

    const url = resolveWsUrl(this.options.origin)
    let ws: WebSocketLike
    try {
      ws = this.options.webSocketFactory ? this.options.webSocketFactory(url) : (new WebSocket(url) as unknown as WebSocketLike)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.options.onError?.('ws_init_error', msg)
      this.scheduleReconnect(msg)
      return
    }

    this.ws = ws
    ws.binaryType = 'arraybuffer'
    const isCurrent = (): boolean => !this.disposed && gen === this.connectGen && this.ws === ws
    ws.onopen = () => { if (isCurrent()) { this.setPhase('authenticating'); this.sendRawJson(ws, { type: 'auth', ticket }) } }
    ws.onmessage = (e) => { if (isCurrent()) this.handleMessage(e.data, isCurrent) }
    ws.onerror = () => { if (isCurrent()) this.options.onError?.('ws_error', 'WebSocket transport error') }
    ws.onclose = (e) => {
      if (!isCurrent()) return
      this.releaseSocket(null)
      const code = e?.code ?? 1006, reason = e?.reason || undefined
      if (NON_RETRYABLE_CLOSE_CODES.has(code)) this.setPhase('closed', reason ?? `closed_${code}`)
      else this.scheduleReconnect(reason)
    }
  }

  private handleMessage(data: unknown, isCurrent: () => boolean): void {
    this.lastActivityAt = Date.now()
    this.clearTimer('hbTimeout')
    if (data instanceof Uint8Array) { this.options.onBinaryData?.(data); return }
    if (data instanceof ArrayBuffer) { this.options.onBinaryData?.(new Uint8Array(data)); return }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      void data.arrayBuffer().then(
        (buf) => { if (isCurrent()) this.options.onBinaryData?.(new Uint8Array(buf)) },
        () => { if (isCurrent()) this.options.onError?.('ws_error', 'WebSocket binary frame could not be read') },
      )
      return
    }
    if (typeof data !== 'string') return
    let frame: TerminalServerControlFrame
    try { frame = JSON.parse(data) as TerminalServerControlFrame } catch { return }
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') return

    switch (frame.type) {
      case 'ok':
        this.authenticated = true
        this.setReconnectAttempt(0)
        this.statusPhase = 'ready'; this.statusReason = undefined
        this.lastActivityAt = Date.now(); this.clearTimer('hbTimeout')
        this.startHeartbeat()
        this.setPhase('connected')
        if (this.options.canControl?.() !== false && this.pendingResize && (this.ticketSentSize?.cols !== this.pendingResize.cols || this.ticketSentSize?.rows !== this.pendingResize.rows)) {
          this.sendResize(this.pendingResize.cols, this.pendingResize.rows)
        }
        if (this.pendingFocus !== null) this.sendFocus(this.pendingFocus)
        break
      case 'reset':
        this.clearTimer('resync')
        this.lastSeq = typeof frame.seq === 'number' ? frame.seq : 0
        this.options.onReset?.(frame)
        break
      case 'seq':
        if (frame.sync === true || this.statusPhase === 'hydrating') {
          if (Number.isFinite(frame.seq)) this.lastSeq = Math.max(this.lastSeq ?? 0, frame.seq)
        } else if (Number.isFinite(frame.seq)) {
          if (this.lastSeq !== null && frame.seq > this.lastSeq + 1) {
            const expected = this.lastSeq + 1
            this.lastSeq = frame.seq
            this.scheduleResync(expected, frame.seq)
          } else if (this.lastSeq === null || frame.seq > this.lastSeq) {
            this.lastSeq = frame.seq
          }
        }
        break
      case 'desynced':
        this.scheduleResync(this.lastSeq ?? 0, typeof frame.seq === 'number' ? frame.seq : 0)
        break
      case 'status':
        this.statusPhase = frame.phase; this.statusReason = frame.reason
        if (frame.phase === 'ready') this.setReconnectAttempt(0)
        this.options.onStatus?.(frame)
        if (frame.phase === 'error') this.options.onError?.(frame.reason ?? 'terminal_error', frame.message ?? 'Terminal error')
        if (this.authenticated) {
          this.setPhase(frame.phase === 'reconnecting' ? 'reconnecting' : frame.phase === 'error' ? 'error' : 'connected', frame.reason ?? frame.message)
        }
        break
      case 'runtime': {
        const detail = parseTerminalRuntimeDetail(frame.detail)
        if (detail) this.options.onRuntime?.(detail)
        break
      }
      case 'error':
        this.options.onError?.(frame.code ?? 'channel_error', frame.message ?? 'Terminal channel error')
        break
      case 'pong':
        break
    }
  }

  private scheduleResync(expectedSeq: number, receivedSeq: number): void {
    if (this.timers.resync !== undefined) return
    this.timers.resync = setTimeout(() => {
      delete this.timers.resync
      if (this.disposed || !this.authenticated) return
      this.options.onResyncRequested?.(expectedSeq, receivedSeq)
      this.requestResync()
    }, this.options.resyncDebounceMs ?? RESYNC_DEBOUNCE_MS)
  }

  private scheduleReconnect(reason?: string): void {
    if (this.disposed) return
    this.setPhase('reconnecting', reason ?? this.statusReason)
    this.clearTimer('reconnect'); this.clearTimer('wake')
    const delays = this.options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS
    const delay = delays[Math.min(this.reconnectAttempt, Math.max(0, delays.length - 1))] ?? 1000
    this.setReconnectAttempt(this.reconnectAttempt + 1)
    const gen = this.connectGen
    this.timers.reconnect = setTimeout(() => {
      delete this.timers.reconnect
      if (this.disposed || gen !== this.connectGen) return
      this.startAttempt(true)
    }, delay)
  }

  private sendControl(frame: TerminalClientControlFrame): boolean {
    return this.ws !== null && this.ws.readyState === 1 && this.sendRawJson(this.ws, frame)
  }

  private sendRawJson(ws: WebSocketLike, frame: TerminalClientControlFrame): boolean {
    try { ws.send(JSON.stringify(frame)); return true } catch { return false }
  }

  private releaseSocket(close: { code?: number; reason?: string } | null = {}): void {
    const ws = this.ws
    this.ws = null
    this.authenticated = false
    this.managedSizeSent = null
    this.ticketSentSize = null
    this.clearTimer('resync')
    this.stopHeartbeat()
    if (!ws) return
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
    if (close) {
      try { ws.close(close.code, close.reason) } catch { /* Socket already released by transport. */ }
    }
  }

  private resolveWakeProbeTimeoutMs(): number {
    const base = this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    if (base <= 0) return 0
    const wake = this.options.wakeHeartbeatTimeoutMs ?? DEFAULT_WAKE_HEARTBEAT_TIMEOUT_MS
    return wake > 0 ? Math.min(base, wake) : base
  }

  private resolveBackgroundWakeDelayMs(): number {
    const c = this.options.backgroundWakeDelayMs
    if (typeof c === 'function') return Math.max(0, c())
    if (typeof c === 'number' && Number.isFinite(c)) return Math.max(0, c)
    return 400 + Math.floor(Math.random() * 800)
  }

  private sendHeartbeatPing(overrideTimeoutMs?: number, replacePending = false): void {
    if (this.disposed || !this.isOpenAuthed() || !this.sendControl({ type: 'ping' })) return
    if (this.timers.hbTimeout !== undefined) {
      if (!replacePending) return
      this.clearTimer('hbTimeout')
    }
    const timeoutMs = overrideTimeoutMs ?? (this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS)
    if (timeoutMs <= 0) return
    const socket = this.ws
    this.timers.hbTimeout = setTimeout(() => {
      delete this.timers.hbTimeout
      if (this.disposed || this.ws !== socket) return
      this.releaseSocket({ code: HEARTBEAT_TIMEOUT_CLOSE_CODE, reason: 'heartbeat_timeout' })
      if (this.isForegroundActive() && this.reconnectAttempt === 0) {
        this.setPhase('reconnecting', 'heartbeat_timeout')
        this.setReconnectAttempt(1)
        this.startAttempt(true)
        return
      }
      this.scheduleReconnect('heartbeat_timeout')
    }, timeoutMs)
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    const intervalMs = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    if (intervalMs > 0) this.heartbeatTimer = setInterval(() => this.sendHeartbeatPing(), intervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null }
    this.clearTimer('hbTimeout')
  }

  private ensureLifecycleListeners(): void {
    if (this.lifecycleCleanup !== null) return
    const cleanups: Array<() => void> = []
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const onVis = (): void => { if (document.visibilityState === 'visible') this.handleForegroundWake('visibility') }
      document.addEventListener('visibilitychange', onVis)
      cleanups.push(() => document.removeEventListener('visibilitychange', onVis))
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onOnline = (): void => this.handleForegroundWake('online')
      const onPageShow = (e: Event): void => { if ((e as { persisted?: boolean })?.persisted === true) this.handleForegroundWake('pageshow') }
      window.addEventListener('online', onOnline)
      window.addEventListener('pageshow', onPageShow)
      cleanups.push(() => { window.removeEventListener('online', onOnline); window.removeEventListener('pageshow', onPageShow) })
    }
    if (cleanups.length > 0) this.lifecycleCleanup = () => { for (const fn of cleanups) fn() }
  }

  private handleForegroundWake(source: 'visibility' | 'online' | 'pageshow'): void {
    if (this.disposed || this.connectGen === 0 || this.phase === 'closed' || this.phase === 'error') return
    if ((this.phase === 'connecting' || this.phase === 'authenticating') && Date.now() - this.connectStartedAt < (this.options.staleConnectWakeMs ?? DEFAULT_STALE_CONNECT_WAKE_MS)) {
      return
    }
    if (this.authenticated && this.ws !== null) {
      if (this.ws.readyState === 1) {
        if (this.statusPhase === 'reconnecting' && (this.options.isActive ? this.options.isActive() : true)) this.sendControl({ type: 'reconnect' })
        if (source === 'online' || source === 'pageshow' || Date.now() - this.lastActivityAt > (this.options.visibilityProbeIdleMs ?? DEFAULT_VISIBILITY_PROBE_IDLE_MS)) {
          this.sendHeartbeatPing(this.resolveWakeProbeTimeoutMs(), true)
        }
        return
      }
      this.releaseSocket()
    }
    this.clearTimer('reconnect')
    this.setReconnectAttempt(0)
    if (this.isForegroundActive()) { this.clearTimer('wake'); this.connect(); return }
    if (this.timers.wake !== undefined) return
    const gen = this.connectGen
    this.timers.wake = setTimeout(() => {
      delete this.timers.wake
      if (!this.disposed && gen === this.connectGen) this.connect()
    }, this.resolveBackgroundWakeDelayMs())
  }

  private setReconnectAttempt(next: number): void {
    if (this.reconnectAttempt === next) return
    this.reconnectAttempt = next
    this.options.onReconnectAttempt?.(next)
  }

  private setPhase(next: TerminalConnectionPhase, reason?: string): void {
    if (this.phase === next && reason === undefined) return
    this.phase = next
    this.options.onPhaseChange?.(next, reason)
  }
}
