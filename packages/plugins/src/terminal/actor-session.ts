/**
 * Single-session `TerminalActor`: owns the single `tmux -C` / `psmux -C` control pipe,
 * per-client WS hydration & 512 KiB backpressure fan-out, debounced resize,
 * live `capture-pane` reads, serialized input sending (with the `psmux` named-key settle),
 * and event-driven screen/process-tree inspection.
 */
import { randomUUID } from 'node:crypto'
import { HelmxError } from '@helmx/protocol'
import { errorMessageOf } from '../shared-helpers.js'
import {
  BG_PROCESS_PROBE_TIMEOUT_MS,
  BG_PROCESS_WATCH_INTERVAL_MS,
  CONTROL_COMMAND_TIMEOUT_MS,
  DEFAULT_BRACKETED_ENTER_DELAY_MS,
  DEFAULT_READ_CONTEXT_LINES,
  DEFAULT_READ_LINES,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  MAX_CLIENT_BUFFERED_BYTES,
  MAX_HYDRATION_QUEUE_BYTES,
  MAX_HYDRATION_SNAPSHOT_BYTES,
  MAX_LINE_SCAN_CHARS,
  MAX_READ_CONTEXT_LINES,
  MAX_READ_GREP_LENGTH,
  MAX_READ_LINES,
  MAX_READ_OFFSET,
  MAX_SEND_KEYS,
  MAX_SEND_STEP_TEXT_BYTES,
  MAX_SEND_TEXT_BYTES,
  RESIZE_DEBOUNCE_MS,
  SCREEN_INSPECT_SETTLE_MS,
  SCREEN_INSPECT_THROTTLE_MS,
  SEND_FAST_RECHECK_MS,
  isAllowedNamedKey,
  type NodeTmuxCapabilities,
  type TerminalBracketedPasteMode,
  type TerminalClientControlMessage,
  type TerminalDetailedRuntime,
  type TerminalLaunchConfig,
  type TerminalPreset,
  type TerminalReadResult,
  type TerminalSendStep,
  type TerminalServerControlMessage,
  type TerminalSession,
  type TerminalStatusStrategy,
} from './contracts.js'
import { TerminalRingBuffer, stripAnsiAndControl } from './ring-buffer.js'
import {
  TerminalStateMachine,
  extractDirectChildProcessInfo,
  findEphemeralDescendantPids,
  isInteractiveShellCommand,
  parseDescendantProcessPids,
  type StateMachineTimers,
  type TerminalPresetPolicy,
} from './state-machine.js'
import {
  getAdapter,
  type MultiplexerAdapter,
  type NodeTerminalRuntimeContext,
} from './multiplexer-adapter.js'
import {
  buildControlContinuePaneCommand,
  buildControlSubscriptionCommand,
  clampCols,
  clampRows,
  parseHydrationQueryOutput,
  parseSubscriptionMetadata,
  wrapBracketedPaste,
} from './tmux-commands.js'
import { TmuxControlParser, type TmuxCommandResult } from './tmux-protocol.js'
import {
  abortableSleep,
  boundLinesToByteBudget,
  buildHydrationSnapshotPayload,
  isPassiveTerminalInput,
  linkAbortSignals,
  utf8Encoder,
  type TerminalChannelClient,
  type TerminalPipeHandle,
  type TerminalPipeProvider,
} from './actor.js'

const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 15_000] as const
const SUBSCRIPTION_NAME = 'helmx_meta'
const REHYDRATE_DEBOUNCE_MS = 120
const MAX_PENDING_TERMINAL_INPUTS = 128
/**
 * Why: `psmux` control mode reads stdin in batches. When a leading named-key / interrupt (`C-c`,
 * `Enter`) makes ConPTY / PowerShell interrupt or redraw within the same batch, psmux silently drops
 * the `send-keys -l` that follows it (no `%error`). Measured on Windows 10 (#90): 5ms / 10ms gaps
 * still drop, 20ms+ is reliable; the threshold is the ~15.6ms Windows clock tick, so psmux must be
 * allowed to consume the previous batch across a tick. 35ms clears two ticks. POSIX `tmux` never waits.
 */
const DEFAULT_PSMUX_NAMED_KEY_SETTLE_MS = 35

/** Resolve with `undefined` as soon as `signal` aborts, otherwise with the settled `promise` value. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise<T | undefined>((resolve) => {
    const onAbort = (): void => resolve(undefined)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve(undefined)
      },
    )
  })
}

/**
 * Permanent configuration / capability / version errors that will not self-heal on a blind timer retry;
 * retrying only makes sense after the user fixes the node or a `node.changed` event triggers reconcile.
 */
const NON_RETRYABLE_ATTACH_ERROR_CODES: ReadonlySet<string> = new Set([
  'validation_error',
  'not_found',
  'not_supported',
  'node_capability_unsupported',
  'node_offline',
  'path_outside_workspace',
  'terminal_platform_unsupported',
  'terminal_tmux_unavailable',
  'terminal_psmux_unavailable',
  'terminal_psmux_incompatible',
  'terminal_psmux_config_failed',
])

function isRetryableAttachError(err: unknown): boolean {
  if (err instanceof HelmxError) {
    if (NON_RETRYABLE_ATTACH_ERROR_CODES.has(err.code)) return false
    if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 409 && err.status !== 429) {
      return false
    }
  }
  return true
}

type ActorTimerSlot =
  | 'resize'
  | 'reconnect'
  | 'inspectThrottle'
  | 'inspectSettle'
  | 'pendingIdle'
  | 'sendRecheck'
  | 'bgWatch'

interface ClientAttachment {
  readonly clientId: string
  readonly conn: TerminalChannelClient
  phase: 'hydrating' | 'live' | 'desynced'
  focused: boolean
  cols?: number
  rows?: number
  hydrationQueue: Array<{ seq: number; bytes: Uint8Array }>
  hydrationQueueBytes: number
  rehydrateTimer: ReturnType<typeof setTimeout> | undefined
  closed: boolean
}

export interface TerminalActorOptions {
  session: TerminalSession
  preset: TerminalPreset | undefined
  /** Session-level launch override (private); takes precedence over the preset command for agent classification. */
  launch?: TerminalLaunchConfig
  capabilities: NodeTmuxCapabilities
  adapter?: MultiplexerAdapter
  runtimeContext?: NodeTerminalRuntimeContext
  /** Force `ensureRuntimeContext` before the next pipe open (e.g. when node cache is empty/invalidated). */
  runtimeContextStale?: boolean
  provider: TerminalPipeProvider
  debounceMs?: number
  pendingIdleMs?: number
  sendGraceMs?: number
  silenceMs?: number
  resizeDebounceMs?: number
  bgProcessWatchIntervalMs?: number
  controlCommandTimeoutMs?: number
  reconnectBackoffMs?: readonly number[]
  /**
   * Gap inserted after a named-key / interrupt control command on the `psmux` backend before the next
   * queued input is written (see `DEFAULT_PSMUX_NAMED_KEY_SETTLE_MS`; `0` disables). Ignored on `tmux`.
   */
  psmuxNamedKeySettleMs?: number
  ensureRuntimeContext?: () => Promise<
    | {
        capabilities?: NodeTmuxCapabilities
        runtimeContext: NodeTerminalRuntimeContext
        adapter: MultiplexerAdapter
      }
    | undefined
  >
  timers?: Partial<StateMachineTimers>
  resolveForegroundPresetPolicy?: (command: string) => TerminalPresetPolicy | null
  onStateChange: (actor: TerminalActor, discreteChanged: boolean) => void
  onClientCountChange: (actor: TerminalActor) => void
}

function assertBoundedInt(value: number, min: number, max: number, label: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    throw new HelmxError(
      'validation_error',
      `${label} must be an integer between ${min} and ${max}`,
      400,
      { [label.split(' ').pop() ?? 'value']: value },
    )
  }
  return value
}

export class TerminalActor {
  #session: TerminalSession
  #capabilities: NodeTmuxCapabilities
  #adapter: MultiplexerAdapter
  #runtimeContext: NodeTerminalRuntimeContext
  #runtimeContextStale: boolean
  readonly #provider: TerminalPipeProvider
  readonly #ringBuffer = new TerminalRingBuffer()
  readonly #stateMachine: TerminalStateMachine
  readonly #hasDirectNonShellRoot: boolean
  #statusStrategy: TerminalStatusStrategy
  readonly #resizeDebounceMs: number
  readonly #controlCommandTimeoutMs: number
  readonly #reconnectBackoffMs: readonly number[]
  readonly #psmuxNamedKeySettleMs: number
  /** Aborted whenever the control pipe goes away (detach / disconnect) so a pending named-key settle timer is released immediately. */
  #controlEpoch = new AbortController()
  /** Pending `psmux` named-key settle: the next queued input must await this before writing to stdin. */
  #namedKeySettleWait: Promise<boolean> | undefined
  readonly #ensureRuntimeContext?: TerminalActorOptions['ensureRuntimeContext']
  readonly #now: () => number
  readonly #resolveForegroundPresetPolicy?: (command: string) => TerminalPresetPolicy | null
  readonly #onStateChange: (actor: TerminalActor, discreteChanged: boolean) => void
  readonly #onClientCountChange: (actor: TerminalActor) => void

  readonly #clients = new Map<string, ClientAttachment>()
  readonly #disposeController = new AbortController()
  readonly #timers = new Map<ActorTimerSlot, ReturnType<typeof setTimeout>>()
  #pipe: TerminalPipeHandle | undefined
  #parser: TmuxControlParser | undefined
  #paneId: string | undefined
  #panePid: number | undefined
  #alternateOn = false
  #seq = 0
  #cols = DEFAULT_TERMINAL_COLS
  #rows = DEFAULT_TERMINAL_ROWS
  #lastHumanInteractionAt = 0
  #disposed = false
  #attachingPromise: Promise<void> | undefined
  #inputTail: Promise<void> = Promise.resolve()
  #pendingInputs = 0

  #pendingResize: { cols: number; rows: number } | undefined
  #reconnectAttempt = 0
  #attachConfirmedCount = 0
  #stateListeners = new Set<() => void>()
  #outputListeners = new Set<(lines: readonly string[]) => void>()

  #outputDirtyForInspect = false
  #lastScreenInspectAt = 0
  #screenInspectInFlight = false
  readonly #pendingIdleRecheckMs: number
  readonly #bgWatchIntervalMs: number
  #runtimeProbeSeq = 0
  #lastProbedForeground: string | undefined
  #baselineDescendantPids: Set<number> | undefined
  #lastObservedDescendantPids: Set<number> | undefined
  #baselineDirty = false
  #baselineCaptureSeq = 0
  #bgCheckInFlight = false
  #bgCheckSeq = 0
  #pendingShellBgCheck = false

  constructor(options: TerminalActorOptions) {
    this.#session = { ...options.session }
    this.#capabilities = options.capabilities
    const platform = (options.runtimeContext?.platform ?? options.capabilities.platform ?? 'linux') as NodeJS.Platform
    this.#runtimeContext = options.runtimeContext ?? {
      platform,
      backend: options.capabilities.backend ?? (platform === 'win32' ? 'psmux' : 'tmux'),
      binaryPath: platform === 'win32' ? 'psmux.exe' : 'tmux',
    }
    this.#adapter = options.adapter ?? getAdapter(this.#runtimeContext.platform)
    this.#runtimeContextStale =
      options.runtimeContextStale === true || (this.#adapter.kind === 'psmux' && !this.#runtimeContext.dataDir)
    this.#provider = options.provider
    this.#statusStrategy = options.preset?.statusStrategy ?? 'shell'
    const rootCommand = options.launch?.command ?? options.preset?.command
    this.#hasDirectNonShellRoot =
      typeof rootCommand === 'string' &&
      rootCommand.trim().length > 0 &&
      !isInteractiveShellCommand(rootCommand)
    this.#resizeDebounceMs = options.resizeDebounceMs ?? RESIZE_DEBOUNCE_MS
    this.#controlCommandTimeoutMs =
      options.controlCommandTimeoutMs !== undefined && options.controlCommandTimeoutMs > 0
        ? options.controlCommandTimeoutMs
        : CONTROL_COMMAND_TIMEOUT_MS
    this.#reconnectBackoffMs =
      options.reconnectBackoffMs !== undefined && options.reconnectBackoffMs.length > 0
        ? options.reconnectBackoffMs
        : RECONNECT_BACKOFF_MS
    this.#psmuxNamedKeySettleMs =
      options.psmuxNamedKeySettleMs !== undefined && Number.isFinite(options.psmuxNamedKeySettleMs)
        ? Math.max(0, options.psmuxNamedKeySettleMs)
        : DEFAULT_PSMUX_NAMED_KEY_SETTLE_MS
    this.#ensureRuntimeContext = options.ensureRuntimeContext
    this.#pendingIdleRecheckMs =
      options.pendingIdleMs !== undefined && options.pendingIdleMs > 0 && options.pendingIdleMs < 250
        ? Math.max(15, Math.floor(options.pendingIdleMs / 2))
        : 250
    this.#bgWatchIntervalMs = options.bgProcessWatchIntervalMs ?? BG_PROCESS_WATCH_INTERVAL_MS
    this.#now = options.timers?.now ?? (() => Date.now())
    this.#resolveForegroundPresetPolicy = options.resolveForegroundPresetPolicy
    this.#onStateChange = options.onStateChange
    this.#onClientCountChange = options.onClientCountChange

    this.#stateMachine = new TerminalStateMachine({
      presetId: options.session.presetId,
      presetCommand: options.launch?.command ?? options.preset?.command,
      statusStrategy: options.preset?.statusStrategy ?? 'shell',
      blockedPatterns: options.preset?.blockedPatterns,
      workingPatterns: options.preset?.workingPatterns,
      debounceMs: options.debounceMs,
      pendingIdleMs: options.pendingIdleMs,
      sendGraceMs: options.sendGraceMs,
      silenceMs: options.silenceMs,
      timers: options.timers,
      getTailLines: (count) => this.#ringBuffer.getTailLines(count),
      onChange: (snapshot, discreteChanged) => {
        if (snapshot.agentSignal.kind === 'working') {
          this.#baselineCaptureSeq += 1
        } else if (
          snapshot.processState === 'running' &&
          snapshot.agentSignal.kind === 'idle_hint' &&
          !this.#stateMachine.isBackgroundWorkActive() &&
          !this.#stateMachine.isInSendGrace() &&
          !this.#pendingShellBgCheck &&
          (discreteChanged || this.#baselineDirty || this.#baselineDescendantPids === undefined)
        ) {
          this.#baselineDirty = false
          void this.#refreshProcessBaseline()
        }
        this.#broadcastRuntime()
        this.#notifyWaiters()
        this.#onStateChange(this, discreteChanged)
      },
      onPendingIdleChange: (active) => {
        if (active) {
          this.#schedulePendingIdleRecheck()
          void this.#runBgProcessCheck('pending_idle')
        } else {
          this.#clearTimer('pendingIdle')
        }
      },
    })
  }

  get id(): string { return this.#session.id }
  get session(): TerminalSession { return this.#session }
  get isPipeAttached(): boolean { return this.#pipe !== undefined }
  get attachConfirmedCount(): number { return this.#attachConfirmedCount }
  get attachedClients(): number { return this.#clients.size }
  get currentSeq(): number { return this.#seq }
  get lastHumanInteractionAt(): number { return this.#lastHumanInteractionAt }
  get alternateOn(): boolean { return this.#alternateOn }

  updateSession(next: TerminalSession): void {
    this.#session = { ...next }
  }

  updateCapabilities(caps: NodeTmuxCapabilities): void {
    this.#capabilities = caps
  }

  updateRuntimeContext(runtimeContext: NodeTerminalRuntimeContext, adapter?: MultiplexerAdapter): void {
    this.#runtimeContext = runtimeContext
    this.#adapter = adapter ?? getAdapter(runtimeContext.platform)
    this.#runtimeContextStale = this.#adapter.kind === 'psmux' && !this.#runtimeContext.dataDir
  }

  /** Mark cached node runtime context stale so the next attach/exec must re-verify probe readiness. */
  invalidateRuntimeContext(): void {
    this.#runtimeContextStale = true
  }

  isInSendGrace(): boolean {
    return this.#stateMachine.isInSendGrace()
  }

  /** True when the active session is a known CLI agent (`agy`/`claude`/`codex`) or non-shell agent strategy. */
  isKnownTuiOrAgentSession(): boolean {
    return this.#stateMachine.isHeuristicAgentActive() || this.#stateMachine.effectiveStatusStrategy !== 'shell'
  }

  /** Hot-update the base preset policy for this running terminal (triggered by `preset_save` / `preset_delete`). */
  updatePresetPolicy(policy: TerminalPresetPolicy): void {
    this.#statusStrategy = policy.statusStrategy ?? 'shell'
    const baseChanged = this.#stateMachine.updatePresetPolicy(policy)
    const runtimeChanged = this.#syncRuntimePresetPolicy(this.#stateMachine.snapshot.foregroundCommand)
    if ((baseChanged || runtimeChanged) && this.#shouldInspectScreen()) {
      void this.#inspectScreen().catch(() => undefined)
    }
  }

  /** Re-evaluate any runtime foreground preset policy after global preset changes. */
  refreshRuntimePresetPolicy(): void {
    if (this.#syncRuntimePresetPolicy(this.#stateMachine.snapshot.foregroundCommand) && this.#shouldInspectScreen()) {
      void this.#inspectScreen().catch(() => undefined)
    }
  }

  #syncRuntimePresetPolicy(foregroundCommand: string | undefined): boolean {
    if (this.#resolveForegroundPresetPolicy === undefined) return false
    const trimmed = foregroundCommand?.trim() ?? ''
    if (trimmed.length === 0 || isInteractiveShellCommand(trimmed) || this.#statusStrategy !== 'shell') {
      return this.#stateMachine.setRuntimePresetPolicy(null)
    }
    return this.#stateMachine.setRuntimePresetPolicy(this.#resolveForegroundPresetPolicy(trimmed))
  }

  getDetailedRuntime(): TerminalDetailedRuntime {
    const snap = this.#stateMachine.snapshot
    return {
      id: this.#session.id,
      processState: snap.processState,
      agentSignal: snap.agentSignal,
      unreadAttention: snap.unreadAttention,
      attachedClients: this.#clients.size,
      ...(snap.foregroundCommand !== undefined ? { foregroundCommand: snap.foregroundCommand } : {}),
      ...(snap.activeProcess !== undefined ? { activeProcess: snap.activeProcess } : {}),
      ...(snap.paneTitle !== undefined ? { paneTitle: snap.paneTitle } : {}),
      cols: this.#cols,
      rows: this.#rows,
      ...(snap.exitCode !== undefined ? { exitCode: snap.exitCode } : {}),
      ...(snap.lastActivityAt !== undefined ? { lastActivityAt: snap.lastActivityAt } : {}),
      ...(snap.errorMessage !== undefined ? { errorMessage: snap.errorMessage } : {}),
    }
  }

  /** `wait` snippet source: newline-terminated lines only (see `TerminalRingBuffer.getCompletedLines`). */
  getRingBufferCompletedText(lines: number): { content: string; lines: number; truncated: boolean } {
    return this.#ringBuffer.getCompletedText(lines)
  }

  getRingBufferCompletedLines(limit?: number): string[] {
    return this.#ringBuffer.getCompletedLines(limit)
  }

  subscribeState(listener: () => void): () => void {
    this.#stateListeners.add(listener)
    return () => { this.#stateListeners.delete(listener) }
  }

  subscribeOutput(listener: (lines: readonly string[]) => void): () => void {
    this.#outputListeners.add(listener)
    return () => { this.#outputListeners.delete(listener) }
  }

  async captureVisibleScreenLines(): Promise<string[]> {
    if (this.#disposed || this.#pipe === undefined) return []
    const res = await this.#sendControlCommand(
      this.#adapter.buildControlCapturePaneCommand(this.#paneTarget(), { ansi: false }),
    )
    return res.lines
  }

  clearUnreadAttention(): boolean {
    if (this.#disposed) return false
    return this.#stateMachine.clearUnreadAttention()
  }

  markProcessState(
    state: 'starting' | 'running' | 'exited' | 'offline' | 'error',
    meta?: { exitCode?: number | null; errorMessage?: string },
  ): void {
    this.#stateMachine.setProcessState(state, meta)
    if (state === 'offline') {
      this.#broadcastControl({ type: 'status', phase: 'reconnecting', reason: 'node_restarting' })
    }
  }

  /** Attach the single `tmux -C` control pipe for this terminal. */
  async attach(): Promise<void> {
    if (this.#disposed || this.#pipe !== undefined) return
    if (this.#attachingPromise !== undefined) return this.#attachingPromise
    const run = this.#doAttach().finally(() => {
      if (this.#attachingPromise === run) this.#attachingPromise = undefined
    })
    this.#attachingPromise = run
    return run
  }

  async #refreshRuntimeContextIfNeeded(): Promise<void> {
    if (this.#ensureRuntimeContext === undefined) return
    const needsRefresh =
      this.#runtimeContextStale || (this.#adapter.kind === 'psmux' && !this.#runtimeContext.dataDir)
    if (!needsRefresh) return
    const ensured = await this.#ensureRuntimeContext()
    if (this.#disposed) return
    if (ensured === undefined) {
      // Fail-closed: never launch a stale binary path or bypass a failed version gate.
      throw new HelmxError(
        this.#adapter.kind === 'psmux' ? 'terminal_psmux_unavailable' : 'terminal_tmux_unavailable',
        `Terminal backend on node '${this.#session.nodeId}' is not ready`,
        409,
        { id: this.#session.id, nodeId: this.#session.nodeId },
      )
    }
    if (ensured.capabilities !== undefined) this.#capabilities = ensured.capabilities
    this.#runtimeContext = ensured.runtimeContext
    this.#adapter = ensured.adapter
    this.#runtimeContextStale = false
  }

  async #doAttach(): Promise<void> {
    this.#clearTimer('reconnect')
    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (!node?.online) {
      this.#stateMachine.setProcessState('offline')
      return
    }

    const pipe = await this.#openAttachPipe()
    if (pipe === undefined) return
    if (this.#disposed) {
      pipe.exited.catch(() => undefined)
      pipe.close()
      return
    }

    const parser = this.#createControlParser()
    await this.#bootstrapAttachedPipe(pipe, parser)
  }

  async #openAttachPipe(): Promise<TerminalPipeHandle | undefined> {
    try {
      await this.#refreshRuntimeContextIfNeeded()
      if (this.#disposed) return undefined

      const args = this.#adapter.buildControlAttachArgs(
        this.#runtimeContext,
        this.#session.ownerId,
        this.#session.tmuxSessionName,
        {
          pauseAfterSec: this.#capabilities.supportsPauseAfter ? 5 : undefined,
        },
      )
      const execEnv = this.#adapter.buildExecEnv(this.#runtimeContext)
      const attachCwd =
        this.#runtimeContext.platform === 'win32' && this.#runtimeContext.dataDir !== undefined
          ? this.#runtimeContext.dataDir
          : this.#session.cwd
      return await this.#provider.openPipeProcess(this.#session.nodeId, {
        command: this.#runtimeContext.binaryPath,
        args,
        cwd: attachCwd,
        ...(Object.keys(execEnv.env).length > 0 ? { env: execEnv.env } : {}),
        ...(execEnv.unsetEnv.length > 0 ? { unsetEnv: execEnv.unsetEnv } : {}),
        detachable: true,
      })
    } catch (err) {
      if (!this.#disposed && this.#session.desiredState !== 'closing') {
        if (err instanceof HelmxError && err.code === 'node_offline') {
          this.#stateMachine.setProcessState('offline')
        } else if (isRetryableAttachError(err) && this.#provider.getNodeInfo(this.#session.nodeId)?.online) {
          this.#scheduleReconnect()
        }
      }
      throw err
    }
  }

  #createControlParser(): TmuxControlParser {
    return new TmuxControlParser({
      onOutput: (event) => {
        if (this.#paneId === undefined) this.#paneId = event.paneId
        this.#handleTmuxOutput(event.data)
      },
      onSubscriptionChanged: (event) => {
        if (event.name !== SUBSCRIPTION_NAME) return
        const parsed = parseSubscriptionMetadata(event.value)
        if (parsed === undefined) return
        const prevFg = this.#stateMachine.snapshot.foregroundCommand
        if (parsed.foregroundCommand !== prevFg) {
          this.#syncRuntimePresetPolicy(parsed.foregroundCommand)
        }
        this.#stateMachine.onTmuxMetadata(parsed)
        if (parsed.foregroundCommand !== prevFg) {
          this.#handleForegroundTransition(parsed.foregroundCommand)
        }
      },
      onPause: (paneId) => {
        void this.#sendControlCommand(buildControlContinuePaneCommand(paneId)).catch(() => undefined)
      },
      onExit: () => undefined,
    })
  }

  async #bootstrapAttachedPipe(pipe: TerminalPipeHandle, parser: TmuxControlParser): Promise<void> {
    this.#pipe = pipe
    this.#parser = parser

    pipe.stdout.on('data', (chunk: Buffer | Uint8Array) => {
      parser.feed(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
    })
    void pipe.exited.then(
      () => this.#handlePipeDisconnected(pipe, false),
      (err: unknown) =>
        this.#handlePipeDisconnected(pipe, err instanceof HelmxError && err.code === 'node_pipe_closed'),
    )

    try {
      await this.refreshMetadata()
      if (this.#disposed) return
      if (this.#pipe !== pipe) {
        throw new HelmxError(
          'node_pipe_closed',
          `${this.#adapter.kind} control pipe disconnected during initialization`,
          503,
        )
      }
      // Only reset reconnect backoff once the first authoritative control response succeeds on this pipe.
      this.#reconnectAttempt = 0
      this.#attachConfirmedCount += 1
      if (this.#capabilities.supportsSubscription && this.#paneId !== undefined) {
        await this.#sendControlCommand(
          buildControlSubscriptionCommand(SUBSCRIPTION_NAME, this.#paneId),
        ).catch(() => undefined)
      }
      this.#rehydrateAllClients()
    } catch (err) {
      if (this.#pipe === pipe) {
        this.#pipe = undefined
        this.#parser = undefined
        parser.failPendingCommands(
          err instanceof Error ? err : new HelmxError('node_pipe_closed', String(err), 503),
        )
        this.#releaseControlEpoch()
        try {
          pipe.close()
        } catch {
          // Best effort close on bootstrap failure.
        }
      }
      if (
        !this.#disposed &&
        this.#session.desiredState !== 'closing' &&
        isRetryableAttachError(err) &&
        this.#provider.getNodeInfo(this.#session.nodeId)?.online
      ) {
        this.#scheduleReconnect()
      }
      throw err
    }
  }

  #handlePipeDisconnected(pipe: TerminalPipeHandle, isTransportDrop: boolean): void {
    if (this.#pipe !== pipe) return
    this.#pipe = undefined
    const parser = this.#parser
    this.#parser = undefined
    parser?.failPendingCommands(new HelmxError('node_pipe_closed', 'tmux control pipe disconnected', 503))
    this.#releaseControlEpoch()

    if (this.#disposed || this.#session.desiredState === 'closing') return

    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (!node?.online || isTransportDrop) {
      this.#stateMachine.setProcessState('offline')
      this.#broadcastControl({ type: 'status', phase: 'reconnecting', reason: 'node_restarting' })
      if (node?.online) this.#scheduleReconnect()
      return
    }
    this.#scheduleReconnect()
  }

  #scheduleReconnect(): void {
    if (this.#disposed || this.#timers.has('reconnect') || this.#pipe !== undefined) return
    const delay =
      this.#reconnectBackoffMs[Math.min(this.#reconnectAttempt, this.#reconnectBackoffMs.length - 1)]!
    this.#reconnectAttempt += 1
    this.#setTimer('reconnect', delay, () => {
      if (this.#disposed || this.#pipe !== undefined) return
      if (!this.#provider.getNodeInfo(this.#session.nodeId)?.online) return
      void this.attach().catch((err) => {
        if (!this.#disposed && this.#pipe === undefined && isRetryableAttachError(err)) {
          this.#scheduleReconnect()
        }
      })
    })
  }

  /** Detach ONLY the Hub `tmux -C` control pipe (never kills the node tmux session or server). */
  detach(): void {
    this.#clearTimer('reconnect')
    this.#clearTimer('resize')
    this.#clearInspectTimers()
    this.#runtimeProbeSeq += 1
    const pipe = this.#pipe
    const parser = this.#parser
    this.#pipe = undefined
    this.#parser = undefined
    parser?.failPendingCommands(new HelmxError('terminal_detached', 'Terminal actor detached', 409))
    this.#releaseControlEpoch()
    if (pipe !== undefined) {
      try {
        pipe.close()
      } catch {
        // Best effort close on detach.
      }
    }
  }

  /** Permanently dispose actor resources and close attached browser WS connections. */
  dispose(wsCloseCode = 4009, wsCloseReason = 'plugin_stopped'): void {
    this.#disposed = true
    if (!this.#disposeController.signal.aborted) this.#disposeController.abort()
    this.detach()
    this.#stateMachine.dispose()
    for (const client of this.#clients.values()) {
      this.#cleanupClient(client, wsCloseCode, wsCloseReason)
    }
    this.#clients.clear()
    this.#notifyWaiters()
    this.#stateListeners.clear()
    this.#outputListeners.clear()
  }

  /** Attach an interactive browser WS client and start best-effort hydration. */
  attachClient(
    conn: TerminalChannelClient,
    initialSize?: { cols: number; rows: number },
  ): string {
    const clientId = randomUUID()
    const hasInitialSize =
      initialSize !== undefined &&
      Number.isFinite(initialSize.cols) &&
      Number.isFinite(initialSize.rows) &&
      initialSize.cols > 0 &&
      initialSize.rows > 0
    const attachment: ClientAttachment = {
      clientId,
      conn,
      phase: 'hydrating',
      focused: false,
      ...(hasInitialSize ? { cols: clampCols(initialSize.cols), rows: clampRows(initialSize.rows) } : {}),
      hydrationQueue: [],
      hydrationQueueBytes: 0,
      rehydrateTimer: undefined,
      closed: false,
    }
    this.#clients.set(clientId, attachment)
    this.#onClientCountChange(this)

    conn.onMessage((data) => this.#handleClientMessage(attachment, data))
    conn.onClose(() => {
      if (attachment.closed) return
      attachment.closed = true
      this.#clearClientRehydrateTimer(attachment)
      this.#clients.delete(clientId)
      this.#syncFocusedCount()
      this.#onClientCountChange(this)
    })

    if (this.#pipe !== undefined) {
      this.#beginClientHydration(attachment)
    } else {
      const node = this.#provider.getNodeInfo(this.#session.nodeId)
      this.#sendJsonToClient(attachment, {
        type: 'status',
        phase: 'reconnecting',
        reason: node?.online ? 'attaching' : 'node_restarting',
      })
      this.#sendJsonToClient(attachment, { type: 'runtime', detail: this.getDetailedRuntime() })
      if (node?.online) void this.attach().catch(() => undefined)
    }
    return clientId
  }

  /** Close all attached WS clients (e.g. on terminal close or plugin stop). */
  closeAllClients(code: number, reason: string): void {
    for (const client of [...this.#clients.values()]) {
      this.#cleanupClient(client, code, reason)
    }
    this.#clients.clear()
    this.#syncFocusedCount()
    this.#onClientCountChange(this)
  }

  #cleanupClient(client: ClientAttachment, code: number, reason: string): void {
    if (client.closed) return
    client.closed = true
    this.#clearClientRehydrateTimer(client)
    client.hydrationQueue = []
    client.hydrationQueueBytes = 0
    try {
      client.conn.close(code, reason)
    } catch {
      // Ignore already-closed client connections.
    }
  }

  #clearClientRehydrateTimer(client: ClientAttachment): void {
    if (client.rehydrateTimer !== undefined) {
      clearTimeout(client.rehydrateTimer)
      client.rehydrateTimer = undefined
    }
  }

  /** Perform an on-demand `display-message` query over the control pipe for authoritative pane state. */
  async refreshMetadata(): Promise<void> {
    if (this.#pipe === undefined) return
    const res = await this.#sendControlCommand(this.#adapter.buildControlHydrationQueryCommand(this.#paneTarget()))
    const meta = parseHydrationQueryOutput(res.lines[0] ?? '')
    if (meta === undefined) return
    if (meta.paneId.length > 0) this.#paneId = meta.paneId
    if (meta.panePid !== undefined) this.#setPanePid(meta.panePid)
    this.#alternateOn = meta.alternateOn
    this.#cols = meta.cols
    this.#rows = meta.rows
    const prevFg = this.#stateMachine.snapshot.foregroundCommand
    if (meta.foregroundCommand !== prevFg) {
      this.#syncRuntimePresetPolicy(meta.foregroundCommand)
    }
    this.#stateMachine.onTmuxMetadata({
      foregroundCommand: meta.foregroundCommand,
      paneTitle: meta.paneTitle,
      paneDead: meta.paneDead,
      exitCode: meta.exitCode,
      hookStateRaw: meta.hookStateRaw,
    })
    if (!meta.paneDead) {
      if (meta.foregroundCommand !== prevFg) {
        this.#handleForegroundTransition(meta.foregroundCommand)
      }
      if (this.#stateMachine.isHeuristicAgentActive()) {
        await this.#inspectScreen().catch(() => undefined)
      } else if (this.#pendingShellBgCheck) {
        this.#pendingShellBgCheck = false
        if (isInteractiveShellCommand(meta.foregroundCommand)) {
          void this.#runBgProcessCheck('shell')
        }
      }
    }
    this.#stateMachine.flushPendingTransition()
  }

  /**
   * Authoritative `read`: queries full live `tmux capture-pane -p [-e] -S - -E -`
   * with deterministic pagination, linear `O(N)` substring `grep` (zero RegExp),
   * and honest `cached_tail` fallback for offline plain tail reads.
   */
  async readOutput(options?: {
    lines?: number
    ansi?: boolean
    offset?: number
    grep?: string
    caseSensitive?: boolean
    contextLines?: number
  }): Promise<TerminalReadResult> {
    const requestedLines = Math.max(1, Math.min(MAX_READ_LINES, Math.floor(options?.lines ?? DEFAULT_READ_LINES)))
    const offset = assertBoundedInt(options?.offset ?? 0, 0, MAX_READ_OFFSET, 'read offset')
    let grep: string | undefined
    if (options?.grep !== undefined) {
      if (typeof options.grep !== 'string' || options.grep.length < 1 || options.grep.length > MAX_READ_GREP_LENGTH) {
        throw new HelmxError(
          'validation_error',
          `read grep must be a string between 1 and ${MAX_READ_GREP_LENGTH} characters`,
          400,
        )
      }
      grep = options.grep
    }
    const contextLines = assertBoundedInt(
      options?.contextLines ?? DEFAULT_READ_CONTEXT_LINES,
      0,
      MAX_READ_CONTEXT_LINES,
      'read contextLines',
    )
    const caseSensitive = options?.caseSensitive === true
    const ansi = options?.ansi === true
    const hasHistoryQuery = offset > 0 || grep !== undefined

    const runtime = this.getDetailedRuntime()
    const node = this.#provider.getNodeInfo(this.#session.nodeId)

    const paginateLive = (lines: readonly string[], matchCount?: number): TerminalReadResult => {
      const totalLines = lines.length
      const end = Math.max(0, totalLines - offset)
      const start = Math.max(0, end - requestedLines)
      const slice = lines.slice(start, end)
      return {
        id: this.#session.id,
        content: slice.join('\n'),
        lines: slice.length,
        truncated: start > 0 || offset > 0,
        source: 'live_tmux',
        processState: this.getDetailedRuntime().processState,
        generation: this.#session.generation,
        offset,
        totalLines,
        hasMore: start > 0,
        alternateScreen: this.#alternateOn,
        ...(matchCount !== undefined ? { matchCount } : {}),
      }
    }

    if (node?.online && this.#pipe !== undefined) {
      const target = this.#paneTarget()
      try {
        const metaRes = await this.#sendControlCommand(this.#adapter.buildControlHydrationQueryCommand(target))
        const meta = parseHydrationQueryOutput(metaRes.lines[0] ?? '')
        if (meta !== undefined) {
          if (meta.paneId.length > 0) this.#paneId = meta.paneId
          if (meta.panePid !== undefined) this.#setPanePid(meta.panePid)
          this.#alternateOn = meta.alternateOn
          this.#cols = meta.cols
          this.#rows = meta.rows
        }

        const res = await this.#sendControlCommand(
          this.#adapter.buildControlCapturePaneCommand(target, { ansi, startLine: '-', endLine: '-' }),
        )
        const allLines = [...res.lines]
        while (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop()

        if (grep === undefined) return paginateLive(allLines)

        const needle = caseSensitive ? grep : grep.toLowerCase()
        const matchedIndices: number[] = []
        for (let i = 0; i < allLines.length; i += 1) {
          const rawLine = allLines[i]!
          const scanSource = ansi ? stripAnsiAndControl(rawLine, false) : rawLine
          const bounded = scanSource.length > MAX_LINE_SCAN_CHARS ? scanSource.slice(0, MAX_LINE_SCAN_CHARS) : scanSource
          if ((caseSensitive ? bounded : bounded.toLowerCase()).includes(needle)) {
            matchedIndices.push(i)
          }
        }

        const intervals: Array<[number, number]> = []
        for (const idx of matchedIndices) {
          const lo = Math.max(0, idx - contextLines)
          const hi = Math.min(allLines.length - 1, idx + contextLines)
          const prev = intervals[intervals.length - 1]
          if (prev !== undefined && lo <= prev[1] + 1) prev[1] = Math.max(prev[1], hi)
          else intervals.push([lo, hi])
        }

        const excerptLines: string[] = []
        for (let h = 0; h < intervals.length; h += 1) {
          if (h > 0) excerptLines.push('---')
          const [lo, hi] = intervals[h]!
          for (let idx = lo; idx <= hi; idx += 1) excerptLines.push(`L${idx + 1}: ${allLines[idx]!}`)
        }
        return paginateLive(excerptLines, matchedIndices.length)
      } catch {
        if (hasHistoryQuery) {
          throw new HelmxError(
            'node_offline',
            `Terminal '${this.#session.id}' lost live tmux connection; history pagination and grep require an online attached terminal`,
            409,
            { id: this.#session.id, nodeId: this.#session.nodeId },
          )
        }
      }
    }

    if (hasHistoryQuery) {
      throw new HelmxError(
        'node_offline',
        `Terminal '${this.#session.id}' is offline or detached; history pagination (offset=${offset}) and grep require live tmux`,
        409,
        { id: this.#session.id, nodeId: this.#session.nodeId },
      )
    }

    const cached = this.#ringBuffer.getText(requestedLines)
    return {
      id: this.#session.id,
      content: cached.content,
      lines: cached.lines,
      truncated: cached.truncated,
      source: 'cached_tail',
      processState: runtime.processState,
      generation: this.#session.generation,
      offset: 0,
      totalLines: this.#ringBuffer.lineCount,
      hasMore: cached.truncated,
      alternateScreen: false,
    }
  }

  /** Send literal UTF-8 text, allowlisted named keys, and/or controlled multi-step sequences. */
  async sendInput(input: {
    text?: string | Uint8Array
    enter?: boolean
    keys?: readonly string[]
    bracketedPaste?: TerminalBracketedPasteMode
    enterDelayMs?: number
    steps?: readonly TerminalSendStep[]
    humanInteraction?: boolean
    signal?: AbortSignal
  }): Promise<void> {
    if (this.#pendingInputs >= MAX_PENDING_TERMINAL_INPUTS) {
      throw new HelmxError(
        'terminal_input_queue_full',
        `Terminal '${this.#session.id}' input queue is full`,
        429,
        { id: this.#session.id, maxPendingInputs: MAX_PENDING_TERMINAL_INPUTS },
      )
    }
    this.#pendingInputs += 1
    const run = this.#inputTail.then(() => this.#sendInputNow(input))
    this.#inputTail = run.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      this.#pendingInputs -= 1
    })
    return run
  }

  async #ensurePipeAttachedForSend(): Promise<void> {
    if (this.#pipe !== undefined) return
    if (!this.#provider.getNodeInfo(this.#session.nodeId)?.online) {
      throw new HelmxError('node_offline', `Node '${this.#session.nodeId}' is offline`, 409, {
        nodeId: this.#session.nodeId,
      })
    }
    await this.attach()
    if (this.#pipe === undefined) {
      throw new HelmxError('terminal_not_attached', `Terminal '${this.#session.id}' is not attached to tmux`, 409)
    }
  }

  #encodeNamedKeyInput(target: string, key: string): string {
    return key === 'C-c'
      ? this.#adapter.buildControlInterruptCommand(target)
      : this.#adapter.buildControlSendNamedKeyCommand(target, key)
  }

  #encodeLiteralInput(
    raw: string | Uint8Array,
    maxBytes: number,
    target: string,
    bpMode: TerminalBracketedPasteMode,
  ): { commands: string[]; usedBracketedPaste: boolean; interrupt: boolean } {
    const rawBytes = typeof raw === 'string' ? utf8Encoder.encode(raw) : raw
    if (rawBytes.length > maxBytes) {
      throw new HelmxError('validation_error', `Input text exceeds maximum limit of ${maxBytes} bytes`, 400)
    }
    const usedBracketedPaste =
      typeof raw === 'string' &&
      (bpMode === true || (bpMode === 'auto' && raw.includes('\n') && this.isKnownTuiOrAgentSession()))
    if (
      !usedBracketedPaste &&
      rawBytes.length === 1 &&
      rawBytes[0] === 0x03 &&
      this.#adapter.kind === 'psmux'
    ) {
      return {
        commands: [this.#adapter.buildControlInterruptCommand(target)],
        usedBracketedPaste: false,
        interrupt: true,
      }
    }
    const bytes = usedBracketedPaste ? utf8Encoder.encode(wrapBracketedPaste(raw)) : rawBytes
    return {
      commands: this.#adapter.buildControlSendLiteralCommands(
        target,
        bytes,
        this.#capabilities.supportsSendKeysHexUtf8,
      ),
      usedBracketedPaste,
      interrupt: false,
    }
  }

  #recordInputSubmission(
    input: {
      text?: string | Uint8Array
      enter?: boolean
      keys?: readonly string[]
      steps?: readonly TerminalSendStep[]
      humanInteraction?: boolean
    },
    steps: readonly TerminalSendStep[],
  ): boolean {
    const textHasEnter =
      input.text !== undefined &&
      (typeof input.text === 'string'
        ? input.text.includes('\r') || input.text.includes('\n')
        : input.text.includes(0x0d) || input.text.includes(0x0a))
    const submitted =
      input.enter === true ||
      input.keys?.includes('Enter') === true ||
      textHasEnter ||
      steps.some((s) => s.key === 'Enter' || (s.text !== undefined && (s.text.includes('\r') || s.text.includes('\n'))))
    if (isPassiveTerminalInput(input)) return submitted
    if (input.humanInteraction) this.#lastHumanInteractionAt = this.#now()
    if (submitted) {
      this.#baselineCaptureSeq += 1
      if (this.#stateMachine.isBackgroundWorkActive() && this.#lastObservedDescendantPids !== undefined) {
        this.#baselineDescendantPids = new Set(this.#lastObservedDescendantPids)
      }
      if (this.#stateMachine.activeAgentKind === null) this.#pendingShellBgCheck = true
    }
    this.#stateMachine.onUserInput({ submitted })
    return submitted
  }

  async #sendInputNow(input: {
    text?: string | Uint8Array
    enter?: boolean
    keys?: readonly string[]
    bracketedPaste?: TerminalBracketedPasteMode
    enterDelayMs?: number
    steps?: readonly TerminalSendStep[]
    humanInteraction?: boolean
    signal?: AbortSignal
  }): Promise<void> {
    const linked = linkAbortSignals([input.signal, this.#disposeController.signal])
    const assertNotAborted = (): void => {
      if (linked.signal.aborted || this.#disposed) throw new HelmxError('aborted', 'Terminal send aborted', 499)
    }
    const sleepOrAbort = async (ms: number): Promise<void> => {
      if (ms <= 0) return
      const completed = await abortableSleep(ms, linked.signal)
      if (!completed || this.#disposed) throw new HelmxError('aborted', 'Terminal send aborted', 499)
    }
    const sendInputCommand = async (cmd: string): Promise<void> => {
      assertNotAborted()
      await this.#awaitNamedKeySettle(linked.signal)
      await this.#sendControlCommand(cmd)
    }
    const sendNamedKeyCommand = async (cmd: string): Promise<void> => {
      await sendInputCommand(cmd)
      this.#armNamedKeySettle()
    }
    const sendEncodedLiteral = async (encoded: { commands: string[]; interrupt: boolean }): Promise<void> => {
      if (encoded.interrupt) return sendNamedKeyCommand(encoded.commands[0]!)
      for (const cmd of encoded.commands) await sendInputCommand(cmd)
    }

    try {
      assertNotAborted()
      if (this.#pipe === undefined) await this.#ensurePipeAttachedForSend()
      assertNotAborted()

      const target = this.#paneTarget()
      const bpMode: TerminalBracketedPasteMode =
        input.bracketedPaste ?? (input.humanInteraction === true ? false : 'auto')
      const encodedText =
        input.text !== undefined ? this.#encodeLiteralInput(input.text, MAX_SEND_TEXT_BYTES, target, bpMode) : undefined
      const keyCommands = (input.keys ?? []).map((k) => this.#encodeNamedKeyInput(target, k))
      const steps = input.steps ?? []
      if ((encodedText?.commands.length ?? 0) === 0 && input.enter !== true && keyCommands.length === 0 && steps.length === 0) {
        return
      }

      const submitted = this.#recordInputSubmission(input, steps)
      if (encodedText !== undefined) await sendEncodedLiteral(encodedText)
      if (input.enter === true) {
        const isMultiLineText = typeof input.text === 'string' && input.text.includes('\n')
        const effectiveEnterDelayMs =
          input.enterDelayMs ??
          ((encodedText?.usedBracketedPaste || isMultiLineText) ? DEFAULT_BRACKETED_ENTER_DELAY_MS : 0)
        await sleepOrAbort(effectiveEnterDelayMs)
        assertNotAborted()
        await sendNamedKeyCommand(this.#adapter.buildControlSendNamedKeyCommand(target, 'Enter'))
      }
      for (const cmd of keyCommands) await sendNamedKeyCommand(cmd)
      for (const step of steps) {
        assertNotAborted()
        if (step.text !== undefined && step.text.length > 0) {
          await sendEncodedLiteral(this.#encodeLiteralInput(step.text, MAX_SEND_STEP_TEXT_BYTES, target, bpMode))
        }
        if (step.key !== undefined) await sendNamedKeyCommand(this.#encodeNamedKeyInput(target, step.key))
        if (step.delayMs !== undefined && step.delayMs > 0) await sleepOrAbort(step.delayMs)
      }
      if (submitted) this.#scheduleSendFastRecheck()
    } finally {
      linked.cleanup()
    }
  }

  /** Schedule an `80ms` debounced `refresh-client -C` resize (`window-size latest`). */
  scheduleResize(cols: number, rows: number): void {
    this.#pendingResize = { cols: clampCols(cols), rows: clampRows(rows) }
    this.#setTimer('resize', this.#resizeDebounceMs, () => {
      const pending = this.#pendingResize
      this.#pendingResize = undefined
      if (pending === undefined || this.#disposed || this.#pipe === undefined) return
      this.#cols = pending.cols
      this.#rows = pending.rows
      void this.#sendControlCommand(this.#adapter.buildControlResizeCommand(pending.cols, pending.rows)).catch(
        () => undefined,
      )
    })
  }

  /** Trigger a lossless redraw (`SIGWINCH`, plus `SIGCONT` for direct non-shell roots) and re-hydrate client(s). */
  async triggerRedraw(client?: ClientAttachment): Promise<void> {
    if (this.#pipe === undefined) return
    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (
      this.#hasDirectNonShellRoot &&
      this.#panePid !== undefined &&
      node?.online &&
      node.platform !== 'win32'
    ) {
      // Direct-command panes have no parent job-control shell (orphaned pgrp), so SIGTSTP leaves
      // TUIs waiting forever for SIGCONT; sending SIGCONT wakes them cleanly without losing state.
      await this.#provider
        .exec(this.#session.nodeId, 'kill', ['-CONT', String(this.#panePid)], {
          timeoutMs: 3_000,
          detachable: true,
        })
        .catch(() => undefined)
      if (this.#disposed || this.#pipe === undefined) return
    }
    const cols = this.#cols
    const rows = this.#rows
    if (cols > 11) {
      await this.#sendControlCommand(this.#adapter.buildControlResizeCommand(cols - 1, rows)).catch(() => undefined)
    }
    await this.#sendControlCommand(this.#adapter.buildControlResizeCommand(cols, rows)).catch(() => undefined)
    if (client !== undefined && !client.closed) this.#beginClientHydration(client)
    else this.#rehydrateAllClients()
  }

  /** Authoritative server-side clear (safe in alternateScreen). */
  async clearScreen(): Promise<{ clearedHistory: boolean; alternateScreen: boolean }> {
    if (this.#pipe === undefined) {
      throw new HelmxError(
        'node_offline',
        `Terminal '${this.#session.id}' control pipe is detached or node '${this.#session.nodeId}' is offline`,
        409,
        { id: this.#session.id, nodeId: this.#session.nodeId },
      )
    }
    await this.refreshMetadata().catch(() => undefined)
    if (this.#alternateOn) {
      await this.triggerRedraw()
      return { clearedHistory: false, alternateScreen: true }
    }
    const target = this.#paneTarget()
    if (this.#stateMachine.snapshot.processState !== 'exited') {
      await this.#sendControlCommand(this.#adapter.buildControlSendNamedKeyCommand(target, 'C-l')).catch(
        () => undefined,
      )
    }
    if (this.#adapter.clearHistoryMode === 'exec') {
      await this.#refreshRuntimeContextIfNeeded()
      const execEnv = this.#adapter.buildExecEnv(this.#runtimeContext)
      const clearRes = await this.#provider.exec(
        this.#session.nodeId,
        this.#runtimeContext.binaryPath,
        this.#adapter.buildClearHistoryArgs(
          this.#runtimeContext,
          this.#session.ownerId,
          this.#session.tmuxSessionName,
        ),
        {
          cwd: this.#runtimeContext.dataDir ?? this.#session.cwd,
          ...(Object.keys(execEnv.env).length > 0 ? { env: execEnv.env } : {}),
          ...(execEnv.unsetEnv.length > 0 ? { unsetEnv: execEnv.unsetEnv } : {}),
          timeoutMs: 10_000,
        },
      )
      if (clearRes.exitCode !== 0) {
        throw new HelmxError(
          'terminal_clear_failed',
          `Failed to clear terminal history on node '${this.#session.nodeId}': ${clearRes.stderr.trim() || `exit ${clearRes.exitCode}`}`,
          500,
          { id: this.#session.id, nodeId: this.#session.nodeId },
        )
      }
    } else {
      await this.#sendControlCommand(this.#adapter.buildControlClearHistoryCommand(target))
    }
    this.#ringBuffer.clear()
    this.#rehydrateAllClients()
    return { clearedHistory: true, alternateScreen: false }
  }

  #handleTmuxOutput(data: Uint8Array): void {
    if (data.length === 0) return
    const seq = ++this.#seq

    const completedLines = this.#ringBuffer.append(data)
    this.#stateMachine.onOutputBytes(data)
    if (this.#outputListeners.size > 0 && completedLines.length > 0) {
      this.#notifyOutputListeners(completedLines)
    }
    this.#scheduleThrottledScreenInspect()

    for (const client of this.#clients.values()) {
      if (client.closed || client.phase === 'desynced') continue
      if (client.phase === 'hydrating') {
        if (client.hydrationQueueBytes + data.length > MAX_HYDRATION_QUEUE_BYTES) {
          this.#markClientDesynced(client, 'hydration_queue_overflow')
        } else {
          client.hydrationQueue.push({ seq, bytes: data })
          client.hydrationQueueBytes += data.length
        }
        continue
      }
      if (client.conn.bufferedAmount() > MAX_CLIENT_BUFFERED_BYTES) {
        this.#markClientDesynced(client, 'client_backpressure')
        continue
      }
      try {
        client.conn.send(data)
      } catch {
        this.#markClientDesynced(client, 'send_failed')
      }
    }
  }

  #beginClientHydration(client: ClientAttachment): void {
    if (client.closed || this.#pipe === undefined) return
    this.#clearClientRehydrateTimer(client)
    client.phase = 'hydrating'
    client.hydrationQueue = []
    client.hydrationQueueBytes = 0
    this.#sendJsonToClient(client, { type: 'status', phase: 'hydrating' })

    const target = this.#paneTarget()
    void (async () => {
      try {
        // Resize tmux before capture-pane ONLY for focused (or sole) client.
        if (
          client.cols !== undefined &&
          client.rows !== undefined &&
          (client.focused || this.#focusedClientCount() === 0)
        ) {
          const targetCols = clampCols(client.cols)
          const targetRows = clampRows(client.rows)
          if (targetCols !== this.#cols || targetRows !== this.#rows) {
            this.#clearTimer('resize')
            this.#pendingResize = undefined
            await this.#sendControlCommand(this.#adapter.buildControlResizeCommand(targetCols, targetRows))
            if (client.closed || client.phase !== 'hydrating') return
            this.#cols = targetCols
            this.#rows = targetRows
          }
        }

        const metaRes = await this.#sendControlCommand(this.#adapter.buildControlHydrationQueryCommand(target))
        if (client.closed || client.phase !== 'hydrating') return
        const meta = parseHydrationQueryOutput(metaRes.lines[0] ?? '')
        if (meta?.paneId && meta.paneId.length > 0) this.#paneId = meta.paneId
        if (meta?.panePid !== undefined) this.#setPanePid(meta.panePid)
        const alternateOn = meta?.alternateOn ?? false
        const cols = meta?.cols ?? this.#cols
        const rows = meta?.rows ?? this.#rows
        const cursorX = meta?.cursorX ?? 0
        const cursorY = meta?.cursorY ?? 0
        const cursorVisible = meta?.cursorVisible ?? true

        this.#alternateOn = alternateOn
        this.#cols = cols
        this.#rows = rows
        if (meta !== undefined) {
          this.#stateMachine.onTmuxMetadata({
            foregroundCommand: meta.foregroundCommand,
            paneTitle: meta.paneTitle,
            paneDead: meta.paneDead,
            exitCode: meta.exitCode,
            hookStateRaw: meta.hookStateRaw,
          })
        }

        let snapshotSeq = this.#seq
        const captureRes = await this.#sendControlCommand(
          this.#adapter.buildControlCapturePaneCommand(target, {
            ansi: true,
            startLine: alternateOn ? undefined : -2000,
          }),
          () => { snapshotSeq = this.#seq },
        )
        if (client.closed || client.phase !== 'hydrating') return

        const snapshotLines = boundLinesToByteBudget(captureRes.lines, MAX_HYDRATION_SNAPSHOT_BYTES)
        const snapshotBytes = utf8Encoder.encode(
          buildHydrationSnapshotPayload({ lines: snapshotLines, rows, alternateOn, cursorX, cursorY, cursorVisible }),
        )

        if (this.#ringBuffer.byteLength === 0 && snapshotLines.length > 0) {
          const firstNonBlank = snapshotLines.findIndex((l) => stripAnsiAndControl(l, false).trim() !== '')
          if (firstNonBlank !== -1) {
            this.#ringBuffer.replaceFromSnapshot(snapshotLines.slice(firstNonBlank).join('\n'))
          }
        }

        if (client.conn.bufferedAmount() + snapshotBytes.length > MAX_CLIENT_BUFFERED_BYTES) {
          this.#markClientDesynced(client, 'client_backpressure')
          return
        }

        this.#sendJsonToClient(client, {
          type: 'reset',
          seq: snapshotSeq,
          cols,
          rows,
          alternateOn,
          cursorX,
          cursorY,
          cursorVisible,
        })
        if (snapshotBytes.length > 0) client.conn.send(snapshotBytes)

        const queued = client.hydrationQueue
        client.hydrationQueue = []
        client.hydrationQueueBytes = 0
        for (const item of queued) {
          if (item.seq <= snapshotSeq) continue
          if (client.conn.bufferedAmount() > MAX_CLIENT_BUFFERED_BYTES) {
            this.#markClientDesynced(client, 'client_backpressure')
            return
          }
          client.conn.send(item.bytes)
        }

        client.phase = 'live'
        this.#sendJsonToClient(client, { type: 'seq', seq: this.#seq, sync: true })
        this.#sendJsonToClient(client, { type: 'status', phase: 'ready' })
        this.#sendJsonToClient(client, { type: 'runtime', detail: this.getDetailedRuntime() })
      } catch {
        if (!client.closed && this.#pipe !== undefined) {
          this.#markClientDesynced(client, 'hydration_failed')
        }
      }
    })()
  }

  #markClientDesynced(client: ClientAttachment, reason: string): void {
    if (client.closed) return
    client.phase = 'desynced'
    client.hydrationQueue = []
    client.hydrationQueueBytes = 0
    this.#sendJsonToClient(client, { type: 'desynced', reason, seq: this.#seq })
    if (client.rehydrateTimer !== undefined) return
    client.rehydrateTimer = setTimeout(() => {
      client.rehydrateTimer = undefined
      if (client.closed || this.#disposed || this.#pipe === undefined) return
      if (client.conn.bufferedAmount() > MAX_CLIENT_BUFFERED_BYTES) {
        this.#markClientDesynced(client, 'client_backpressure')
        return
      }
      this.#beginClientHydration(client)
    }, REHYDRATE_DEBOUNCE_MS)
    client.rehydrateTimer.unref?.()
  }

  #handleClientMessage(client: ClientAttachment, raw: string | Uint8Array): void {
    if (client.closed) return
    if (raw instanceof Uint8Array) {
      void this.sendInput({ text: raw, bracketedPaste: false, humanInteraction: true }).catch(() => undefined)
      return
    }
    let msg: TerminalClientControlMessage
    try {
      msg = JSON.parse(raw) as TerminalClientControlMessage
    } catch {
      return
    }
    if (msg === null || typeof msg !== 'object') return

    switch (msg.type) {
      case 'data':
        if (typeof msg.data === 'string') {
          void this.sendInput({ text: msg.data, bracketedPaste: false, humanInteraction: true }).catch(() => undefined)
        }
        break
      case 'keys':
        if (
          Array.isArray(msg.keys) &&
          msg.keys.length > 0 &&
          msg.keys.length <= MAX_SEND_KEYS &&
          msg.keys.every((k): k is string => typeof k === 'string' && isAllowedNamedKey(k))
        ) {
          void this.sendInput({ keys: msg.keys, humanInteraction: true }).catch(() => undefined)
        }
        break
      case 'resize':
        if (typeof msg.cols === 'number' && typeof msg.rows === 'number') {
          client.cols = msg.cols
          client.rows = msg.rows
          if (client.focused) this.scheduleResize(msg.cols, msg.rows)
        }
        break
      case 'focus':
        if (typeof msg.focused === 'boolean') {
          client.focused = msg.focused
          this.#syncFocusedCount()
          if (
            msg.focused &&
            client.cols !== undefined &&
            client.rows !== undefined &&
            (client.cols !== this.#cols || client.rows !== this.#rows)
          ) {
            this.scheduleResize(client.cols, client.rows)
          }
        }
        break
      case 'redraw':
        void this.triggerRedraw(client).catch(() => undefined)
        break
      case 'resync':
        this.#beginClientHydration(client)
        break
      case 'reconnect':
        if (this.#pipe === undefined) void this.attach().catch(() => undefined)
        break
      case 'ping':
        this.#sendJsonToClient(client, { type: 'pong' })
        break
    }
  }

  #paneTarget(): string {
    return this.#paneId ?? this.#session.tmuxSessionName
  }

  #rehydrateAllClients(): void {
    for (const client of this.#clients.values()) this.#beginClientHydration(client)
  }

  #syncFocusedCount(): void {
    this.#stateMachine.setFocusedClients(this.#focusedClientCount())
  }

  #focusedClientCount(): number {
    let focused = 0
    for (const client of this.#clients.values()) {
      if (!client.closed && client.focused) focused += 1
    }
    return focused
  }

  /**
   * Arm the `psmux` named-key settle after a named-key / interrupt command was acknowledged (`%end`).
   * No-op on `tmux` (and when disabled), so the POSIX backend never pays any input latency.
   */
  #armNamedKeySettle(): void {
    if (this.#adapter.kind !== 'psmux' || this.#psmuxNamedKeySettleMs <= 0) return
    this.#namedKeySettleWait = abortableSleep(this.#psmuxNamedKeySettleMs, this.#controlEpoch.signal)
  }

  /**
   * Block until the armed named-key settle elapsed (or the caller aborted); a no-op when none is armed.
   *
   * The latch is cleared ONLY after the settle ran to completion (and only if it is still the same
   * latch): a caller that aborts mid-wait must not un-gate the input queued behind it, which then has
   * to wait out the remaining settle itself.
   */
  async #awaitNamedKeySettle(callerSignal: AbortSignal): Promise<void> {
    const pending = this.#namedKeySettleWait
    if (pending === undefined) return
    // A control-pipe loss resolves the settle early: the next control command decides the outcome
    // (`node_pipe_closed`, or success after a reconnect on a fresh pipe with nothing buffered).
    // `undefined` means the wait did not run to completion (caller aborted): leave the latch in place.
    const elapsed = await raceAbort(pending, callerSignal)
    if (elapsed !== undefined && this.#namedKeySettleWait === pending) this.#namedKeySettleWait = undefined
    if (callerSignal.aborted || this.#disposed) {
      throw new HelmxError('aborted', 'Terminal send aborted', 499)
    }
  }

  /** Release the current control epoch (and with it any pending settle timer); the next pipe gets a fresh one. */
  #releaseControlEpoch(): void {
    this.#namedKeySettleWait = undefined
    this.#controlEpoch.abort()
    this.#controlEpoch = new AbortController()
  }

  #sendControlCommand(commandLine: string, onSettledSync?: () => void): Promise<TmuxCommandResult> {
    const pipe = this.#pipe
    const parser = this.#parser
    if (pipe === undefined || parser === undefined) {
      return Promise.reject(new HelmxError('node_pipe_closed', 'terminal control pipe is not connected', 503))
    }
    const rawPromise = parser.enqueueCommand(onSettledSync)
    try {
      pipe.stdin.write(`${commandLine}\n`)
    } catch (err) {
      const wrapped = new HelmxError(
        'node_pipe_closed',
        `Failed to write control command: ${errorMessageOf(err)}`,
        503,
      )
      parser.failPendingCommands(wrapped)
      return Promise.reject(wrapped)
    }

    const timeoutMs = this.#controlCommandTimeoutMs
    return new Promise<TmuxCommandResult>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        const err = new HelmxError(
          'terminal_control_timeout',
          `Terminal control command timed out after ${timeoutMs}ms`,
          504,
          { id: this.#session.id, nodeId: this.#session.nodeId, timeoutMs },
        )
        reject(err)
        if (this.#pipe === pipe && !this.#disposed) {
          this.detach()
          if (this.#session.desiredState !== 'closing') {
            this.#scheduleReconnect()
          }
        }
      }, timeoutMs)
      timer.unref?.()

      rawPromise.then(
        (result) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(result)
        },
        (err) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(err)
        },
      )
    })
  }

  #writeRawToClient(client: ClientAttachment, payload: string): void {
    if (client.closed) return
    try {
      client.conn.send(payload)
    } catch {
      // Ignore send errors on closing sockets.
    }
  }

  #sendJsonToClient(client: ClientAttachment, msg: TerminalServerControlMessage): void {
    this.#writeRawToClient(client, JSON.stringify(msg))
  }

  #broadcastControl(msg: TerminalServerControlMessage): void {
    if (this.#clients.size === 0) return
    const encoded = JSON.stringify(msg)
    for (const client of this.#clients.values()) this.#writeRawToClient(client, encoded)
  }

  #broadcastRuntime(): void {
    if (this.#clients.size > 0) {
      this.#broadcastControl({ type: 'runtime', detail: this.getDetailedRuntime() })
    }
  }

  #notifyWaiters(): void {
    for (const listener of [...this.#stateListeners]) listener()
  }

  #notifyOutputListeners(lines: readonly string[]): void {
    if (lines.length === 0 || this.#outputListeners.size === 0) return
    for (const listener of [...this.#outputListeners]) listener(lines)
  }

  #setTimer(slot: ActorTimerSlot, delayMs: number, fn: () => void): void {
    this.#clearTimer(slot)
    const timer = setTimeout(() => {
      this.#timers.delete(slot)
      fn()
    }, delayMs)
    timer.unref?.()
    this.#timers.set(slot, timer)
  }

  #clearTimer(slot: ActorTimerSlot): void {
    const timer = this.#timers.get(slot)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.#timers.delete(slot)
    }
  }

  #clearInspectTimers(): void {
    this.#outputDirtyForInspect = false
    for (const slot of ['inspectThrottle', 'inspectSettle', 'pendingIdle', 'bgWatch', 'sendRecheck'] as const) {
      this.#clearTimer(slot)
    }
    this.#bgCheckSeq += 1
    this.#baselineCaptureSeq += 1
    this.#bgCheckInFlight = false
    this.#pendingShellBgCheck = false
  }

  #schedulePendingIdleRecheck(): void {
    if (this.#disposed || this.#pipe === undefined) return
    if (!this.#stateMachine.isPendingIdleActive()) {
      this.#clearTimer('pendingIdle')
      return
    }
    if (this.#timers.has('pendingIdle')) return
    this.#setTimer('pendingIdle', this.#pendingIdleRecheckMs, () => {
      if (this.#disposed || this.#pipe === undefined || !this.#stateMachine.isPendingIdleActive()) return
      if (this.#shouldInspectScreen()) void this.#inspectScreen().catch(() => undefined)
    })
  }

  #shouldInspectScreen(): boolean {
    if (this.#disposed || this.#pipe === undefined) return false
    if (this.#stateMachine.snapshot.processState !== 'running') return false
    if (this.#stateMachine.isHeuristicAgentActive()) return true
    const fg = this.#stateMachine.snapshot.foregroundCommand
    return fg !== undefined && fg.trim().length > 0 && !isInteractiveShellCommand(fg)
  }

  #scheduleThrottledScreenInspect(): void {
    const canInspect = this.#shouldInspectScreen()
    const needsMetadataSettleFallback =
      !this.#capabilities.supportsSubscription &&
      !this.#disposed &&
      this.#pipe !== undefined &&
      this.#stateMachine.snapshot.processState === 'running'
    if (!canInspect && !needsMetadataSettleFallback) return

    if (canInspect) {
      this.#outputDirtyForInspect = true
      if (!this.#timers.has('inspectThrottle') && !this.#screenInspectInFlight) {
        const elapsed = this.#now() - this.#lastScreenInspectAt
        const delay = elapsed >= SCREEN_INSPECT_THROTTLE_MS ? 20 : SCREEN_INSPECT_THROTTLE_MS - elapsed
        this.#setTimer('inspectThrottle', delay, () => {
          if (this.#outputDirtyForInspect && this.#shouldInspectScreen()) {
            void this.#inspectScreen().catch(() => undefined)
          }
        })
      }
    }

    this.#setTimer('inspectSettle', SCREEN_INSPECT_SETTLE_MS, () => {
      if (this.#disposed || this.#pipe === undefined) return
      if (!this.#capabilities.supportsSubscription) {
        void this.refreshMetadata().catch(() => undefined)
      } else if (this.#shouldInspectScreen()) {
        void this.#inspectScreen().catch(() => undefined)
      }
    })
  }

  #scheduleSendFastRecheck(): void {
    if (this.#disposed || this.#pipe === undefined) return
    this.#setTimer('sendRecheck', SEND_FAST_RECHECK_MS, () => {
      if (!this.#disposed && this.#pipe !== undefined) {
        void this.refreshMetadata().catch(() => undefined)
      }
    })
  }

  async #inspectScreen(): Promise<void> {
    if (this.#disposed || this.#pipe === undefined || this.#screenInspectInFlight) return
    if (this.#stateMachine.snapshot.processState !== 'running') return
    this.#screenInspectInFlight = true
    this.#outputDirtyForInspect = false
    this.#lastScreenInspectAt = this.#now()
    try {
      const res = await this.#sendControlCommand(
        this.#adapter.buildControlCapturePaneCommand(this.#paneTarget(), { ansi: false }),
      )
      if (!this.#disposed) {
        this.#stateMachine.onScreenCapture(res.lines)
        this.#notifyOutputListeners(res.lines)
      }
    } finally {
      this.#screenInspectInFlight = false
      if (!this.#disposed && this.#stateMachine.isPendingIdleActive()) {
        this.#schedulePendingIdleRecheck()
      } else {
        this.#clearTimer('pendingIdle')
      }
    }
  }

  #handleForegroundTransition(nextFg: string): void {
    const trimmed = nextFg.trim()
    if (trimmed.length === 0 || isInteractiveShellCommand(trimmed)) {
      this.#lastProbedForeground = undefined
      this.#runtimeProbeSeq += 1
      if (this.#stateMachine.activeAgentKind === null) {
        if (this.#baselineDescendantPids !== undefined) {
          void this.#runBgProcessCheck('shell')
        } else if (
          this.#stateMachine.snapshot.processState === 'running' &&
          this.#stateMachine.snapshot.agentSignal.kind === 'idle_hint' &&
          !this.#stateMachine.isInSendGrace() &&
          !this.#pendingShellBgCheck
        ) {
          this.#baselineDirty = false
          void this.#refreshProcessBaseline()
        }
      } else {
        this.#baselineDirty = true
      }
      return
    }
    if (this.#stateMachine.isHeuristicAgentActive()) {
      this.#baselineDirty = true
      if (this.#stateMachine.snapshot.agentSignal.kind !== 'working' && !this.#stateMachine.isBackgroundWorkActive()) {
        void this.#refreshProcessBaseline({ allowDuringSendGrace: true })
      }
      void this.#inspectScreen().catch(() => undefined)
      return
    }
    if (this.#lastProbedForeground === trimmed) return
    this.#lastProbedForeground = trimmed
    void this.#probeRuntimeAgent(++this.#runtimeProbeSeq, trimmed)
  }

  #setPanePid(pid: number): void {
    if (this.#panePid === pid) return
    this.#panePid = pid
    this.#baselineDescendantPids = undefined
    this.#lastObservedDescendantPids = undefined
    this.#baselineDirty = true
    if (
      this.#stateMachine.snapshot.processState === 'running' &&
      this.#stateMachine.snapshot.agentSignal.kind !== 'working' &&
      !this.#stateMachine.isBackgroundWorkActive() &&
      !this.#stateMachine.isInSendGrace()
    ) {
      this.#baselineDirty = false
      void this.#refreshProcessBaseline()
    }
  }

  async #queryDescendantPids(): Promise<Set<number> | null> {
    const pid = this.#panePid
    if (this.#disposed || pid === undefined) return null
    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (!node?.online || node.platform === 'win32') return null
    try {
      const res = await this.#provider.exec(this.#session.nodeId, 'ps', ['-eo', 'pid=,ppid=,stat='], {
        timeoutMs: BG_PROCESS_PROBE_TIMEOUT_MS,
        detachable: true,
      })
      return res.exitCode === 0 ? parseDescendantProcessPids(res.stdout, pid) : null
    } catch {
      return null
    }
  }

  async #refreshProcessBaseline(options?: { allowDuringSendGrace?: boolean }): Promise<void> {
    const allowDuringSendGrace = options?.allowDuringSendGrace === true
    const canCapture = (): boolean => {
      const snap = this.#stateMachine.snapshot
      return (
        snap.processState === 'running' &&
        snap.agentSignal.kind !== 'working' &&
        !this.#stateMachine.isBackgroundWorkActive() &&
        (allowDuringSendGrace || !this.#stateMachine.isInSendGrace())
      )
    }
    if (this.#disposed || this.#panePid === undefined || !canCapture()) return
    const seq = ++this.#baselineCaptureSeq
    const pids = await this.#queryDescendantPids()
    if (this.#disposed || seq !== this.#baselineCaptureSeq || pids === null || !canCapture()) return
    this.#baselineDescendantPids = pids
    this.#lastObservedDescendantPids = new Set(pids)
  }

  async #runBgProcessCheck(mode: 'pending_idle' | 'shell'): Promise<void> {
    if (
      this.#disposed ||
      this.#panePid === undefined ||
      this.#baselineDescendantPids === undefined ||
      this.#bgCheckInFlight ||
      this.#stateMachine.isBackgroundWorkActive() ||
      (mode === 'shell' && this.#stateMachine.activeAgentKind !== null)
    ) {
      return
    }
    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (!node?.online || node.platform === 'win32') return

    this.#bgCheckInFlight = true
    const seq = ++this.#bgCheckSeq
    if (mode === 'pending_idle') this.#stateMachine.setIdleVerificationPending(true)
    try {
      const current = await this.#queryDescendantPids()
      if (this.#disposed || seq !== this.#bgCheckSeq || current === null) return
      this.#lastObservedDescendantPids = new Set(current)
      if (findEphemeralDescendantPids(current, this.#baselineDescendantPids).length > 0) {
        this.#stateMachine.setBackgroundWorkActive(true)
        this.#scheduleBgProcessWatch()
      }
    } finally {
      this.#bgCheckInFlight = false
      if (mode === 'pending_idle' && !this.#disposed && seq === this.#bgCheckSeq) {
        this.#stateMachine.setIdleVerificationPending(false)
      }
    }
  }

  #scheduleBgProcessWatch(): void {
    if (this.#disposed || this.#pipe === undefined) return
    if (!this.#stateMachine.isBackgroundWorkActive()) {
      this.#clearTimer('bgWatch')
      return
    }
    if (this.#timers.has('bgWatch')) return
    this.#setTimer('bgWatch', this.#bgWatchIntervalMs, () => {
      void this.#pollBgProcessesOnce()
    })
  }

  async #pollBgProcessesOnce(): Promise<void> {
    if (
      this.#disposed ||
      this.#pipe === undefined ||
      !this.#stateMachine.isBackgroundWorkActive() ||
      this.#stateMachine.snapshot.processState !== 'running'
    ) {
      return
    }
    const seq = ++this.#bgCheckSeq
    const current = await this.#queryDescendantPids()
    if (this.#disposed || seq !== this.#bgCheckSeq || !this.#stateMachine.isBackgroundWorkActive()) return
    if (current === null) {
      this.#stateMachine.setBackgroundWorkActive(false)
      return
    }
    this.#lastObservedDescendantPids = new Set(current)
    const ephemeral = findEphemeralDescendantPids(current, this.#baselineDescendantPids ?? new Set<number>())
    if (ephemeral.length > 0) this.#scheduleBgProcessWatch()
    else this.#stateMachine.setBackgroundWorkActive(false)
  }

  async #probeRuntimeAgent(seq: number, expectedFg: string): Promise<void> {
    if (this.#disposed || this.#pipe === undefined) return
    const pid = this.#panePid
    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (pid !== undefined && node?.online && node.platform !== 'win32') {
      try {
        const res = await this.#provider.exec(
          this.#session.nodeId,
          'ps',
          ['-eo', 'pid=,ppid=,args='],
          { timeoutMs: 3_000, detachable: true },
        )
        if (this.#disposed || seq !== this.#runtimeProbeSeq) return
        if (this.#stateMachine.snapshot.foregroundCommand?.trim() !== expectedFg) return
        if (res.exitCode === 0 && res.stdout.trim().length > 0) {
          const directInfo = extractDirectChildProcessInfo(res.stdout, pid)
          if (directInfo.processName !== null) {
            this.#stateMachine.setDetectedRuntimeProcess(directInfo.processName)
          }
          const detected = directInfo.detectedAgent
          if (detected !== null) {
            this.#stateMachine.setDetectedRuntimeAgent(detected)
            this.#baselineDirty = true
            if (
              this.#stateMachine.snapshot.agentSignal.kind !== 'working' &&
              !this.#stateMachine.isBackgroundWorkActive()
            ) {
              void this.#refreshProcessBaseline({ allowDuringSendGrace: true })
            }
            await this.#inspectScreen().catch(() => undefined)
            return
          }
        }
      } catch {
        // Fall through cleanly to screen/OSC signature check.
      }
    }
    if (this.#disposed || seq !== this.#runtimeProbeSeq) return
    if (this.#stateMachine.snapshot.foregroundCommand?.trim() !== expectedFg) return
    await this.#inspectScreen().catch(() => undefined)
  }
}
