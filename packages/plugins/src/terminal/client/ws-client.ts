/**
 * WebSocket attachment client for `builtin:terminal`:
 * 1. Requests a single-use resource-bound Ticket via
 *    `POST /api/plugins/builtin%3Aterminal/channels/attach/ticket` (Bearer auth, never in URL query);
 * 2. Connects to `/ws/plugins/builtin:terminal/attach` and sends first-frame `{ type: 'auth', ticket }`;
 * 3. Handles `{ type: 'ok' }`, `{ type: 'reset', seq, cols, rows, alternateOn, cursorX, cursorY, cursorVisible }`,
 *    binary `Uint8Array` snapshot/live output, `{ type: 'status', phase }`, `{ type: 'runtime', detail }`,
 *    sequence-gap `resync` re-hydration, and exponential reconnect backoff (`1s -> 2s -> 5s -> 15s`).
 */
import type { PluginClientContext } from '@helmx/protocol/browser'
import {
  TERMINAL_CHANNEL_ID,
  TERMINAL_PLUGIN_ID,
  type TerminalClientControlFrame,
  type TerminalConnectionPhase,
  type TerminalResetFrame,
  type TerminalRuntimeDetail,
  type TerminalServerControlFrame,
  type TerminalStatusFrame,
} from './types.ts'

export const TERMINAL_TICKET_ENDPOINT = `/api/plugins/${encodeURIComponent(TERMINAL_PLUGIN_ID)}/channels/${encodeURIComponent(TERMINAL_CHANNEL_ID)}/ticket`
export const TERMINAL_WS_PATH = `/ws/plugins/${encodeURIComponent(TERMINAL_PLUGIN_ID)}/${encodeURIComponent(TERMINAL_CHANNEL_ID)}`

export const DEFAULT_RECONNECT_DELAYS_MS: readonly number[] = [1000, 2000, 5000, 15000]
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000
export const DEFAULT_WAKE_HEARTBEAT_TIMEOUT_MS = 2_500
export const DEFAULT_VISIBILITY_PROBE_IDLE_MS = 10_000
export const DEFAULT_STALE_CONNECT_WAKE_MS = 8_000

const BACKGROUND_WAKE_DELAY_MIN_MS = 400
const BACKGROUND_WAKE_DELAY_SPAN_MS = 800

const NON_RETRYABLE_CLOSE_CODES = new Set([4003, 4004, 4009, 4401, 4403, 4404])
const HEARTBEAT_TIMEOUT_CLOSE_CODE = 4000
const RESYNC_DEBOUNCE_MS = 250

export interface ChannelTicketCapableContext {
  requestChannelTicket?: (
    channelId: string,
    scope?: Record<string, unknown>,
  ) => Promise<{ ticket: string; expiresAt?: number } | string>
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
  /** Custom ticket requester (for tests or Wave 2 host bridge override). */
  requestTicket?: (
    terminalId: string,
    initialSize?: { cols: number; rows: number },
  ) => Promise<string>
  /** Optional fitted viewport size provider so the server resizes tmux before hydration. */
  getInitialSize?: () => { cols: number; rows: number } | null
  /** Optional auth Bearer header provider when not using `ctx.requestChannelTicket`. */
  getAuthHeader?: () => string | null | undefined
  /** Injectable `fetch` implementation (defaults to `globalThis.fetch`). */
  fetchImpl?: typeof fetch
  /** Injectable WebSocket constructor/factory (defaults to native `WebSocket`). */
  webSocketFactory?: (url: string) => WebSocketLike
  /** Optional explicit HTTP/WS origin override (defaults to `window.location`). */
  origin?: string
  /** Reconnect backoff schedule in milliseconds. */
  reconnectDelaysMs?: readonly number[]
  /** Debounce window for seq-gap resync triggers. */
  resyncDebounceMs?: number
  /** Heartbeat ping interval in ms (defaults to 25000; 0 disables periodic pings). */
  heartbeatIntervalMs?: number
  /** Timeout waiting for pong/server activity after sending a ping (defaults to 10000). */
  heartbeatTimeoutMs?: number
  /** Faster pong timeout used when probing an idle socket on foreground wake (defaults to 2500). */
  wakeHeartbeatTimeoutMs?: number
  /** Minimum idle duration before sending a probe ping on tab visibility restore (defaults to 10000). */
  visibilityProbeIdleMs?: number
  /** Minimum duration before an in-flight ticket/WS connect is treated as stale on foreground wake (defaults to 8000). */
  staleConnectWakeMs?: number
  /** Whether this terminal viewport is currently visible in the active tab (prioritizes 0ms wake over hidden KeepAlive siblings). */
  isActive?: () => boolean
  /** Optional deterministic override for hidden-tab wake jitter delay in ms. */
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

function decodeBase64ToBytes(b64: string): Uint8Array {
  if (typeof atob === 'function') {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
    return out
  }
  return new Uint8Array(Buffer.from(b64, 'base64'))
}

function resolveWsUrl(originOverride?: string): string {
  if (originOverride) {
    const base = originOverride.replace(/^http/i, 'ws').replace(/\/+$/, '')
    return `${base}${TERMINAL_WS_PATH}`
  }
  if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${proto}//${window.location.host}${TERMINAL_WS_PATH}`
  }
  return `ws://localhost${TERMINAL_WS_PATH}`
}

async function defaultRequestTicket(
  options: TerminalWsClientOptions,
  initialSize?: { cols: number; rows: number } | null,
): Promise<string> {
  const sizePayload =
    initialSize && initialSize.cols > 0 && initialSize.rows > 0
      ? { cols: initialSize.cols, rows: initialSize.rows }
      : undefined
  if (options.requestTicket !== undefined) {
    return await options.requestTicket(options.terminalId, sizePayload)
  }
  const scope: Record<string, unknown> = {
    terminalId: options.terminalId,
    ...(sizePayload ?? {}),
  }
  const ctxTicketFn = options.ctx?.requestChannelTicket
  if (typeof ctxTicketFn === 'function') {
    const res = await ctxTicketFn(TERMINAL_CHANNEL_ID, scope)
    const ticket = typeof res === 'string' ? res : res?.ticket
    if (typeof ticket === 'string' && ticket.trim() !== '') return ticket
    throw new Error('Channel ticket response missing ticket')
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is unavailable in this environment')
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  const authHeader =
    options.getAuthHeader?.() ??
    options.ctx?.getAuthHeader?.() ??
    (typeof (globalThis as Record<string, unknown>).__helmx_auth_token === 'string'
      ? `Bearer ${(globalThis as Record<string, unknown>).__helmx_auth_token as string}`
      : undefined)
  if (authHeader) {
    headers['Authorization'] = authHeader.startsWith('Bearer ') ? authHeader : `Bearer ${authHeader}`
  }

  const endpoint = options.origin
    ? `${options.origin.replace(/\/+$/, '')}${TERMINAL_TICKET_ENDPOINT}`
    : TERMINAL_TICKET_ENDPOINT

  const res = await fetchFn(endpoint, {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify(scope),
  })

  if (!res.ok) {
    let msg = `Ticket request failed (HTTP ${res.status})`
    try {
      const errBody = (await res.json()) as { error?: { code?: string; message?: string } }
      if (errBody?.error?.message) msg = errBody.error.message
    } catch {
      /* ignore non-JSON body */
    }
    const err = new Error(msg) as Error & { status?: number }
    err.status = res.status
    throw err
  }

  const payload = (await res.json()) as { ticket?: unknown; data?: { ticket?: unknown } }
  const ticket =
    typeof payload?.ticket === 'string'
      ? payload.ticket
      : typeof payload?.data?.ticket === 'string'
        ? payload.data.ticket
        : ''
  if (ticket.trim() === '') {
    throw new Error('Server returned an empty channel ticket')
  }
  return ticket
}

export class TerminalWsClient {
  private readonly options: TerminalWsClientOptions
  private readonly textEncoder = new TextEncoder()
  private ws: WebSocketLike | null = null
  private phase: TerminalConnectionPhase = 'idle'
  private statusPhase: 'ready' | 'reconnecting' | 'hydrating' | 'error' = 'ready'
  private statusReason: string | undefined
  private authenticated = false
  private disposed = false
  private connectGen = 0
  private connectStartedAt = 0
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private wakeTimer: ReturnType<typeof setTimeout> | null = null
  private resyncTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null = null
  private lifecycleCleanup: (() => void) | null = null
  private lastActivityAt = 0
  private lastSeq: number | null = null
  private pendingResize: { cols: number; rows: number } | null = null
  private ticketSentSize: { cols: number; rows: number } | null = null
  private pendingFocus: boolean | null = null

  constructor(options: TerminalWsClientOptions) {
    this.options = options
  }

  get currentPhase(): TerminalConnectionPhase {
    return this.phase
  }

  get isInputLocked(): boolean {
    return (
      !this.authenticated ||
      this.phase !== 'connected' ||
      this.statusPhase === 'reconnecting' ||
      this.statusPhase === 'hydrating'
    )
  }

  get lastSequence(): number | null {
    return this.lastSeq
  }

  get reconnectFailures(): number {
    return this.reconnectAttempt
  }

  connect(): void {
    if (this.disposed) return
    this.ensureLifecycleListeners()
    this.clearReconnectTimer()
    this.clearWakeTimer()
    this.connectGen += 1
    this.connectStartedAt = Date.now()
    const gen = this.connectGen
    this.teardownSocket()
    this.setPhase('connecting')
    void this.openWithTicket(gen)
  }

  reconnectNow(): void {
    if (this.disposed) return
    this.clearWakeTimer()
    if (
      this.authenticated &&
      this.ws !== null &&
      this.ws.readyState === 1 &&
      this.statusPhase === 'reconnecting'
    ) {
      this.sendControl({ type: 'reconnect' })
      this.sendHeartbeatPing(this.resolveWakeProbeTimeoutMs(), true)
      return
    }
    this.setReconnectAttempt(0)
    this.connect()
  }

  /** Flushes any deferred background wake/backoff timer immediately when this viewport becomes visible. */
  notifyActive(): void {
    if (this.disposed || this.connectGen === 0) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (this.wakeTimer !== null) {
      this.clearWakeTimer()
      this.connect()
      return
    }
    if (this.reconnectTimer !== null) {
      this.setReconnectAttempt(0)
      this.connect()
      return
    }
    if (
      this.authenticated &&
      this.ws !== null &&
      this.ws.readyState === 1 &&
      this.statusPhase === 'reconnecting'
    ) {
      this.sendControl({ type: 'reconnect' })
    }
  }

  sendData(data: string): boolean {
    if (this.disposed || this.isInputLocked || data.length === 0) return false
    return this.sendControl({ type: 'data', data })
  }

  sendResize(cols: number, rows: number): boolean {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return false
    const normalized = { cols: Math.floor(cols), rows: Math.floor(rows) }
    this.pendingResize = normalized
    if (!this.authenticated) return false
    return this.sendControl({ type: 'resize', cols: normalized.cols, rows: normalized.rows })
  }

  sendFocus(focused: boolean): boolean {
    this.pendingFocus = focused
    if (!this.authenticated) return false
    return this.sendControl({ type: 'focus', focused })
  }

  sendRedraw(): boolean {
    if (!this.authenticated) return false
    return this.sendControl({ type: 'redraw' })
  }

  requestResync(): boolean {
    if (!this.authenticated) return false
    return this.sendControl({ type: 'resync' })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.connectGen += 1
    this.clearReconnectTimer()
    this.clearWakeTimer()
    this.clearResyncTimer()
    this.stopHeartbeat()
    this.removeLifecycleListeners()
    this.teardownSocket(1000, 'client_disposed')
    this.setPhase('closed')
  }

  private resolveInitialSize(): { cols: number; rows: number } | null {
    const raw = this.pendingResize ?? this.options.getInitialSize?.() ?? null
    if (!raw) return null
    if (!Number.isFinite(raw.cols) || !Number.isFinite(raw.rows) || raw.cols <= 0 || raw.rows <= 0) {
      return null
    }
    return { cols: Math.floor(raw.cols), rows: Math.floor(raw.rows) }
  }

  private async openWithTicket(gen: number): Promise<void> {
    const initialSize = this.resolveInitialSize()
    let ticket: string
    try {
      ticket = await defaultRequestTicket(this.options, initialSize)
    } catch (err) {
      if (this.disposed || gen !== this.connectGen) return
      const status = (err as { status?: number })?.status
      const message = err instanceof Error ? err.message : String(err)
      this.options.onError?.('ticket_error', message)
      if (status === 401 || status === 403 || status === 404 || status === 409) {
        this.setPhase('error', message)
        return
      }
      this.scheduleReconnect(message)
      return
    }

    if (this.disposed || gen !== this.connectGen) return
    this.ticketSentSize = this.options.requestTicket === undefined ? initialSize : null

    const url = resolveWsUrl(this.options.origin)
    let ws: WebSocketLike
    try {
      ws = this.options.webSocketFactory
        ? this.options.webSocketFactory(url)
        : (new WebSocket(url) as unknown as WebSocketLike)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.options.onError?.('ws_init_error', message)
      this.scheduleReconnect(message)
      return
    }

    this.ws = ws
    ws.binaryType = 'arraybuffer'

    ws.onopen = () => {
      if (this.disposed || gen !== this.connectGen || this.ws !== ws) return
      this.setPhase('authenticating')
      // Ticket is already bound to grantedScope on the server; never pass terminalId in auth frame.
      this.sendRawJson(ws, { type: 'auth', ticket })
    }

    ws.onmessage = (event) => {
      if (this.disposed || gen !== this.connectGen || this.ws !== ws) return
      this.handleMessage(event.data)
    }

    ws.onerror = () => {
      if (this.disposed || gen !== this.connectGen || this.ws !== ws) return
      this.options.onError?.('ws_error', 'WebSocket transport error')
    }

    ws.onclose = (event) => {
      if (this.disposed || gen !== this.connectGen || this.ws !== ws) return
      this.ws = null
      this.authenticated = false
      this.stopHeartbeat()
      const code = event?.code ?? 1006
      const reason = event?.reason || undefined
      if (NON_RETRYABLE_CLOSE_CODES.has(code)) {
        this.setPhase('closed', reason ?? `closed_${code}`)
        return
      }
      this.scheduleReconnect(reason)
    }
  }

  private handleMessage(data: unknown): void {
    this.markActivity()
    if (data instanceof Uint8Array) {
      this.options.onBinaryData?.(data)
      return
    }
    if (data instanceof ArrayBuffer) {
      this.options.onBinaryData?.(new Uint8Array(data))
      return
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      void data.arrayBuffer().then((buf) => {
        if (!this.disposed) this.options.onBinaryData?.(new Uint8Array(buf))
      })
      return
    }
    if (typeof data !== 'string') return

    let frame: TerminalServerControlFrame
    try {
      frame = JSON.parse(data) as TerminalServerControlFrame
    } catch {
      return
    }
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') return

    switch (frame.type) {
      case 'ok':
        this.authenticated = true
        this.setReconnectAttempt(0)
        this.statusPhase = 'ready'
        this.statusReason = undefined
        this.markActivity()
        this.startHeartbeat()
        this.setPhase('connected')
        if (
          this.pendingResize !== null &&
          (this.ticketSentSize === null ||
            this.ticketSentSize.cols !== this.pendingResize.cols ||
            this.ticketSentSize.rows !== this.pendingResize.rows)
        ) {
          this.sendControl({
            type: 'resize',
            cols: this.pendingResize.cols,
            rows: this.pendingResize.rows,
          })
        }
        if (this.pendingFocus !== null) {
          this.sendControl({ type: 'focus', focused: this.pendingFocus })
        }
        break

      case 'reset':
        this.clearResyncTimer()
        this.lastSeq = typeof frame.seq === 'number' ? frame.seq : 0
        this.options.onReset?.(frame)
        break

      case 'seq':
        if (frame.sync === true || this.statusPhase === 'hydrating') {
          if (Number.isFinite(frame.seq)) {
            this.lastSeq = Math.max(this.lastSeq ?? 0, frame.seq)
          }
        } else {
          this.trackSequence(frame.seq)
        }
        break

      case 'desynced':
        this.scheduleResync(this.lastSeq ?? 0, typeof frame.seq === 'number' ? frame.seq : 0)
        break

      case 'output':
        if (typeof frame.seq === 'number') {
          this.trackSequence(frame.seq)
        }
        if (typeof frame.data === 'string' && frame.data.length > 0) {
          const bytes =
            frame.encoding === 'base64'
              ? decodeBase64ToBytes(frame.data)
              : this.textEncoder.encode(frame.data)
          this.options.onBinaryData?.(bytes)
        }
        break

      case 'status':
        this.statusPhase = frame.phase
        this.statusReason = frame.reason
        if (frame.phase === 'ready') {
          this.setReconnectAttempt(0)
        }
        this.options.onStatus?.(frame)
        if (frame.phase === 'error') {
          this.options.onError?.(frame.reason ?? 'terminal_error', frame.message ?? 'Terminal error')
        }
        if (this.authenticated) {
          this.setPhase(
            frame.phase === 'reconnecting'
              ? 'reconnecting'
              : frame.phase === 'error'
                ? 'error'
                : 'connected',
            frame.reason ?? frame.message,
          )
        }
        break

      case 'runtime':
        if (frame.detail) {
          this.options.onRuntime?.(frame.detail)
        }
        break

      case 'error':
        this.options.onError?.(frame.code ?? 'channel_error', frame.message ?? 'Terminal channel error')
        break

      case 'pong':
        break
    }
  }

  private trackSequence(seq: number): void {
    if (!Number.isFinite(seq)) return
    if (this.lastSeq !== null && seq > this.lastSeq + 1) {
      const expected = this.lastSeq + 1
      this.lastSeq = seq
      this.scheduleResync(expected, seq)
      return
    }
    if (this.lastSeq === null || seq > this.lastSeq) {
      this.lastSeq = seq
    }
  }

  private scheduleResync(expectedSeq: number, receivedSeq: number): void {
    if (this.resyncTimer !== null) return
    const delay = this.options.resyncDebounceMs ?? RESYNC_DEBOUNCE_MS
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null
      if (this.disposed || !this.authenticated) return
      this.options.onResyncRequested?.(expectedSeq, receivedSeq)
      this.requestResync()
    }, delay)
  }

  private scheduleReconnect(reason?: string): void {
    if (this.disposed) return
    this.setPhase('reconnecting', reason ?? this.statusReason)
    this.clearReconnectTimer()
    this.clearWakeTimer()
    const delays = this.options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS
    const idx = Math.min(this.reconnectAttempt, Math.max(0, delays.length - 1))
    const delay = delays[idx] ?? 1000
    this.setReconnectAttempt(this.reconnectAttempt + 1)
    const gen = this.connectGen
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed || gen !== this.connectGen) return
      this.connectStartedAt = Date.now()
      void this.openWithTicket(gen)
    }, delay)
  }

  private sendControl(frame: TerminalClientControlFrame): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false
    return this.sendRawJson(this.ws, frame)
  }

  private sendRawJson(ws: WebSocketLike, frame: TerminalClientControlFrame): boolean {
    try {
      ws.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  private teardownSocket(code?: number, reason?: string): void {
    const ws = this.ws
    this.ws = null
    this.authenticated = false
    this.ticketSentSize = null
    this.stopHeartbeat()
    if (!ws) return
    ws.onopen = null
    ws.onmessage = null
    ws.onclose = null
    ws.onerror = null
    try {
      ws.close(code, reason)
    } catch {
      /* ignore */
    }
  }

  private markActivity(): void {
    this.lastActivityAt = Date.now()
    if (this.heartbeatTimeoutTimer !== null) {
      clearTimeout(this.heartbeatTimeoutTimer)
      this.heartbeatTimeoutTimer = null
    }
  }

  private resolveWakeProbeTimeoutMs(): number {
    const baseTimeout = this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    if (baseTimeout <= 0) return 0
    const wakeTimeout = this.options.wakeHeartbeatTimeoutMs ?? DEFAULT_WAKE_HEARTBEAT_TIMEOUT_MS
    return wakeTimeout > 0 ? Math.min(baseTimeout, wakeTimeout) : baseTimeout
  }

  private resolveBackgroundWakeDelayMs(): number {
    const custom = this.options.backgroundWakeDelayMs
    if (typeof custom === 'function') return Math.max(0, custom())
    if (typeof custom === 'number' && Number.isFinite(custom)) return Math.max(0, custom)
    return BACKGROUND_WAKE_DELAY_MIN_MS + Math.floor(Math.random() * BACKGROUND_WAKE_DELAY_SPAN_MS)
  }

  private sendHeartbeatPing(
    overrideTimeoutMs?: number,
    replacePendingTimeout = false,
  ): void {
    if (this.disposed || !this.authenticated || !this.ws || this.ws.readyState !== 1) return
    if (!this.sendControl({ type: 'ping' })) return
    if (this.heartbeatTimeoutTimer !== null) {
      if (!replacePendingTimeout) return
      clearTimeout(this.heartbeatTimeoutTimer)
      this.heartbeatTimeoutTimer = null
    }
    const timeoutMs =
      overrideTimeoutMs ?? (this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS)
    if (timeoutMs <= 0) return
    const socket = this.ws
    this.heartbeatTimeoutTimer = setTimeout(() => {
      this.heartbeatTimeoutTimer = null
      if (this.disposed || this.ws !== socket) return
      // Detach dead/half-open socket immediately; when foreground-active on initial drop,
      // reconnect at 0ms instead of stacking an extra backoff delay on top of the ping timeout.
      this.teardownSocket(HEARTBEAT_TIMEOUT_CLOSE_CODE, 'heartbeat_timeout')
      const docVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
      const active = docVisible && (this.options.isActive ? this.options.isActive() : true)
      if (active && this.reconnectAttempt === 0) {
        this.setPhase('reconnecting', 'heartbeat_timeout')
        this.clearReconnectTimer()
        this.clearWakeTimer()
        this.setReconnectAttempt(1)
        this.connectGen += 1
        this.connectStartedAt = Date.now()
        void this.openWithTicket(this.connectGen)
        return
      }
      this.scheduleReconnect('heartbeat_timeout')
    }, timeoutMs)
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    const intervalMs = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    if (intervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        this.sendHeartbeatPing()
      }, intervalMs)
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.heartbeatTimeoutTimer !== null) {
      clearTimeout(this.heartbeatTimeoutTimer)
      this.heartbeatTimeoutTimer = null
    }
  }

  private ensureLifecycleListeners(): void {
    if (this.lifecycleCleanup !== null) return
    const cleanups: Array<() => void> = []

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const onVisibilityChange = (): void => {
        if (document.visibilityState === 'visible') {
          this.handleForegroundWake('visibility')
        }
      }
      document.addEventListener('visibilitychange', onVisibilityChange)
      cleanups.push(() => {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      })
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onOnline = (): void => {
        this.handleForegroundWake('online')
      }
      const onPageShow = (event: Event): void => {
        if ((event as { persisted?: boolean })?.persisted === true) {
          this.handleForegroundWake('pageshow')
        }
      }
      window.addEventListener('online', onOnline)
      window.addEventListener('pageshow', onPageShow)
      cleanups.push(() => {
        window.removeEventListener('online', onOnline)
        window.removeEventListener('pageshow', onPageShow)
      })
    }

    if (cleanups.length > 0) {
      this.lifecycleCleanup = () => {
        for (const fn of cleanups) fn()
      }
    }
  }

  private removeLifecycleListeners(): void {
    if (this.lifecycleCleanup !== null) {
      this.lifecycleCleanup()
      this.lifecycleCleanup = null
    }
  }

  private handleForegroundWake(source: 'visibility' | 'online' | 'pageshow'): void {
    if (this.disposed || this.connectGen === 0) return
    if (this.phase === 'closed' || this.phase === 'error') return

    // Guard in-flight ticket POST / WS handshake so rapid burst events (`visibilitychange` +
    // `pageshow` + `online`) never abort a fresh connection attempt mid-flight.
    if (this.phase === 'connecting' || this.phase === 'authenticating') {
      const staleMs = this.options.staleConnectWakeMs ?? DEFAULT_STALE_CONNECT_WAKE_MS
      if (Date.now() - this.connectStartedAt < staleMs) return
    }

    if (this.authenticated && this.ws !== null) {
      if (this.ws.readyState === 1) {
        const active = this.options.isActive ? this.options.isActive() : true
        if (this.statusPhase === 'reconnecting' && active) {
          this.sendControl({ type: 'reconnect' })
        }
        const idleThreshold = this.options.visibilityProbeIdleMs ?? DEFAULT_VISIBILITY_PROBE_IDLE_MS
        if (
          source === 'online' ||
          source === 'pageshow' ||
          Date.now() - this.lastActivityAt > idleThreshold
        ) {
          this.sendHeartbeatPing(this.resolveWakeProbeTimeoutMs(), true)
        }
        return
      }
      this.teardownSocket()
    }

    this.clearReconnectTimer()
    this.setReconnectAttempt(0)

    const docVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
    const active = docVisible && (this.options.isActive ? this.options.isActive() : true)
    if (active) {
      this.clearWakeTimer()
      this.connect()
      return
    }

    if (this.wakeTimer !== null) return
    const delay = this.resolveBackgroundWakeDelayMs()
    const gen = this.connectGen
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null
      if (this.disposed || gen !== this.connectGen) return
      this.connect()
    }, delay)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private clearWakeTimer(): void {
    if (this.wakeTimer !== null) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = null
    }
  }

  private setReconnectAttempt(next: number): void {
    if (this.reconnectAttempt === next) return
    this.reconnectAttempt = next
    this.options.onReconnectAttempt?.(next)
  }

  private clearResyncTimer(): void {
    if (this.resyncTimer !== null) {
      clearTimeout(this.resyncTimer)
      this.resyncTimer = null
    }
  }

  private setPhase(next: TerminalConnectionPhase, reason?: string): void {
    if (this.phase === next && reason === undefined) return
    this.phase = next
    this.options.onPhaseChange?.(next, reason)
  }
}
