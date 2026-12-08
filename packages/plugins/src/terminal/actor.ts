/**
 * Hub-side singleton `TerminalActor` and `TerminalManager` for `builtin:terminal`.
 *
 * Built strictly against narrow transport-neutral ports (`TerminalPipeProvider`,
 * `TerminalPipeHandle`, `TerminalChannelClient`, `TerminalDocStore`) matching
 * EnvFabric's `OpenPipeProcessInput`/`PipeProcessHandle` and Kernel's
 * `PluginChannelConnection`/`PluginDocHandle` 1:1.
 *
 * Key invariants:
 * - One `tmux -C` control pipe per active terminal, fanned out in Hub memory
 *   with per-client `512 KiB` WS backpressure isolation;
 * - Honest best-effort hydration (`reset` + `snapshot` + bounded `256 KiB`
 *   queue + `desynced`/`seq`-gap re-hydrate);
 * - `80ms` debounced `window-size latest` resize;
 * - Live `tmux capture-pane` `read` vs offline `cached_tail` fallback;
 * - `requestId` dedup (persisted for `create`, 10m/200-entry LRU for `send`)
 *   and `generation` CAS for `send`/`restart`;
 * - Cancellable `wait` (default 60s, max 300s, `AbortSignal` + plugin stop abort);
 * - Owner-verified `reconcile()` + offline `closing` tombstones;
 * - Deterministic 5-step `stop()` that NEVER kills the node `tmux` server.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { HelmxError, type PluginInUseItem } from '@helmx/protocol'
import { createKeyedQueue, errorMessageOf } from '../shared-helpers.js'
import {
  ACTIVE_INTERACTION_BUSY_WINDOW_MS,
  DEFAULT_BRACKETED_ENTER_DELAY_MS,
  DEFAULT_READ_CONTEXT_LINES,
  DEFAULT_READ_LINES,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_CLIENT_BUFFERED_BYTES,
  MAX_ENTER_DELAY_MS,
  MAX_HYDRATION_QUEUE_BYTES,
  MAX_HYDRATION_SNAPSHOT_BYTES,
  MAX_LINE_SCAN_CHARS,
  MAX_READ_CONTEXT_LINES,
  MAX_READ_GREP_LENGTH,
  MAX_READ_LINES,
  MAX_READ_OFFSET,
  MAX_SEND_KEYS,
  MAX_SEND_STEPS,
  MAX_SEND_STEPS_TOTAL_DELAY_MS,
  MAX_SEND_STEP_TEXT_BYTES,
  BG_PROCESS_PROBE_TIMEOUT_MS,
  BG_PROCESS_WATCH_INTERVAL_MS,
  MAX_SEND_TEXT_BYTES,
  MAX_STEP_DELAY_MS,
  MAX_TERMINALS,
  MAX_WAIT_MATCHED_LINE_LENGTH,
  MAX_WAIT_MATCH_TEXT_LENGTH,
  MAX_WAIT_TIMEOUT_MS,
  PRESET_MODELS_CACHE_TTL_MS,
  PRESET_MODELS_PROBE_TIMEOUT_MS,
  RESIZE_DEBOUNCE_MS,
  SCREEN_INSPECT_SETTLE_MS,
  SCREEN_INSPECT_THROTTLE_MS,
  SEND_DEDUP_MAX_ENTRIES,
  SEND_DEDUP_TTL_MS,
  SEND_FAST_RECHECK_MS,
  TERMINAL_PLUGIN_ID,
  TERMINAL_SCREEN_ID,
  isAllowedNamedKey,
  toPublicSession,
  type NodeTmuxCapabilities,
  type TerminalBracketedPasteMode,
  type TerminalClearResult,
  type TerminalClientControlMessage,
  type TerminalCompletionItem,
  type TerminalDetailedRuntime,
  type TerminalIdentityDoc,
  type TerminalLaunchConfig,
  type TerminalLaunchDoc,
  type TerminalPreset,
  type TerminalPresetModelItem,
  type TerminalPresetModelOption,
  type TerminalPresetModelsResult,
  type TerminalPresetsDoc,
  type TerminalProbeNodeResult,
  type TerminalPruneExitedResult,
  type TerminalPublicPreset,
  type TerminalReadResult,
  type TerminalSendStep,
  type TerminalServerControlMessage,
  type TerminalSession,
  type TerminalSessionsDoc,
  type TerminalStatusStrategy,
  type TerminalSummaryDoc,
  type TerminalViewItem,
  type TerminalWaitMatchedTarget,
  type TerminalWaitResult,
  type TerminalWaitTarget,
} from './contracts.js'
import {
  assertCreateAllowedByScope,
  assertTerminalAccessAllowedByScope,
  deletePresetFromDoc,
  filterTerminalsByScope,
  injectModelFlagArgs,
  mergePresets,
  pruneSessionLaunch,
  savePresetInDoc,
  toPublicPreset,
  validateCommandAndArgs,
  validateEnvMap,
  validateTerminalModel,
  validateTerminalTitle,
  type PresetSaveInput,
  type TerminalScopeGuardContext,
} from './presets.js'
import { TerminalRingBuffer, stripAnsiAndControl } from './ring-buffer.js'
import {
  TerminalStateMachine,
  areTerminalSummariesEqual,
  detectAgentKindFromProcessArgs,
  findEphemeralDescendantPids,
  isInteractiveShellCommand,
  normalizeCommandName,
  parseDescendantProcessPids,
  projectTerminalSummary,
  sanitizeSignalSummary,
  type StateMachineTimers,
  type TerminalPresetPolicy,
} from './state-machine.js'
import {
  buildAttachControlArgs,
  buildControlCapturePaneCommand,
  buildControlClearHistoryCommand,
  buildControlContinuePaneCommand,
  buildControlHydrationQueryCommand,
  buildControlResizeCommand,
  buildControlSendLiteralCommands,
  buildControlSendNamedKeyCommand,
  buildControlSubscriptionCommand,
  buildKillSessionArgs,
  buildListSessionsArgs,
  buildNewSessionArgs,
  buildProbeCommandArgs,
  buildRespawnPaneArgs,
  buildSetOptionArgs,
  clampCols,
  clampRows,
  createUnsupportedWin32Capabilities,
  hasProbeOutputMarker,
  parseHydrationQueryOutput,
  parseListSessionsOutput,
  parseProbeOutput,
  parseSubscriptionMetadata,
  tmuxSocketName,
  wrapBracketedPaste,
} from './tmux-commands.js'
import { TmuxControlParser, type TmuxCommandResult } from './tmux-protocol.js'

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 15_000] as const
const DEFAULT_WAIT_TARGETS: readonly TerminalWaitTarget[] = [
  'needs_attention',
  'idle_hint',
  'exited',
  'offline',
]
const MATCH_TEXT_DEFAULT_WAIT_TARGETS: readonly TerminalWaitTarget[] = ['exited', 'offline']
const SUBSCRIPTION_NAME = 'helmx_meta'
const REHYDRATE_DEBOUNCE_MS = 120
const AGY_MODEL_LINE_REGEX = /^([A-Za-z0-9][A-Za-z0-9._:/@-]{0,127})\t(.+)$/
const PURE_SGR_MOUSE_WHEEL_RE = /^(?:\x1b\[<6[4-7];\d+;\d+M)+$/
const MAX_PENDING_TERMINAL_INPUTS = 128

/**
 * Returns true when `input` consists solely of SGR mouse-wheel reports
 * (`\x1b[<64..67;col;rowM` repeated 1+ times) with no keys, steps, or Enter submit,
 * so passive scrolling in a TUI does not clear `unreadAttention` or mark active typing.
 */
export function isPureMouseWheelInput(input: {
  text?: string | Uint8Array
  enter?: boolean
  keys?: readonly string[]
  steps?: readonly TerminalSendStep[]
}): boolean {
  if (
    input.enter === true ||
    (input.keys !== undefined && input.keys.length > 0) ||
    (input.steps !== undefined && input.steps.length > 0) ||
    input.text === undefined
  ) {
    return false
  }
  const text = typeof input.text === 'string' ? input.text : utf8Decoder.decode(input.text)
  if (text.length === 0 || text.charCodeAt(0) !== 0x1b) {
    return false
  }
  return PURE_SGR_MOUSE_WHEEL_RE.test(text)
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted)
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function linkAbortSignals(
  signals: ReadonlyArray<AbortSignal | undefined>,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const active = signals.filter((s): s is AbortSignal => s !== undefined)
  const onAbort = (): void => {
    if (!controller.signal.aborted) controller.abort()
  }
  for (const sig of active) {
    if (sig.aborted) {
      controller.abort()
      return { signal: controller.signal, cleanup: () => undefined }
    }
    sig.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const sig of active) {
        sig.removeEventListener('abort', onAbort)
      }
    },
  }
}

/** Redaction applied BEFORE length bounding so a secret cut by truncation can never leak a prefix. */
export type TerminalRedact = (text: string) => string

const identityRedact: TerminalRedact = (text) => text

function sanitizeMatchedLine(raw: string, redact: TerminalRedact = identityRedact): string {
  const cleaned = redact(stripAnsiAndControl(raw, false).replace(/\s+/g, ' ').trim())
  const chars = Array.from(cleaned)
  if (chars.length <= MAX_WAIT_MATCHED_LINE_LENGTH) return cleaned
  return chars.slice(0, MAX_WAIT_MATCHED_LINE_LENGTH).join('')
}

/**
 * Linear O(N) substring search over terminal output lines (clamping each line
 * scan to `<= 4096` chars, stripping ANSI sequences, zero RegExp).
 */
function findMatchingTextLine(
  lines: readonly string[],
  needle: string,
  caseSensitive: boolean,
  redact: TerminalRedact = identityRedact,
): string | undefined {
  const effectiveNeedle = caseSensitive ? needle : needle.toLowerCase()
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = stripAnsiAndControl(lines[i]!, false)
    const bounded =
      cleaned.length > MAX_LINE_SCAN_CHARS ? cleaned.slice(0, MAX_LINE_SCAN_CHARS) : cleaned
    const haystack = caseSensitive ? bounded : bounded.toLowerCase()
    if (haystack.includes(effectiveNeedle)) {
      return sanitizeMatchedLine(cleaned, redact)
    }
  }
  return undefined
}

/**
 * Parse stdout/output of `agy models` into deduplicated `{ id, label }` items.
 * Strictly accepts only `<modelId>\t<label>` lines (skipping progress lines such
 * as `"Fetching available models..."`).
 */
export function parseAgyModelsOutput(rawOutput: string): TerminalPresetModelOption[] {
  const items: TerminalPresetModelOption[] = []
  const seen = new Set<string>()
  for (const rawLine of rawOutput.split('\n')) {
    // Handle carriage-return spinner overwrites if present before a valid model line.
    const segment = rawLine.includes('\r') ? rawLine.split('\r').pop() ?? '' : rawLine
    const match = AGY_MODEL_LINE_REGEX.exec(segment)
    if (!match) continue
    const id = match[1]!
    if (seen.has(id)) continue
    seen.add(id)
    const label = sanitizeSignalSummary(match[2]) ?? id
    items.push({ id, label })
  }
  return items
}

/**
 * Pure VT100 hydration snapshot payload builder.
 *
 * Invariants:
 * - Client `applyReset` leaves cursor at `(1, 1)` (`\x1b[H`); this builder emits
 *   the screen content first and restores SGR + cursor visibility + final cursor
 *   position AT THE END so writing lines never pushes `cursorY` blank rows into
 *   scrollback above line 1;
 * - Alternate screen (`alternateOn === true`): emits at most `safeRows` visible
 *   lines (zero scrollback);
 * - Normal buffer (`alternateOn === false`): splits into `historyLines` and
 *   `visibleLines`, strips leading blank lines ONLY from `historyLines` (clearing
 *   top black voids from `clear`/resize without shifting visible row coordinates):
 *   - If `historyLines.length === 0`: trims trailing empty lines after
 *     `max(lastNonEmptyIdx, safeCursorY)` (empty snapshot when all blank and
 *     `safeCursorY === 0`);
 *   - If `historyLines.length > 0`: preserves exact `safeRows` visible lines so
 *     all real history scrolls into scrollback, visible rows map 1:1 to viewport
 *     rows `1..safeRows`, and the trailing cursor move never overwrites history.
 */
export interface HydrationSnapshotInput {
  lines: readonly string[]
  rows: number
  alternateOn: boolean
  cursorX: number
  cursorY: number
  cursorVisible: boolean
}

export function buildHydrationSnapshotPayload(input: HydrationSnapshotInput): string {
  const safeRows = Math.max(1, Math.floor(Number.isFinite(input.rows) ? input.rows : 1))
  const safeCursorY = Math.max(
    0,
    Math.min(safeRows - 1, Math.floor(Number.isFinite(input.cursorY) ? input.cursorY : 0)),
  )
  const safeCursorX = Math.max(0, Math.floor(Number.isFinite(input.cursorX) ? input.cursorX : 0))

  let body = ''
  if (input.alternateOn) {
    const visible = input.lines.slice(0, safeRows)
    body = visible.join('\r\n')
  } else {
    const historyCount = Math.max(0, input.lines.length - safeRows)
    let historyLines = input.lines.slice(0, historyCount)
    const visibleLines = input.lines.slice(historyCount)

    let firstNonBlankHistory = 0
    while (
      firstNonBlankHistory < historyLines.length &&
      stripAnsiAndControl(historyLines[firstNonBlankHistory]!, false).trim() === ''
    ) {
      firstNonBlankHistory += 1
    }
    historyLines = historyLines.slice(firstNonBlankHistory)

    let outputLines: string[]
    if (historyLines.length === 0) {
      let lastNonEmptyIdx = -1
      for (let i = visibleLines.length - 1; i >= 0; i -= 1) {
        if (stripAnsiAndControl(visibleLines[i]!, false).trim() !== '') {
          lastNonEmptyIdx = i
          break
        }
      }
      if (lastNonEmptyIdx === -1 && safeCursorY === 0) {
        outputLines = []
      } else {
        const keepEnd = Math.min(visibleLines.length - 1, Math.max(lastNonEmptyIdx, safeCursorY))
        outputLines = keepEnd >= 0 ? visibleLines.slice(0, keepEnd + 1) : []
      }
    } else {
      const exactVisibleLines = visibleLines.slice(0, safeRows)
      while (exactVisibleLines.length < safeRows) {
        exactVisibleLines.push('')
      }
      outputLines = [...historyLines, ...exactVisibleLines]
    }
    body = outputLines.join('\r\n')
  }

  const cursorRestore =
    '\x1b[0m' +
    (input.cursorVisible ? '\x1b[?25h' : '\x1b[?25l') +
    `\x1b[${safeCursorY + 1};${safeCursorX + 1}H`
  return body + cursorRestore
}

/** Drop the oldest lines until the joined payload fits the UTF-8 byte budget (always keeps the newest line). */
function boundLinesToByteBudget(lines: readonly string[], maxBytes: number): string[] {
  let total = 0
  for (const line of lines) total += utf8Encoder.encode(line).length + 2
  if (total <= maxBytes || lines.length <= 1) return [...lines]
  let start = 0
  while (start < lines.length - 1 && total > maxBytes) {
    total -= utf8Encoder.encode(lines[start]!).length + 2
    start += 1
  }
  return lines.slice(start)
}

/** Merge live CLI-probed models with curated static models, deduplicated by `id`. */
export function mergePresetModelItems(
  cliModels: readonly TerminalPresetModelOption[],
  staticModels: readonly TerminalPresetModelOption[] | undefined,
): TerminalPresetModelItem[] {
  const merged: TerminalPresetModelItem[] = []
  const seen = new Set<string>()
  for (const m of cliModels) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    merged.push({ id: m.id, label: m.label, source: 'cli' })
  }
  for (const m of staticModels ?? []) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    merged.push({ id: m.id, label: m.label, source: 'static' })
  }
  return merged
}

// ---------------------------------------------------------------------------
// Narrow ports (1:1 compatible with EnvFabric OpenPipeProcess & Kernel Channel)
// ---------------------------------------------------------------------------

export interface TerminalPipeOpenInput {
  command: string
  args?: readonly string[]
  cwd: string
  env?: Record<string, string>
  detached?: boolean
  detachable?: boolean
  timeoutMs?: number
}

export interface TerminalPipeHandle {
  readonly pipeId: string
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  readonly exited: Promise<{ exitCode: number | null; signal: string | null }>
  kill(signal?: NodeJS.Signals): void
  close(): void
}

export interface TerminalExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

export interface TerminalNodeDescriptor {
  id: string
  online: boolean
  platform?: string
}

export interface TerminalEnvExecResult {
  ok: boolean
  exitCode: number | null
  output: string
  timedOut: boolean
}

export interface TerminalPipeProvider {
  getNodeInfo(nodeId: string): TerminalNodeDescriptor | undefined
  openPipeProcess(nodeId: string, input: TerminalPipeOpenInput): Promise<TerminalPipeHandle>
  exec(
    nodeId: string,
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string
      env?: Record<string, string>
      timeoutMs?: number
      /** True for fire-and-forget observation probes: the pipe leaves the plugin's liveTasks after handshake. */
      detachable?: boolean
    },
  ): Promise<TerminalExecResult>
  execEnv?(
    req: { command: string[]; nodeId?: string; cwd?: string; timeoutMs?: number },
    opts?: { signal?: AbortSignal },
  ): Promise<TerminalEnvExecResult>
  canonicalizePath?(nodeId: string, targetPath: string): Promise<string>
}

export interface TerminalChannelClient {
  send(data: string | Uint8Array): void
  onMessage(fn: (data: string | Uint8Array) => void): void
  onClose(fn: (code?: number, reason?: string) => void): void
  close(code?: number, reason?: string): void
  bufferedAmount(): number
}

export interface TerminalDocStore<T> {
  get(): T
  set(value: T): void
  flush(): Promise<void>
}

// ---------------------------------------------------------------------------
// Per-client WS subscription state inside TerminalActor
// ---------------------------------------------------------------------------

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
  provider: TerminalPipeProvider
  debounceMs?: number
  pendingIdleMs?: number
  sendGraceMs?: number
  silenceMs?: number
  resizeDebounceMs?: number
  bgProcessWatchIntervalMs?: number
  timers?: Partial<StateMachineTimers>
  resolveForegroundPresetPolicy?: (command: string) => TerminalPresetPolicy | null
  onStateChange: (actor: TerminalActor, discreteChanged: boolean) => void
  onClientCountChange: (actor: TerminalActor) => void
}

export class TerminalActor {
  #session: TerminalSession
  #capabilities: NodeTmuxCapabilities
  readonly #provider: TerminalPipeProvider
  readonly #ringBuffer = new TerminalRingBuffer()
  readonly #stateMachine: TerminalStateMachine
  #statusStrategy: TerminalStatusStrategy
  readonly #resizeDebounceMs: number
  readonly #now: () => number
  readonly #resolveForegroundPresetPolicy?: (command: string) => TerminalPresetPolicy | null
  readonly #onStateChange: (actor: TerminalActor, discreteChanged: boolean) => void
  readonly #onClientCountChange: (actor: TerminalActor) => void

  readonly #clients = new Map<string, ClientAttachment>()
  readonly #disposeController = new AbortController()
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
  #resizeTimer: ReturnType<typeof setTimeout> | undefined
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined
  #reconnectAttempt = 0
  #stateListeners = new Set<() => void>()
  #outputListeners = new Set<(lines: readonly string[]) => void>()

  #outputDirtyForInspect = false
  #lastScreenInspectAt = 0
  #screenInspectInFlight = false
  #screenInspectThrottleTimer: ReturnType<typeof setTimeout> | undefined
  #screenInspectSettleTimer: ReturnType<typeof setTimeout> | undefined
  #pendingIdleRecheckTimer: ReturnType<typeof setTimeout> | undefined
  readonly #pendingIdleRecheckMs: number
  readonly #bgWatchIntervalMs: number
  #sendRecheckTimer: ReturnType<typeof setTimeout> | undefined
  #runtimeProbeSeq = 0
  #lastProbedForeground: string | undefined
  #baselineDescendantPids: Set<number> | undefined
  #lastObservedDescendantPids: Set<number> | undefined
  #baselineDirty = false
  #baselineCaptureSeq = 0
  #bgWatchTimer: ReturnType<typeof setTimeout> | undefined
  #bgCheckInFlight = false
  #bgCheckSeq = 0
  #pendingShellBgCheck = false

  constructor(options: TerminalActorOptions) {
    this.#session = { ...options.session }
    this.#capabilities = options.capabilities
    this.#provider = options.provider
    this.#statusStrategy = options.preset?.statusStrategy ?? 'shell'
    this.#resizeDebounceMs = options.resizeDebounceMs ?? RESIZE_DEBOUNCE_MS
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
          void this.#verifyBackgroundProcessesOnPendingIdle()
        } else {
          this.#clearPendingIdleRecheck()
        }
      },
    })
  }

  get id(): string {
    return this.#session.id
  }

  get session(): TerminalSession {
    return this.#session
  }

  updateSession(next: TerminalSession): void {
    this.#session = { ...next }
  }

  updateCapabilities(caps: NodeTmuxCapabilities): void {
    this.#capabilities = caps
  }

  get isPipeAttached(): boolean {
    return this.#pipe !== undefined
  }

  get attachedClients(): number {
    return this.#clients.size
  }

  get currentSeq(): number {
    return this.#seq
  }

  get lastHumanInteractionAt(): number {
    return this.#lastHumanInteractionAt
  }

  isInSendGrace(): boolean {
    return this.#stateMachine.isInSendGrace()
  }

  /** True when the active session is a known CLI agent (`agy`/`claude`/`codex`) or non-shell agent strategy. */
  isKnownTuiOrAgentSession(): boolean {
    if (this.#stateMachine.isHeuristicAgentActive()) return true
    return this.#stateMachine.effectiveStatusStrategy !== 'shell'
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
    const runtimeChanged = this.#syncRuntimePresetPolicy(this.#stateMachine.snapshot.foregroundCommand)
    if (runtimeChanged && this.#shouldInspectScreen()) {
      void this.#inspectScreen().catch(() => undefined)
    }
  }

  #syncRuntimePresetPolicy(foregroundCommand: string | undefined): boolean {
    if (this.#resolveForegroundPresetPolicy === undefined) return false
    const trimmed = foregroundCommand?.trim() ?? ''
    if (trimmed.length === 0 || isInteractiveShellCommand(trimmed)) {
      return this.#stateMachine.setRuntimePresetPolicy(null)
    }
    // Only apply dynamic foreground preset policy when the session's own preset is `shell`
    // (or when a shell terminal launched a known/custom agent interactively).
    if (this.#statusStrategy !== 'shell') {
      return this.#stateMachine.setRuntimePresetPolicy(null)
    }
    const matched = this.#resolveForegroundPresetPolicy(trimmed)
    return this.#stateMachine.setRuntimePresetPolicy(matched)
  }

  get alternateOn(): boolean {
    return this.#alternateOn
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
      ...(snap.paneTitle !== undefined ? { paneTitle: snap.paneTitle } : {}),
      cols: this.#cols,
      rows: this.#rows,
      ...(snap.exitCode !== undefined ? { exitCode: snap.exitCode } : {}),
      ...(snap.lastActivityAt !== undefined ? { lastActivityAt: snap.lastActivityAt } : {}),
      ...(snap.errorMessage !== undefined ? { errorMessage: snap.errorMessage } : {}),
    }
  }

  getRingBufferText(lines: number): { content: string; lines: number; truncated: boolean } {
    return this.#ringBuffer.getText(lines)
  }

  getRingBufferLines(limit?: number): string[] {
    return this.#ringBuffer.getLines(limit)
  }

  subscribeState(listener: () => void): () => void {
    this.#stateListeners.add(listener)
    return () => {
      this.#stateListeners.delete(listener)
    }
  }

  subscribeOutput(listener: (lines: readonly string[]) => void): () => void {
    this.#outputListeners.add(listener)
    return () => {
      this.#outputListeners.delete(listener)
    }
  }

  async captureVisibleScreenLines(): Promise<string[]> {
    if (this.#disposed || this.#pipe === undefined) return []
    const target = this.#paneId ?? this.#session.tmuxSessionName
    const res = await this.#sendControlCommand(
      buildControlCapturePaneCommand(target, { ansi: false }),
    )
    return res.lines
  }

  markProcessState(
    state: 'starting' | 'running' | 'exited' | 'offline' | 'error',
    meta?: { exitCode?: number | null; errorMessage?: string },
  ): void {
    this.#stateMachine.setProcessState(state, meta)
    if (state === 'offline') {
      this.#broadcastControl({
        type: 'status',
        phase: 'reconnecting',
        reason: 'node_restarting',
      })
    }
  }

  /** Attach the single `tmux -C` control pipe for this terminal. */
  async attach(): Promise<void> {
    if (this.#disposed) return
    if (this.#pipe !== undefined) return
    if (this.#attachingPromise !== undefined) return this.#attachingPromise

    const run = this.#doAttach().finally(() => {
      if (this.#attachingPromise === run) this.#attachingPromise = undefined
    })
    this.#attachingPromise = run
    return run
  }

  async #doAttach(): Promise<void> {
    this.#clearReconnectTimer()
    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (!node?.online) {
      this.#stateMachine.setProcessState('offline')
      return
    }

    const args = buildAttachControlArgs(this.#session.ownerId, this.#session.tmuxSessionName, {
      pauseAfterSec: this.#capabilities.supportsPauseAfter ? 5 : undefined,
    })

    const pipe = await this.#provider.openPipeProcess(this.#session.nodeId, {
      command: 'tmux',
      args,
      cwd: this.#session.cwd,
      detachable: true,
    })

    if (this.#disposed) {
      pipe.exited.catch(() => undefined)
      pipe.close()
      return
    }

    const parser = new TmuxControlParser({
      onOutput: (event) => {
        if (this.#paneId === undefined) this.#paneId = event.paneId
        this.#handleTmuxOutput(event.data)
      },
      onSubscriptionChanged: (event) => {
        if (event.name !== SUBSCRIPTION_NAME) return
        const parsed = parseSubscriptionMetadata(event.value)
        if (parsed !== undefined) {
          const prevFg = this.#stateMachine.snapshot.foregroundCommand
          if (parsed.foregroundCommand !== prevFg) {
            this.#syncRuntimePresetPolicy(parsed.foregroundCommand)
          }
          this.#stateMachine.onTmuxMetadata(parsed)
          if (parsed.foregroundCommand !== prevFg) {
            this.#handleForegroundTransition(parsed.foregroundCommand)
          }
        }
      },
      onPause: (paneId) => {
        // Resume pane flow control once Hub has consumed output.
        void this.#sendControlCommand(buildControlContinuePaneCommand(paneId)).catch(() => undefined)
      },
      onExit: () => {
        // Control client exited (e.g. session killed or detached).
      },
    })

    this.#pipe = pipe
    this.#parser = parser
    this.#reconnectAttempt = 0

    pipe.stdout.on('data', (chunk: Buffer | Uint8Array) => {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      parser.feed(bytes)
    })

    void pipe.exited.then(
      () => {
        this.#handlePipeDisconnected(pipe, false)
      },
      (err: unknown) => {
        const isTransportDrop = err instanceof HelmxError && err.code === 'node_pipe_closed'
        this.#handlePipeDisconnected(pipe, isTransportDrop)
      },
    )

    // Bootstrap metadata, pane ID, optional subscription, and initial ring buffer snapshot.
    try {
      await this.refreshMetadata()
      if (this.#capabilities.supportsSubscription && this.#paneId !== undefined) {
        await this.#sendControlCommand(
          buildControlSubscriptionCommand(SUBSCRIPTION_NAME, this.#paneId),
        ).catch(() => undefined)
      }
      // Re-hydrate any browser clients waiting across a reconnect window.
      for (const client of this.#clients.values()) {
        this.#beginClientHydration(client)
      }
    } catch {
      // Pipe may have disconnected mid-bootstrap; exit handler manages reconnect.
    }
  }

  #handlePipeDisconnected(pipe: TerminalPipeHandle, isTransportDrop: boolean): void {
    if (this.#pipe !== pipe) return
    this.#pipe = undefined
    const parser = this.#parser
    this.#parser = undefined
    parser?.failPendingCommands(
      new HelmxError('node_pipe_closed', 'tmux control pipe disconnected', 503),
    )

    if (this.#disposed || this.#session.desiredState === 'closing') return

    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (!node?.online || isTransportDrop) {
      // Keep browser WS clients open and show reconnecting banner.
      this.#stateMachine.setProcessState('offline')
      this.#broadcastControl({
        type: 'status',
        phase: 'reconnecting',
        reason: 'node_restarting',
      })
      if (node?.online) {
        this.#scheduleReconnect()
      }
      return
    }

    // Node is online, pipe closed cleanly: schedule reconnect / reconcile check.
    this.#scheduleReconnect()
  }

  #scheduleReconnect(): void {
    if (this.#disposed || this.#reconnectTimer !== undefined || this.#pipe !== undefined) return
    const delay =
      RECONNECT_BACKOFF_MS[Math.min(this.#reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)]!
    this.#reconnectAttempt += 1
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined
      if (this.#disposed || this.#pipe !== undefined) return
      const node = this.#provider.getNodeInfo(this.#session.nodeId)
      if (!node?.online) return
      void this.attach().catch(() => {
        if (!this.#disposed && this.#pipe === undefined) {
          this.#scheduleReconnect()
        }
      })
    }, delay)
    this.#reconnectTimer.unref?.()
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = undefined
    }
  }

  /**
   * Detach ONLY the Hub `tmux -C` control pipe (never kills the node tmux
   * session or server).
   */
  detach(): void {
    this.#clearReconnectTimer()
    this.#clearInspectTimers()
    this.#runtimeProbeSeq += 1
    if (this.#resizeTimer !== undefined) {
      clearTimeout(this.#resizeTimer)
      this.#resizeTimer = undefined
    }
    const pipe = this.#pipe
    const parser = this.#parser
    this.#pipe = undefined
    this.#parser = undefined
    parser?.failPendingCommands(new HelmxError('terminal_detached', 'Terminal actor detached', 409))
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
    if (!this.#disposeController.signal.aborted) {
      this.#disposeController.abort()
    }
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
      ...(hasInitialSize
        ? { cols: clampCols(initialSize.cols), rows: clampRows(initialSize.rows) }
        : {}),
      hydrationQueue: [],
      hydrationQueueBytes: 0,
      rehydrateTimer: undefined,
      closed: false,
    }
    this.#clients.set(clientId, attachment)
    this.#onClientCountChange(this)

    conn.onMessage((data) => {
      this.#handleClientMessage(attachment, data)
    })

    conn.onClose(() => {
      if (attachment.closed) return
      attachment.closed = true
      if (attachment.rehydrateTimer !== undefined) {
        clearTimeout(attachment.rehydrateTimer)
        attachment.rehydrateTimer = undefined
      }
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
      this.#sendJsonToClient(attachment, {
        type: 'runtime',
        detail: this.getDetailedRuntime(),
      })
      if (node?.online) {
        void this.attach().catch(() => undefined)
      }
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
    if (client.rehydrateTimer !== undefined) {
      clearTimeout(client.rehydrateTimer)
      client.rehydrateTimer = undefined
    }
    client.hydrationQueue = []
    client.hydrationQueueBytes = 0
    try {
      client.conn.close(code, reason)
    } catch {
      // Ignore already-closed client connections.
    }
  }

  /**
   * Perform an on-demand `display-message` query over the control pipe to get
   * authoritative pane state (bypasses tmux's ~1Hz subscription throttle).
   */
  async refreshMetadata(): Promise<void> {
    if (this.#pipe === undefined) return
    const target = this.#paneId ?? this.#session.tmuxSessionName
    const res = await this.#sendControlCommand(buildControlHydrationQueryCommand(target))
    const line = res.lines[0]
    if (line === undefined) return
    const meta = parseHydrationQueryOutput(line)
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
          void this.#checkShellBackgroundProcesses()
        }
      }
    }
    this.#stateMachine.flushPendingTransition()
  }

  /**
   * Authoritative `read`: queries full live `tmux capture-pane -p [-e] -S - -E -`
   * with deterministic pagination (`offset`, `lines`), linear `O(N)` substring
   * `grep` (zero RegExp), and honest `alternateScreen` reporting.
   *
   * Offline honesty: throws `409 node_offline` if `offset > 0` or `grep` is
   * requested while offline/detached; plain tail reads fall back honestly to
   * `source: 'cached_tail'`.
   */
  async readOutput(options?: {
    lines?: number
    ansi?: boolean
    offset?: number
    grep?: string
    caseSensitive?: boolean
    contextLines?: number
  }): Promise<TerminalReadResult> {
    const requestedLines = Math.max(
      1,
      Math.min(MAX_READ_LINES, Math.floor(options?.lines ?? DEFAULT_READ_LINES)),
    )
    const rawOffset = options?.offset ?? 0
    if (
      !Number.isFinite(rawOffset) ||
      !Number.isInteger(rawOffset) ||
      rawOffset < 0 ||
      rawOffset > MAX_READ_OFFSET
    ) {
      throw new HelmxError(
        'validation_error',
        `read offset must be an integer between 0 and ${MAX_READ_OFFSET}`,
        400,
        { offset: rawOffset },
      )
    }
    const offset = rawOffset

    let grep: string | undefined
    if (options?.grep !== undefined) {
      if (
        typeof options.grep !== 'string' ||
        options.grep.length < 1 ||
        options.grep.length > MAX_READ_GREP_LENGTH
      ) {
        throw new HelmxError(
          'validation_error',
          `read grep must be a string between 1 and ${MAX_READ_GREP_LENGTH} characters`,
          400,
        )
      }
      grep = options.grep
    }

    const rawContextLines = options?.contextLines ?? DEFAULT_READ_CONTEXT_LINES
    if (
      !Number.isFinite(rawContextLines) ||
      !Number.isInteger(rawContextLines) ||
      rawContextLines < 0 ||
      rawContextLines > MAX_READ_CONTEXT_LINES
    ) {
      throw new HelmxError(
        'validation_error',
        `read contextLines must be an integer between 0 and ${MAX_READ_CONTEXT_LINES}`,
        400,
        { contextLines: rawContextLines },
      )
    }
    const contextLines = rawContextLines
    const caseSensitive = options?.caseSensitive === true
    const ansi = options?.ansi === true
    const hasHistoryQuery = offset > 0 || grep !== undefined

    const runtime = this.getDetailedRuntime()
    const node = this.#provider.getNodeInfo(this.#session.nodeId)

    if (node?.online && this.#pipe !== undefined) {
      const target = this.#paneId ?? this.#session.tmuxSessionName
      try {
        const metaRes = await this.#sendControlCommand(buildControlHydrationQueryCommand(target))
        const meta = parseHydrationQueryOutput(metaRes.lines[0] ?? '')
        if (meta !== undefined) {
          if (meta.paneId.length > 0) this.#paneId = meta.paneId
          if (meta.panePid !== undefined) this.#setPanePid(meta.panePid)
          this.#alternateOn = meta.alternateOn
          this.#cols = meta.cols
          this.#rows = meta.rows
        }

        const res = await this.#sendControlCommand(
          buildControlCapturePaneCommand(target, {
            ansi,
            startLine: '-',
            endLine: '-',
          }),
        )
        const allLines = [...res.lines]
        while (allLines.length > 0 && allLines[allLines.length - 1] === '') {
          allLines.pop()
        }

        if (grep === undefined) {
          const totalLines = allLines.length
          const end = Math.max(0, totalLines - offset)
          const start = Math.max(0, end - requestedLines)
          const slice = allLines.slice(start, end)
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
          }
        }

        // Linear O(N) substring scan (zero RegExp, <= 4096 chars scanned per line).
        const needle = caseSensitive ? grep : grep.toLowerCase()
        const matchedIndices: number[] = []
        for (let i = 0; i < allLines.length; i += 1) {
          const rawLine = allLines[i]!
          const scanSource = ansi ? stripAnsiAndControl(rawLine, false) : rawLine
          const bounded =
            scanSource.length > MAX_LINE_SCAN_CHARS
              ? scanSource.slice(0, MAX_LINE_SCAN_CHARS)
              : scanSource
          const haystack = caseSensitive ? bounded : bounded.toLowerCase()
          if (haystack.includes(needle)) {
            matchedIndices.push(i)
          }
        }

        const intervals: Array<[number, number]> = []
        for (const idx of matchedIndices) {
          const lo = Math.max(0, idx - contextLines)
          const hi = Math.min(allLines.length - 1, idx + contextLines)
          const prev = intervals[intervals.length - 1]
          if (prev !== undefined && lo <= prev[1] + 1) {
            prev[1] = Math.max(prev[1], hi)
          } else {
            intervals.push([lo, hi])
          }
        }

        const excerptLines: string[] = []
        for (let h = 0; h < intervals.length; h += 1) {
          if (h > 0) excerptLines.push('---')
          const [lo, hi] = intervals[h]!
          for (let idx = lo; idx <= hi; idx += 1) {
            excerptLines.push(`L${idx + 1}: ${allLines[idx]!}`)
          }
        }

        const totalLines = excerptLines.length
        const end = Math.max(0, totalLines - offset)
        const start = Math.max(0, end - requestedLines)
        const slice = excerptLines.slice(start, end)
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
          matchCount: matchedIndices.length,
        }
      } catch {
        if (hasHistoryQuery) {
          throw new HelmxError(
            'node_offline',
            `Terminal '${this.#session.id}' lost live tmux connection; history pagination and grep require an online attached terminal`,
            409,
            { id: this.#session.id, nodeId: this.#session.nodeId },
          )
        }
        // Fall through honestly to cached_tail if pipe dropped mid plain-tail read.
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

  /**
   * Send literal UTF-8 text (with safe auto/explicit bracketed paste and submit
   * delay), allowlisted named keys, and/or controlled multi-step sequences.
   */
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
    try {
      if (linked.signal.aborted || this.#disposed) {
        throw new HelmxError('aborted', 'Terminal send aborted', 499)
      }

      if (this.#pipe === undefined) {
        const node = this.#provider.getNodeInfo(this.#session.nodeId)
        if (!node?.online) {
          throw new HelmxError('node_offline', `Node '${this.#session.nodeId}' is offline`, 409, {
            nodeId: this.#session.nodeId,
          })
        }
        await this.attach()
        if (this.#pipe === undefined) {
          throw new HelmxError(
            'terminal_not_attached',
            `Terminal '${this.#session.id}' is not attached to tmux`,
            409,
          )
        }
      }

      if (linked.signal.aborted || this.#disposed) {
        throw new HelmxError('aborted', 'Terminal send aborted', 499)
      }

      const target = this.#paneId ?? this.#session.tmuxSessionName
      const bpMode: TerminalBracketedPasteMode =
        input.bracketedPaste !== undefined
          ? input.bracketedPaste
          : input.humanInteraction === true
            ? false
            : 'auto'

      const encodeLiteral = (
        raw: string | Uint8Array,
        maxBytes: number,
      ): { commands: string[]; usedBracketedPaste: boolean } => {
        if (typeof raw !== 'string') {
          if (raw.length > maxBytes) {
            throw new HelmxError(
              'validation_error',
              `Input text exceeds maximum limit of ${maxBytes} bytes`,
              400,
            )
          }
          return {
            commands: buildControlSendLiteralCommands(
              target,
              raw,
              this.#capabilities.supportsSendKeysHexUtf8,
            ),
            usedBracketedPaste: false,
          }
        }
        const rawByteLen = utf8Encoder.encode(raw).length
        if (rawByteLen > maxBytes) {
          throw new HelmxError(
            'validation_error',
            `Input text exceeds maximum limit of ${maxBytes} bytes`,
            400,
          )
        }
        const useBracketedPaste =
          bpMode === true || (bpMode === 'auto' && raw.includes('\n') && this.isKnownTuiOrAgentSession())
        const payload = useBracketedPaste ? wrapBracketedPaste(raw) : raw
        const bytes = utf8Encoder.encode(payload)
        return {
          commands: buildControlSendLiteralCommands(
            target,
            bytes,
            this.#capabilities.supportsSendKeysHexUtf8,
          ),
          usedBracketedPaste,
        }
      }

      let textCommands: string[] = []
      let usedBracketedPaste = false
      if (input.text !== undefined) {
        const encoded = encodeLiteral(input.text, MAX_SEND_TEXT_BYTES)
        textCommands = encoded.commands
        usedBracketedPaste = encoded.usedBracketedPaste
      }

      const keyCommands: string[] = []
      if (input.keys !== undefined && input.keys.length > 0) {
        for (const key of input.keys) {
          keyCommands.push(buildControlSendNamedKeyCommand(target, key))
        }
      }

      const steps = input.steps ?? []
      const hasWork =
        textCommands.length > 0 ||
        input.enter === true ||
        keyCommands.length > 0 ||
        steps.length > 0
      if (!hasWork) return

      const textHasEnter =
        input.text !== undefined &&
        (typeof input.text === 'string'
          ? input.text.includes('\r') || input.text.includes('\n')
          : input.text.includes(0x0d) || input.text.includes(0x0a))
      const keysHasEnter = input.keys?.includes('Enter') === true
      const stepsHasEnter = steps.some(
        (s) =>
          s.key === 'Enter' ||
          (s.text !== undefined && (s.text.includes('\r') || s.text.includes('\n'))),
      )
      const submitted = input.enter === true || keysHasEnter || textHasEnter || stepsHasEnter

      if (!isPureMouseWheelInput(input)) {
        if (input.humanInteraction) {
          this.#lastHumanInteractionAt = this.#now()
        }
        if (submitted) {
          this.#baselineCaptureSeq += 1
          // If an earlier turn left a persistent background process (e.g. a dev server)
          // and the user explicitly submits a new turn, promote those pre-existing PIDs
          // into the baseline before dispatching the new input so the new turn can still
          // complete cleanly to green.
          if (
            this.#stateMachine.isBackgroundWorkActive() &&
            this.#lastObservedDescendantPids !== undefined
          ) {
            this.#baselineDescendantPids = new Set(this.#lastObservedDescendantPids)
          }
          if (this.#stateMachine.activeAgentKind === null) {
            this.#pendingShellBgCheck = true
          }
        }
        this.#stateMachine.onUserInput({ submitted })
      }

      const assertNotAborted = (): void => {
        if (linked.signal.aborted || this.#disposed) {
          throw new HelmxError('aborted', 'Terminal send aborted', 499)
        }
      }

      for (const cmd of textCommands) {
        assertNotAborted()
        await this.#sendControlCommand(cmd)
      }

      if (input.enter === true) {
        const isMultiLineText = typeof input.text === 'string' && input.text.includes('\n')
        const effectiveEnterDelayMs =
          input.enterDelayMs !== undefined
            ? input.enterDelayMs
            : usedBracketedPaste || isMultiLineText
              ? DEFAULT_BRACKETED_ENTER_DELAY_MS
              : 0
        if (effectiveEnterDelayMs > 0) {
          const completed = await abortableSleep(effectiveEnterDelayMs, linked.signal)
          if (!completed || this.#disposed) {
            throw new HelmxError('aborted', 'Terminal send aborted', 499)
          }
        }
        assertNotAborted()
        await this.#sendControlCommand(buildControlSendNamedKeyCommand(target, 'Enter'))
      }

      for (const cmd of keyCommands) {
        assertNotAborted()
        await this.#sendControlCommand(cmd)
      }

      for (const step of steps) {
        assertNotAborted()
        if (step.text !== undefined && step.text.length > 0) {
          const encodedStep = encodeLiteral(step.text, MAX_SEND_STEP_TEXT_BYTES)
          for (const cmd of encodedStep.commands) {
            assertNotAborted()
            await this.#sendControlCommand(cmd)
          }
        }
        if (step.key !== undefined) {
          assertNotAborted()
          await this.#sendControlCommand(buildControlSendNamedKeyCommand(target, step.key))
        }
        if (step.delayMs !== undefined && step.delayMs > 0) {
          const completed = await abortableSleep(step.delayMs, linked.signal)
          if (!completed || this.#disposed) {
            throw new HelmxError('aborted', 'Terminal send aborted', 499)
          }
        }
      }

      if (submitted) {
        this.#scheduleSendFastRecheck()
      }
    } finally {
      linked.cleanup()
    }
  }

  /** Schedule an `80ms` debounced `refresh-client -C` resize (`window-size latest`). */
  scheduleResize(cols: number, rows: number): void {
    const nextCols = clampCols(cols)
    const nextRows = clampRows(rows)
    this.#pendingResize = { cols: nextCols, rows: nextRows }
    if (this.#resizeTimer !== undefined) {
      clearTimeout(this.#resizeTimer)
    }
    this.#resizeTimer = setTimeout(() => {
      this.#resizeTimer = undefined
      const pending = this.#pendingResize
      this.#pendingResize = undefined
      if (pending === undefined || this.#disposed || this.#pipe === undefined) return
      this.#cols = pending.cols
      this.#rows = pending.rows
      void this.#sendControlCommand(buildControlResizeCommand(pending.cols, pending.rows)).catch(
        () => undefined,
      )
    }, this.#resizeDebounceMs)
    this.#resizeTimer.unref?.()
  }

  /** Trigger a lossless redraw (`SIGWINCH`) and re-hydrate the requesting client. */
  async triggerRedraw(client?: ClientAttachment): Promise<void> {
    if (this.#pipe === undefined) return
    const cols = this.#cols
    const rows = this.#rows
    if (cols > 11) {
      await this.#sendControlCommand(buildControlResizeCommand(cols - 1, rows)).catch(
        () => undefined,
      )
    }
    await this.#sendControlCommand(buildControlResizeCommand(cols, rows)).catch(() => undefined)
    if (client !== undefined && !client.closed) {
      this.#beginClientHydration(client)
    } else {
      for (const c of this.#clients.values()) {
        this.#beginClientHydration(c)
      }
    }
  }

  /**
   * Authoritative server-side clear:
   * - In alternate screen (TUI / CLI agents / vim): NEVER wipes scrollback history;
   *   only triggers a lossless redraw and reports `{ clearedHistory: false, alternateScreen: true }`.
   * - In normal screen: clears pane scrollback (`clear-history`), sends `C-l` to redraw the
   *   prompt cleanly, clears the Hub tail ring buffer, and re-hydrates all attached browsers.
   */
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
    const target = this.#paneId ?? this.#session.tmuxSessionName
    if (this.#stateMachine.snapshot.processState !== 'exited') {
      await this.#sendControlCommand(buildControlSendNamedKeyCommand(target, 'C-l')).catch(
        () => undefined,
      )
    }
    await this.#sendControlCommand(buildControlClearHistoryCommand(target))
    this.#ringBuffer.clear()
    for (const c of this.#clients.values()) {
      this.#beginClientHydration(c)
    }
    return { clearedHistory: true, alternateScreen: false }
  }

  /**
   * Handle `%output` bytes: advance monotonic `seq`, update ring buffer and
   * state machine, and fan out to attached WS clients with independent
   * `256 KiB` hydration queueing and `512 KiB` backpressure isolation.
   */
  #handleTmuxOutput(data: Uint8Array): void {
    if (data.length === 0) return
    this.#seq += 1
    const seq = this.#seq

    this.#ringBuffer.append(data)
    this.#stateMachine.onOutputBytes(data)
    if (this.#outputListeners.size > 0) {
      const chunkLines = stripAnsiAndControl(utf8Decoder.decode(data), false).split(/\r?\n/)
      const recentLines = this.#ringBuffer.getLines(40)
      this.#notifyOutputListeners([...chunkLines, ...recentLines])
    }
    this.#scheduleThrottledScreenInspect()

    for (const client of this.#clients.values()) {
      if (client.closed) continue

      if (client.phase === 'hydrating') {
        if (client.hydrationQueueBytes + data.length > MAX_HYDRATION_QUEUE_BYTES) {
          this.#markClientDesynced(client, 'hydration_queue_overflow')
          continue
        }
        client.hydrationQueue.push({ seq, bytes: data })
        client.hydrationQueueBytes += data.length
        continue
      }

      if (client.phase === 'desynced') {
        continue
      }

      // Live client: enforce per-client 512 KiB WS backpressure cap without affecting other clients.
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
    if (client.rehydrateTimer !== undefined) {
      clearTimeout(client.rehydrateTimer)
      client.rehydrateTimer = undefined
    }
    client.phase = 'hydrating'
    client.hydrationQueue = []
    client.hydrationQueueBytes = 0

    this.#sendJsonToClient(client, { type: 'status', phase: 'hydrating' })

    const target = this.#paneId ?? this.#session.tmuxSessionName
    void (async () => {
      try {
        // Resize tmux synchronously BEFORE querying metadata / capture-pane when the client
        // already reported its fitted viewport size (e.g. mobile 48x22), avoiding desktop-to-mobile
        // soft-wrap overflow and post-attach resize double-dumps.
        // Only a FOCUSED client (or the sole client when nobody is focused) may drive this resize:
        // a hidden background viewport reconnecting with stale dimensions must never reshape the
        // terminal another visible client is watching.
        if (
          client.cols !== undefined &&
          client.rows !== undefined &&
          (client.focused || this.#focusedClientCount() === 0)
        ) {
          const targetCols = clampCols(client.cols)
          const targetRows = clampRows(client.rows)
          if (targetCols !== this.#cols || targetRows !== this.#rows) {
            if (this.#resizeTimer !== undefined) {
              clearTimeout(this.#resizeTimer)
              this.#resizeTimer = undefined
              this.#pendingResize = undefined
            }
            await this.#sendControlCommand(buildControlResizeCommand(targetCols, targetRows))
            if (client.closed || client.phase !== 'hydrating') return
            this.#cols = targetCols
            this.#rows = targetRows
          }
        }

        const metaRes = await this.#sendControlCommand(buildControlHydrationQueryCommand(target))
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
          buildControlCapturePaneCommand(target, {
            ansi: true,
            startLine: alternateOn ? undefined : -2000,
          }),
          () => {
            // Capture synchronously at the exact `%end` boundary before any trailing
            // `%output` line in the same stdout chunk increments `this.#seq`.
            snapshotSeq = this.#seq
          },
        )
        if (client.closed || client.phase !== 'hydrating') return

        // Bound the snapshot payload to a byte budget: drop the OLDEST scrollback lines first so
        // the visible viewport and cursor position always survive intact.
        const snapshotLines = boundLinesToByteBudget(
          captureRes.lines,
          MAX_HYDRATION_SNAPSHOT_BYTES,
        )
        const snapshotText = buildHydrationSnapshotPayload({
          lines: snapshotLines,
          rows,
          alternateOn,
          cursorX,
          cursorY,
          cursorVisible,
        })
        const snapshotBytes = utf8Encoder.encode(snapshotText)

        // Seed ring buffer if empty so immediate cached_tail reads have context.
        if (this.#ringBuffer.byteLength === 0 && snapshotLines.length > 0) {
          let firstNonBlank = 0
          while (
            firstNonBlank < snapshotLines.length &&
            stripAnsiAndControl(snapshotLines[firstNonBlank]!, false).trim() === ''
          ) {
            firstNonBlank += 1
          }
          if (firstNonBlank < snapshotLines.length) {
            this.#ringBuffer.replaceFromSnapshot(snapshotLines.slice(firstNonBlank).join('\n'))
          }
        }

        // The snapshot plus whatever is already queued must stay inside the per-client WS budget;
        // a congested client is desynced (and re-hydrated later) instead of buffering unboundedly.
        if (client.conn.bufferedAmount() + snapshotBytes.length > MAX_CLIENT_BUFFERED_BYTES) {
          this.#markClientDesynced(client, 'client_backpressure')
          return
        }

        // 1. Reset frame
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

        // 2. Visible screen / scrollback snapshot bytes
        if (snapshotBytes.length > 0) {
          client.conn.send(snapshotBytes)
        }

        // 3. Replay only delta frames strictly newer than snapshotSeq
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

        // 4. Transition to live streaming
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
        // Still congested: wait another cycle without impacting other clients.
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
        if (Array.isArray(msg.keys)) {
          // Bounded work: oversized frames are dropped, and a frame carrying ANY non-allowlisted
          // token is rejected wholesale (never partially delivered as unintended keystrokes).
          if (msg.keys.length === 0 || msg.keys.length > MAX_SEND_KEYS) break
          if (!msg.keys.every((k): k is string => typeof k === 'string' && isAllowedNamedKey(k))) {
            break
          }
          void this.sendInput({ keys: msg.keys, humanInteraction: true }).catch(() => undefined)
        }
        break
      case 'resize':
        if (typeof msg.cols === 'number' && typeof msg.rows === 'number') {
          client.cols = msg.cols
          client.rows = msg.rows
          // `window-size latest`: only the focused client's viewport drives the shared tmux size.
          if (client.focused) {
            this.scheduleResize(msg.cols, msg.rows)
          }
        }
        break
      case 'focus':
        if (typeof msg.focused === 'boolean') {
          client.focused = msg.focused
          this.#syncFocusedCount()
          // `window-size latest`: only emit `refresh-client -C` when dimensions actually changed.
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
        if (this.#pipe === undefined) {
          void this.attach().catch(() => undefined)
        }
        break
      case 'ping':
        this.#sendJsonToClient(client, { type: 'pong' })
        break
    }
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

  #sendControlCommand(
    commandLine: string,
    onSettledSync?: () => void,
  ): Promise<TmuxCommandResult> {
    const pipe = this.#pipe
    const parser = this.#parser
    if (pipe === undefined || parser === undefined) {
      return Promise.reject(
        new HelmxError('node_pipe_closed', 'tmux control pipe is not connected', 503),
      )
    }
    const promise = parser.enqueueCommand(onSettledSync)
    try {
      pipe.stdin.write(`${commandLine}\n`)
    } catch (err) {
      const wrapped = new HelmxError(
        'node_pipe_closed',
        `Failed to write tmux control command: ${errorMessageOf(err)}`,
        503,
      )
      parser.failPendingCommands(wrapped)
      return Promise.reject(wrapped)
    }
    return promise
  }

  #sendJsonToClient(client: ClientAttachment, msg: TerminalServerControlMessage): void {
    if (client.closed) return
    try {
      client.conn.send(JSON.stringify(msg))
    } catch {
      // Ignore send errors on closing sockets.
    }
  }

  #broadcastControl(msg: TerminalServerControlMessage): void {
    const encoded = JSON.stringify(msg)
    for (const client of this.#clients.values()) {
      if (client.closed) continue
      try {
        client.conn.send(encoded)
      } catch {
        // Ignore send errors on closing sockets.
      }
    }
  }

  #broadcastRuntime(): void {
    if (this.#clients.size === 0) return
    this.#broadcastControl({ type: 'runtime', detail: this.getDetailedRuntime() })
  }

  #notifyWaiters(): void {
    for (const listener of [...this.#stateListeners]) {
      listener()
    }
  }

  #notifyOutputListeners(lines: readonly string[]): void {
    if (lines.length === 0 || this.#outputListeners.size === 0) return
    for (const listener of [...this.#outputListeners]) {
      listener(lines)
    }
  }

  #clearInspectTimers(): void {
    this.#outputDirtyForInspect = false
    if (this.#screenInspectThrottleTimer !== undefined) {
      clearTimeout(this.#screenInspectThrottleTimer)
      this.#screenInspectThrottleTimer = undefined
    }
    if (this.#screenInspectSettleTimer !== undefined) {
      clearTimeout(this.#screenInspectSettleTimer)
      this.#screenInspectSettleTimer = undefined
    }
    this.#clearPendingIdleRecheck()
    this.#clearBgProcessWatch()
    this.#bgCheckSeq += 1
    this.#baselineCaptureSeq += 1
    this.#bgCheckInFlight = false
    this.#pendingShellBgCheck = false
    if (this.#sendRecheckTimer !== undefined) {
      clearTimeout(this.#sendRecheckTimer)
      this.#sendRecheckTimer = undefined
    }
  }

  #clearPendingIdleRecheck(): void {
    if (this.#pendingIdleRecheckTimer !== undefined) {
      clearTimeout(this.#pendingIdleRecheckTimer)
      this.#pendingIdleRecheckTimer = undefined
    }
  }

  #schedulePendingIdleRecheck(): void {
    if (this.#disposed || this.#pipe === undefined) return
    if (!this.#stateMachine.isPendingIdleActive()) {
      this.#clearPendingIdleRecheck()
      return
    }
    if (this.#pendingIdleRecheckTimer !== undefined) return
    this.#pendingIdleRecheckTimer = setTimeout(() => {
      this.#pendingIdleRecheckTimer = undefined
      if (this.#disposed || this.#pipe === undefined) return
      if (!this.#stateMachine.isPendingIdleActive()) return
      if (this.#shouldInspectScreen()) {
        void this.#inspectScreen().catch(() => undefined)
      }
    }, this.#pendingIdleRecheckMs)
    this.#pendingIdleRecheckTimer.unref?.()
  }

  #shouldInspectScreen(): boolean {
    if (this.#disposed || this.#pipe === undefined) return false
    if (this.#stateMachine.snapshot.processState !== 'running') return false
    if (this.#stateMachine.isHeuristicAgentActive()) return true
    const fg = this.#stateMachine.snapshot.foregroundCommand
    return fg !== undefined && fg.trim().length > 0 && !isInteractiveShellCommand(fg)
  }

  /**
   * Event-driven throttled screen inspection:
   * runs ONLY when `%output` has arrived (throttled ~500ms during continuous
   * output + one final capture ~800ms after output settles; zero polling when quiet).
   * On legacy `tmux 3.0/3.1` lacking `refresh-client -B` subscriptions, the settle
   * callback also refreshes pane metadata so foreground/agent/exit transitions are
   * detected in the background without attached clients.
   */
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

      if (this.#screenInspectThrottleTimer === undefined && !this.#screenInspectInFlight) {
        const elapsed = this.#now() - this.#lastScreenInspectAt
        const delay = elapsed >= SCREEN_INSPECT_THROTTLE_MS ? 20 : SCREEN_INSPECT_THROTTLE_MS - elapsed
        this.#screenInspectThrottleTimer = setTimeout(() => {
          this.#screenInspectThrottleTimer = undefined
          if (this.#outputDirtyForInspect && this.#shouldInspectScreen()) {
            void this.#inspectScreen().catch(() => undefined)
          }
        }, delay)
        this.#screenInspectThrottleTimer.unref?.()
      }
    }

    if (this.#screenInspectSettleTimer !== undefined) {
      clearTimeout(this.#screenInspectSettleTimer)
    }
    this.#screenInspectSettleTimer = setTimeout(() => {
      this.#screenInspectSettleTimer = undefined
      if (this.#disposed || this.#pipe === undefined) return
      if (!this.#capabilities.supportsSubscription) {
        void this.refreshMetadata().catch(() => undefined)
        return
      }
      if (this.#shouldInspectScreen()) {
        void this.#inspectScreen().catch(() => undefined)
      }
    }, SCREEN_INSPECT_SETTLE_MS)
    this.#screenInspectSettleTimer.unref?.()
  }

  #scheduleSendFastRecheck(): void {
    if (this.#disposed || this.#pipe === undefined) return
    if (this.#sendRecheckTimer !== undefined) {
      clearTimeout(this.#sendRecheckTimer)
    }
    this.#sendRecheckTimer = setTimeout(() => {
      this.#sendRecheckTimer = undefined
      if (this.#disposed || this.#pipe === undefined) return
      void this.refreshMetadata().catch(() => undefined)
    }, SEND_FAST_RECHECK_MS)
    this.#sendRecheckTimer.unref?.()
  }

  async #inspectScreen(): Promise<void> {
    if (this.#disposed || this.#pipe === undefined || this.#screenInspectInFlight) return
    if (this.#stateMachine.snapshot.processState !== 'running') return
    this.#screenInspectInFlight = true
    this.#outputDirtyForInspect = false
    this.#lastScreenInspectAt = this.#now()
    const target = this.#paneId ?? this.#session.tmuxSessionName
    try {
      // Capture full visible pane (0..pane_height-1) matching herdr's `whole_recent` scan.
      const res = await this.#sendControlCommand(
        buildControlCapturePaneCommand(target, { ansi: false }),
      )
      if (!this.#disposed) {
        this.#stateMachine.onScreenCapture(res.lines)
        this.#notifyOutputListeners(res.lines)
      }
    } finally {
      this.#screenInspectInFlight = false
      // Continue active 250ms re-checks ONLY while PendingIdle is awaiting confirmation; zero polling when settled!
      if (!this.#disposed && this.#stateMachine.isPendingIdleActive()) {
        this.#schedulePendingIdleRecheck()
      } else {
        this.#clearPendingIdleRecheck()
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
          void this.#checkShellBackgroundProcesses()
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
      if (
        this.#stateMachine.snapshot.agentSignal.kind !== 'working' &&
        !this.#stateMachine.isBackgroundWorkActive()
      ) {
        void this.#refreshProcessBaseline({ allowDuringSendGrace: true })
      }
      void this.#inspectScreen().catch(() => undefined)
      return
    }
    if (this.#lastProbedForeground === trimmed) return
    this.#lastProbedForeground = trimmed
    const seq = ++this.#runtimeProbeSeq
    void this.#probeRuntimeAgent(seq, trimmed)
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

  #clearBgProcessWatch(): void {
    if (this.#bgWatchTimer !== undefined) {
      clearTimeout(this.#bgWatchTimer)
      this.#bgWatchTimer = undefined
    }
  }

  async #queryDescendantPids(): Promise<Set<number> | null> {
    const pid = this.#panePid
    if (this.#disposed || pid === undefined) return null
    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (!node?.online || node.platform === 'win32') return null
    try {
      // Fire-and-forget observation probe: as a detachable pipe it leaves the plugin's liveTasks after
      // handshake (and is closed by stop() on disable), so an in-flight `ps` on a slow host never turns
      // `disable --force` into a spurious 409 plugin_has_live_tasks.
      const res = await this.#provider.exec(
        this.#session.nodeId,
        'ps',
        ['-eo', 'pid=,ppid=,stat='],
        { timeoutMs: BG_PROCESS_PROBE_TIMEOUT_MS, detachable: true },
      )
      if (res.exitCode !== 0) return null
      return parseDescendantProcessPids(res.stdout, pid)
    } catch {
      return null
    }
  }

  async #refreshProcessBaseline(options?: { allowDuringSendGrace?: boolean }): Promise<void> {
    if (this.#disposed || this.#panePid === undefined) return
    const allowDuringSendGrace = options?.allowDuringSendGrace === true
    const snap = this.#stateMachine.snapshot
    if (
      snap.processState !== 'running' ||
      snap.agentSignal.kind === 'working' ||
      this.#stateMachine.isBackgroundWorkActive() ||
      (!allowDuringSendGrace && this.#stateMachine.isInSendGrace())
    ) {
      return
    }
    const seq = ++this.#baselineCaptureSeq
    const pids = await this.#queryDescendantPids()
    if (this.#disposed || seq !== this.#baselineCaptureSeq || pids === null) return
    const latest = this.#stateMachine.snapshot
    if (
      latest.processState !== 'running' ||
      latest.agentSignal.kind === 'working' ||
      this.#stateMachine.isBackgroundWorkActive() ||
      (!allowDuringSendGrace && this.#stateMachine.isInSendGrace())
    ) {
      return
    }
    this.#baselineDescendantPids = pids
    this.#lastObservedDescendantPids = new Set(pids)
  }

  async #verifyBackgroundProcessesOnPendingIdle(): Promise<void> {
    if (
      this.#disposed ||
      this.#panePid === undefined ||
      this.#baselineDescendantPids === undefined ||
      this.#bgCheckInFlight ||
      this.#stateMachine.isBackgroundWorkActive()
    ) {
      return
    }
    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (!node?.online || node.platform === 'win32') return

    this.#bgCheckInFlight = true
    const seq = ++this.#bgCheckSeq
    this.#stateMachine.setIdleVerificationPending(true)
    try {
      const current = await this.#queryDescendantPids()
      if (this.#disposed || seq !== this.#bgCheckSeq) return
      if (current !== null) {
        this.#lastObservedDescendantPids = new Set(current)
        const ephemeral = findEphemeralDescendantPids(current, this.#baselineDescendantPids)
        if (ephemeral.length > 0) {
          this.#stateMachine.setBackgroundWorkActive(true)
          this.#scheduleBgProcessWatch()
          return
        }
      }
    } finally {
      this.#bgCheckInFlight = false
      if (!this.#disposed && seq === this.#bgCheckSeq) {
        this.#stateMachine.setIdleVerificationPending(false)
      }
    }
  }

  async #checkShellBackgroundProcesses(): Promise<void> {
    if (
      this.#disposed ||
      this.#panePid === undefined ||
      this.#baselineDescendantPids === undefined ||
      this.#bgCheckInFlight ||
      this.#stateMachine.isBackgroundWorkActive() ||
      this.#stateMachine.activeAgentKind !== null
    ) {
      return
    }
    const node = this.#provider.getNodeInfo(this.#session.nodeId)
    if (!node?.online || node.platform === 'win32') return

    this.#bgCheckInFlight = true
    const seq = ++this.#bgCheckSeq
    try {
      const current = await this.#queryDescendantPids()
      if (this.#disposed || seq !== this.#bgCheckSeq || current === null) return
      this.#lastObservedDescendantPids = new Set(current)
      const ephemeral = findEphemeralDescendantPids(current, this.#baselineDescendantPids)
      if (ephemeral.length > 0) {
        this.#stateMachine.setBackgroundWorkActive(true)
        this.#scheduleBgProcessWatch()
      }
    } finally {
      this.#bgCheckInFlight = false
    }
  }

  #scheduleBgProcessWatch(): void {
    if (this.#disposed || this.#pipe === undefined) return
    if (!this.#stateMachine.isBackgroundWorkActive()) {
      this.#clearBgProcessWatch()
      return
    }
    if (this.#bgWatchTimer !== undefined) return
    this.#bgWatchTimer = setTimeout(() => {
      this.#bgWatchTimer = undefined
      void this.#pollBgProcessesOnce()
    }, this.#bgWatchIntervalMs)
    this.#bgWatchTimer.unref?.()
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
    if (
      this.#disposed ||
      seq !== this.#bgCheckSeq ||
      !this.#stateMachine.isBackgroundWorkActive()
    ) {
      return
    }
    if (current === null) {
      this.#stateMachine.setBackgroundWorkActive(false)
      return
    }
    this.#lastObservedDescendantPids = new Set(current)
    const ephemeral = findEphemeralDescendantPids(
      current,
      this.#baselineDescendantPids ?? new Set<number>(),
    )
    if (ephemeral.length > 0) {
      this.#scheduleBgProcessWatch()
      return
    }
    this.#stateMachine.setBackgroundWorkActive(false)
  }

  async #probeRuntimeAgent(seq: number, expectedFg: string): Promise<void> {
    if (this.#disposed || this.#pipe === undefined) return
    const pid = this.#panePid
    if (pid !== undefined) {
      const node = this.#provider.getNodeInfo(this.#session.nodeId)
      if (node?.online) {
        try {
          // Fire-and-forget observation probe: as a detachable pipe it leaves the plugin's liveTasks after
          // handshake (and is closed by stop() on disable), so an in-flight `ps` on a slow host never turns
          // `disable --force` into a spurious 409 plugin_has_live_tasks.
          const res = await this.#provider.exec(
            this.#session.nodeId,
            'ps',
            ['-o', 'args=', '--ppid', String(pid)],
            { timeoutMs: 3_000, detachable: true },
          )
          if (this.#disposed || seq !== this.#runtimeProbeSeq) return
          if (this.#stateMachine.snapshot.foregroundCommand?.trim() !== expectedFg) return
          if (res.exitCode === 0 && res.stdout.trim().length > 0) {
            const detected = detectAgentKindFromProcessArgs(res.stdout)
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
    }
    if (this.#disposed || seq !== this.#runtimeProbeSeq) return
    if (this.#stateMachine.snapshot.foregroundCommand?.trim() !== expectedFg) return
    await this.#inspectScreen().catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------
// Bounded TTL LRU cache for `terminal.send` requestId deduplication
// ---------------------------------------------------------------------------

class SendDedupCache {
  readonly #ttlMs: number
  readonly #maxEntries: number
  readonly #now: () => number
  readonly #entries = new Map<string, number>()

  constructor(
    ttlMs = SEND_DEDUP_TTL_MS,
    maxEntries = SEND_DEDUP_MAX_ENTRIES,
    now: () => number = () => Date.now(),
  ) {
    this.#ttlMs = ttlMs
    this.#maxEntries = maxEntries
    this.#now = now
  }

  has(key: string): boolean {
    const ts = this.#entries.get(key)
    if (ts === undefined) return false
    if (this.#now() - ts > this.#ttlMs) {
      this.#entries.delete(key)
      return false
    }
    // Refresh LRU position.
    this.#entries.delete(key)
    this.#entries.set(key, ts)
    return true
  }

  record(key: string): void {
    const now = this.#now()
    this.#prune(now)
    this.#entries.delete(key)
    this.#entries.set(key, now)
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value
      if (oldest === undefined) break
      this.#entries.delete(oldest)
    }
  }

  clear(): void {
    this.#entries.clear()
  }

  #prune(now: number): void {
    for (const [k, ts] of this.#entries) {
      if (now - ts > this.#ttlMs) this.#entries.delete(k)
    }
  }
}

// ---------------------------------------------------------------------------
// TerminalManager: coordinates persistence, actors, 13 actions, reconcile, stop
// ---------------------------------------------------------------------------

export interface TerminalManagerOptions {
  provider: TerminalPipeProvider
  identityDoc: TerminalDocStore<TerminalIdentityDoc>
  sessionsDoc: TerminalDocStore<TerminalSessionsDoc>
  presetsDoc: TerminalDocStore<TerminalPresetsDoc>
  /** Private (`public: false`) durable store for session / preset launch configuration. */
  launchDoc: TerminalDocStore<TerminalLaunchDoc>
  summaryDoc: TerminalDocStore<TerminalSummaryDoc>
  debounceMs?: number
  pendingIdleMs?: number
  sendGraceMs?: number
  silenceMs?: number
  resizeDebounceMs?: number
  bgProcessWatchIntervalMs?: number
  timers?: Partial<StateMachineTimers>
  /** Host redaction applied to `wait` snippets BEFORE length bounding. */
  redact?: TerminalRedact
  onRevokeChannels?: () => void
  /** Best-effort hook invoked after sessions are permanently removed from `sessionsDoc`. */
  onSessionsRemoved?: (removed: ReadonlyArray<TerminalSession>) => Promise<void> | void
}

export interface CreateTerminalInput {
  nodeId: string
  cwd: string
  presetId?: string
  title?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  cols?: number
  rows?: number
  model?: string
  requestId?: string
  conversationId?: number
}

export interface ReadTerminalInput {
  id: string
  lines?: number
  ansi?: boolean
  offset?: number
  grep?: string
  caseSensitive?: boolean
  contextLines?: number
}

export interface SendTerminalInput {
  id: string
  text?: string
  enter?: boolean
  keys?: string[]
  bracketedPaste?: TerminalBracketedPasteMode
  enterDelayMs?: number
  steps?: TerminalSendStep[]
  requestId?: string
  expectedGeneration?: number
}

export interface WaitTerminalInput {
  id: string
  targets?: TerminalWaitTarget[]
  timeoutMs?: number
  includeTailLines?: number
  matchText?: string
  matchCaseSensitive?: boolean
}

interface ActiveWaitRecord {
  waitId: string
  terminalId: string
  nodeId: string
}

interface ActiveSendRecord {
  sendId: string
  terminalId: string
}

interface SendResult {
  id: string
  accepted: boolean
  deduplicated: boolean
  generation: number
}

/** Outcome of verifying + killing a terminal's owned remote tmux session. */
type RemoteKillStatus = 'killed' | 'absent' | 'unconfirmed'

function generateOwnerId(): string {
  return randomBytes(6).toString('hex')
}

function generateTmuxSessionName(terminalId: string): string {
  const safe = terminalId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)
  return `term_${safe}`
}

export class TerminalManager {
  readonly #provider: TerminalPipeProvider
  readonly #identityDoc: TerminalDocStore<TerminalIdentityDoc>
  readonly #sessionsDoc: TerminalDocStore<TerminalSessionsDoc>
  readonly #presetsDoc: TerminalDocStore<TerminalPresetsDoc>
  readonly #launchDoc: TerminalDocStore<TerminalLaunchDoc>
  readonly #summaryDoc: TerminalDocStore<TerminalSummaryDoc>
  readonly #debounceMs?: number
  readonly #pendingIdleMs?: number
  readonly #sendGraceMs?: number
  readonly #silenceMs?: number
  readonly #resizeDebounceMs?: number
  readonly #timers?: Partial<StateMachineTimers>
  readonly #now: () => number
  readonly #redact: TerminalRedact
  readonly #onRevokeChannels?: () => void
  readonly #onSessionsRemoved?: (removed: ReadonlyArray<TerminalSession>) => Promise<void> | void

  readonly #actors = new Map<string, TerminalActor>()
  readonly #probeCache = new Map<string, NodeTmuxCapabilities>()
  readonly #modelProbeCache = new Map<
    string,
    { items: TerminalPresetModelItem[]; expiresAt: number }
  >()
  readonly #modelProbeInFlight = new Map<
    string,
    Promise<{ items: TerminalPresetModelItem[]; probed: boolean; probeReason?: string }>
  >()
  readonly #activeWaits = new Map<string, ActiveWaitRecord>()
  readonly #activeSends = new Map<string, ActiveSendRecord>()
  /** requestId-keyed sends currently executing; a concurrent retry waits instead of double-writing. */
  readonly #inFlightSends = new Map<string, Promise<SendResult>>()
  readonly #sendDedup: SendDedupCache
  readonly #locks = createKeyedQueue<string>()
  readonly #unsubscribes: Array<() => void> = []

  /** Sessions admitted (capacity reserved) but not yet persisted; closes the MAX_TERMINALS race. */
  #provisioning = 0
  #ownerId!: string
  #stopController = new AbortController()
  #lastPublishedSummary: TerminalSummaryDoc | undefined
  #stopped = false

  constructor(options: TerminalManagerOptions) {
    this.#provider = options.provider
    this.#identityDoc = options.identityDoc
    this.#sessionsDoc = options.sessionsDoc
    this.#presetsDoc = options.presetsDoc
    this.#launchDoc = options.launchDoc
    this.#summaryDoc = options.summaryDoc
    this.#debounceMs = options.debounceMs
    this.#pendingIdleMs = options.pendingIdleMs
    this.#sendGraceMs = options.sendGraceMs
    this.#silenceMs = options.silenceMs
    this.#resizeDebounceMs = options.resizeDebounceMs
    this.#timers = options.timers
    this.#now = options.timers?.now ?? (() => Date.now())
    this.#redact = options.redact ?? identityRedact
    this.#onRevokeChannels = options.onRevokeChannels
    this.#onSessionsRemoved = options.onSessionsRemoved
    this.#sendDedup = new SendDedupCache(SEND_DEDUP_TTL_MS, SEND_DEDUP_MAX_ENTRIES, this.#now)
  }

  /** Initialize persistent `ownerId` and publish initial `summary` doc. */
  async start(): Promise<void> {
    this.#stopped = false
    this.#stopController = new AbortController()

    const existing = this.#identityDoc.get()
    if (existing && typeof existing.ownerId === 'string' && existing.ownerId.length >= 8) {
      this.#ownerId = existing.ownerId
    } else {
      this.#ownerId = generateOwnerId()
      this.#identityDoc.set({ ownerId: this.#ownerId, createdAt: this.#now() })
      await this.#identityDoc.flush()
    }

    this.#publishSummary(true)
    // Durable docs written by an older build may still carry launch configuration inside the public
    // `sessions` doc; re-publish it under the current contract so `core:plugins.doc` is clean too,
    // not only the DTOs projected from it.
    await this.#normalizeSessionsDoc()
  }

  get ownerId(): string {
    if (!this.#ownerId) {
      const existing = this.#identityDoc.get()
      this.#ownerId = existing?.ownerId || generateOwnerId()
    }
    return this.#ownerId
  }

  /** Register an external event unsubscribe callback cleaned up in step 4 of `stop()`. */
  trackUnsubscribe(unsub: () => void): void {
    this.#unsubscribes.push(unsub)
  }

  /** Handle `node.changed` events (cache invalidation + offline marking + reconcile). */
  async onNodeChanged(nodeId: string, online: boolean): Promise<void> {
    this.#probeCache.delete(nodeId)
    for (const key of [...this.#modelProbeCache.keys()]) {
      if (key.startsWith(`${nodeId}:`)) {
        this.#modelProbeCache.delete(key)
      }
    }
    if (!online) {
      for (const actor of this.#actors.values()) {
        if (actor.session.nodeId === nodeId) {
          actor.detach()
          actor.markProcessState('offline')
        }
      }
      this.#publishSummary()
      return
    }
    if (!this.#stopped) {
      await this.reconcile(nodeId)
    }
  }

  /** Verify terminal exists & is open before issuing a channel ticket or accepting WS attach. */
  authorizeTerminalChannel(terminalId: string, scope?: TerminalScopeGuardContext): { terminalId: string } {
    const session = this.#requireOpenSession(terminalId)
    assertTerminalAccessAllowedByScope(scope, session)
    return { terminalId: session.id }
  }

  /** Attach an authenticated interactive WS connection to the terminal's singleton actor. */
  attachClient(
    terminalId: string,
    conn: TerminalChannelClient,
    initialSize?: { cols: number; rows: number },
  ): string {
    const session = this.#requireOpenSession(terminalId)
    const actor = this.#ensureActor(session)
    return actor.attachClient(conn, initialSize)
  }

  // -------------------------------------------------------------------------
  // 13 Public Actions
  // -------------------------------------------------------------------------

  /** 1. `list` */
  list(
    input?: { nodeId?: string; conversationId?: number },
    scope?: TerminalScopeGuardContext,
  ): { items: TerminalViewItem[] } {
    let sessions = this.#getSessions().filter((s) => s.desiredState === 'open')
    if (input?.nodeId !== undefined && input.nodeId.trim().length > 0) {
      sessions = sessions.filter((s) => s.nodeId === input.nodeId!.trim())
    }
    if (input?.conversationId !== undefined) {
      sessions = sessions.filter((s) => s.conversationId === input.conversationId)
    }
    sessions = filterTerminalsByScope(scope, sessions)
    return {
      items: sessions.map((s) => this.#toViewItem(s)),
    }
  }

  /** 2. `probe_node` */
  async probeNode(input: {
    nodeId: string
    refresh?: boolean
  }): Promise<TerminalProbeNodeResult> {
    const nodeId = input.nodeId.trim()
    const node = this.#provider.getNodeInfo(nodeId)
    if (!node) {
      throw new HelmxError('not_found', `Compute node '${nodeId}' not found`, 404, { nodeId })
    }

    const presets = this.presetsList().items
    if (node.platform === 'win32') {
      const caps = createUnsupportedWin32Capabilities(this.#now())
      this.#probeCache.set(nodeId, caps)
      return {
        nodeId,
        online: node.online,
        capabilities: caps,
        presets: presets.map((p) => ({
          id: p.id,
          name: p.name,
          ...(p.probeBinary !== undefined ? { probeBinary: p.probeBinary } : {}),
          available: false,
          builtin: p.builtin === true,
        })),
      }
    }

    if (!node.online) {
      throw new HelmxError('node_offline', `Compute node '${nodeId}' is offline`, 409, { nodeId })
    }

    let caps = input.refresh ? undefined : this.#probeCache.get(nodeId)
    if (caps === undefined) {
      const probeBinaries = presets
        .map((p) => p.probeBinary)
        .filter((b): b is string => typeof b === 'string' && b.length > 0)
      const { command, args } = buildProbeCommandArgs(probeBinaries)
      const res = await this.#provider.exec(nodeId, command, args, { timeoutMs: 10_000 })
      if (res.exitCode !== 0 || !hasProbeOutputMarker(res.stdout)) {
        const detail = res.stderr.trim()
        const suffix = detail.length > 0 ? `: ${detail}` : ''
        throw new HelmxError(
          'terminal_probe_failed',
          `Failed to probe node '${nodeId}' (exitCode=${res.exitCode ?? 'null'})${suffix}`,
          502,
          { nodeId, exitCode: res.exitCode },
        )
      }
      caps = parseProbeOutput(res.stdout, node.platform ?? 'linux', this.#now())
      // Only cache healthy tmux capabilities; never pin unavailable results so installing
      // or upgrading tmux takes effect on the next probe without waiting for reconnect.
      if (caps.tmuxAvailable) {
        this.#probeCache.set(nodeId, caps)
      } else {
        this.#probeCache.delete(nodeId)
      }
    }

    return {
      nodeId,
      online: true,
      capabilities: caps,
      presets: presets.map((p) => ({
        id: p.id,
        name: p.name,
        ...(p.probeBinary !== undefined ? { probeBinary: p.probeBinary } : {}),
        available:
          caps!.tmuxAvailable &&
          (p.probeBinary === undefined || caps!.installedBinaries[p.probeBinary] === true),
        builtin: p.builtin === true,
      })),
    }
  }

  /** 3. `create` */
  async create(
    input: CreateTerminalInput,
    scope?: TerminalScopeGuardContext,
  ): Promise<{ item: TerminalViewItem; deduplicated: boolean }> {
    // The idempotency key is normalized BEFORE locking so `' req-1'` and `'req-1'` share one lock.
    const requestId = input.requestId?.trim() ?? ''
    const lockKey = requestId.length > 0 ? `create:${requestId}` : 'create:__global__'
    return this.#locks.enqueue(lockKey, async () => {
      const nodeId = input.nodeId.trim()
      const cwd = input.cwd.trim()
      if (nodeId.length === 0 || cwd.length === 0) {
        throw new HelmxError('validation_error', 'nodeId and cwd are required', 400)
      }

      const presets = this.#effectivePresets()
      const presetId = (input.presetId ?? 'shell').trim()
      const preset = presets.find((p) => p.id === presetId)
      if (!preset) {
        throw new HelmxError('not_found', `Terminal preset '${presetId}' not found`, 404, {
          presetId,
        })
      }

      // 1. Enforce Profile.restrictToCwd BEFORE any node probe or remote IO.
      const effectiveScope: TerminalScopeGuardContext | undefined =
        scope !== undefined
          ? {
              ...scope,
              canonicalizePath:
                scope.canonicalizePath ??
                (this.#provider.canonicalizePath
                  ? (n, p) => this.#provider.canonicalizePath!(n, p)
                  : undefined),
            }
          : undefined

      await assertCreateAllowedByScope({
        scope: effectiveScope,
        nodeId,
        cwd,
        commandOverride: input.command,
        presets,
      })

      // 2. Persisted `requestId` deduplication (normalized key).
      if (requestId.length > 0) {
        const existing = this.#getSessions().find(
          (s) => s.desiredState === 'open' && s.requestId === requestId,
        )
        if (existing !== undefined) {
          assertTerminalAccessAllowedByScope(scope, existing)
          return { item: this.#toViewItem(existing), deduplicated: true }
        }
      }

      // 3. Validate command, args, env (blocking reserved keys & NUL bytes), title.
      const validatedCmd = validateCommandAndArgs(
        input.command ?? preset.command,
        input.args ?? preset.args,
      )
      let selectedModel: string | undefined
      if (input.model !== undefined) {
        selectedModel = validateTerminalModel(input.model)
        if (!preset.modelFlag) {
          throw new HelmxError(
            'validation_error',
            `Preset '${preset.id}' does not support model selection (no modelFlag configured)`,
            400,
            { presetId: preset.id, model: selectedModel },
          )
        }
        validatedCmd.args = injectModelFlagArgs(validatedCmd.args, preset.modelFlag, selectedModel)
      }
      const mergedEnv = validateEnvMap({
        ...(preset.env ?? {}),
        ...(input.env ?? {}),
      })
      const title = validateTerminalTitle(
        input.title ?? `${preset.name} (${cwd.split('/').filter(Boolean).pop() || cwd})`,
      )

      // 4. Atomic capacity admission: the open count PLUS in-flight provisioning is checked and a
      //    slot is reserved in the same synchronous turn, so concurrent creates with different
      //    requestIds can never overshoot MAX_TERMINALS while awaiting remote IO.
      const openCount = this.#getSessions().filter((s) => s.desiredState === 'open').length
      if (openCount + this.#provisioning >= MAX_TERMINALS) {
        throw new HelmxError(
          'validation_error',
          `Maximum of ${MAX_TERMINALS} active terminals reached`,
          400,
        )
      }
      this.#provisioning += 1
      let spawnedSessionName: string | undefined
      try {
        // 5. Node platform & tmux capability check.
        const node = this.#provider.getNodeInfo(nodeId)
        if (!node) {
          throw new HelmxError('not_found', `Compute node '${nodeId}' not found`, 404, { nodeId })
        }
        if (node.platform === 'win32') {
          throw new HelmxError(
            'terminal_platform_unsupported',
            'Persistent terminals are not supported on native win32 nodes; target a Linux, macOS, or WSL2 node instead.',
            400,
            { nodeId, platform: 'win32' },
          )
        }
        if (!node.online) {
          throw new HelmxError('node_offline', `Compute node '${nodeId}' is offline`, 409, { nodeId })
        }

        const probeResult = await this.probeNode({ nodeId })
        if (!probeResult.capabilities.tmuxAvailable) {
          throw new HelmxError(
            'terminal_tmux_unavailable',
            probeResult.capabilities.errorMessage ??
              `tmux (>= 3.0) is unavailable on node '${nodeId}'`,
            409,
            { nodeId, capabilities: probeResult.capabilities },
          )
        }

        // 6. Spawn isolated tmux session with pure-argv `new-session` and owner tags.
        const id = `term_${randomBytes(6).toString('hex')}`
        const ownerId = this.ownerId
        const tmuxSessionName = generateTmuxSessionName(id)
        const cols = clampCols(input.cols)
        const rows = clampRows(input.rows)

        // Default COLORTERM=truecolor so headless Hub/node daemons still expose 24-bit color
        // to CLI/TUI apps (user/preset env takes precedence), and inject ONLY HELMX_TERMINAL_ID
        // and HELMX_TMUX_SOCKET (never user tokens).
        const launchEnv: Record<string, string> = {
          COLORTERM: 'truecolor',
          ...(mergedEnv ?? {}),
          HELMX_TERMINAL_ID: id,
          HELMX_TMUX_SOCKET: tmuxSocketName(ownerId),
        }

        const newSessionArgs = buildNewSessionArgs({
          ownerId,
          sessionName: tmuxSessionName,
          cwd,
          cols,
          rows,
          env: launchEnv,
          command: validatedCmd.command,
          args: validatedCmd.args,
        })

        const spawnRes = await this.#provider.exec(nodeId, 'tmux', newSessionArgs, {
          cwd,
          timeoutMs: 15_000,
        })
        if (spawnRes.exitCode !== 0) {
          throw new HelmxError(
            'terminal_create_failed',
            `Failed to start tmux session on node '${nodeId}': ${spawnRes.stderr.trim() || `exit ${spawnRes.exitCode}`}`,
            500,
            { nodeId, stderr: spawnRes.stderr },
          )
        }
        spawnedSessionName = tmuxSessionName

        // Stamp ownership & remain-on-exit (required: a failed stamp aborts the create).
        await this.#stampSessionOptions(nodeId, tmuxSessionName, id, ownerId, probeResult.capabilities)

        const session: TerminalSession = {
          id,
          nodeId,
          cwd,
          title,
          presetId: preset.id,
          tmuxSessionName,
          ownerId,
          generation: 1,
          ...(requestId.length > 0 ? { requestId } : {}),
          ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
          createdAt: this.#now(),
          desiredState: 'open',
          ...(selectedModel !== undefined ? { model: selectedModel } : {}),
        }
        const launch: TerminalLaunchConfig = {
          ...(validatedCmd.command !== undefined ? { command: validatedCmd.command } : {}),
          ...(validatedCmd.args !== undefined ? { args: validatedCmd.args } : {}),
          ...(mergedEnv !== undefined && Object.keys(mergedEnv).length > 0
            ? { env: mergedEnv }
            : {}),
        }

        // Public session record + private launch configuration are persisted under one write lock.
        await this.#mutateSessions(
          (current) => [...current, session],
          (currentLaunch) => ({
            ...currentLaunch,
            sessions: { ...currentLaunch.sessions, [id]: launch },
          }),
        )

        const actor = this.#ensureActor(session, probeResult.capabilities, launch)
        // The session is live on the node once persisted; attach failures surface as `offline`
        // runtime state and the actor reconnects on its own instead of failing the create.
        await actor.attach().catch(() => undefined)
        this.#publishSummary()

        return { item: this.#toViewItem(session), deduplicated: false }
      } catch (err) {
        // Provisioning compensation: a session that reached the node but was never persisted must
        // not linger as an orphan tmux session invisible to `list`.
        if (spawnedSessionName !== undefined) {
          await this.#provider
            .exec(
              nodeId,
              'tmux',
              buildKillSessionArgs(this.#ownerId, spawnedSessionName),
              { timeoutMs: 10_000 },
            )
            .catch(() => undefined)
        }
        throw err
      } finally {
        this.#provisioning -= 1
      }
    })
  }

  /** 4. `read` */
  async read(
    input: ReadTerminalInput,
    scope?: TerminalScopeGuardContext,
  ): Promise<TerminalReadResult> {
    const session = this.#requireOpenSession(input.id)
    assertTerminalAccessAllowedByScope(scope, session)
    const actor = this.#ensureActor(session)
    return actor.readOutput({
      lines: input.lines,
      ansi: input.ansi,
      offset: input.offset,
      grep: input.grep,
      caseSensitive: input.caseSensitive,
      contextLines: input.contextLines,
    })
  }

  /** 5. `send` */
  async send(
    input: SendTerminalInput,
    scope?: TerminalScopeGuardContext,
    callerSignal?: AbortSignal,
  ): Promise<SendResult> {
    // In-flight dedup: a retry sharing an in-progress requestId waits for its outcome instead of
    // writing the same keystrokes twice; it only re-executes if the first attempt failed.
    const dedupKey =
      input.requestId && input.requestId.trim().length > 0
        ? `${input.id.trim()}:${input.requestId.trim()}`
        : undefined
    if (dedupKey !== undefined) {
      const inFlight = this.#inFlightSends.get(dedupKey)
      if (inFlight !== undefined) {
        try {
          const first = await inFlight
          return { ...first, deduplicated: true }
        } catch {
          // First attempt failed: fall through and execute this retry.
        }
      }
    }

    const sendId = randomUUID()
    this.#activeSends.set(sendId, { sendId, terminalId: input.id.trim() })
    const run = this.#locks.enqueue(`term:${input.id.trim()}`, async () => {
      const session = this.#requireOpenSession(input.id)
      assertTerminalAccessAllowedByScope(scope, session)

      if (
        input.expectedGeneration !== undefined &&
        input.expectedGeneration !== session.generation
      ) {
        throw new HelmxError(
          'terminal_generation_conflict',
          `Generation conflict on terminal '${session.id}': expected ${input.expectedGeneration}, current ${session.generation}`,
          409,
          {
            id: session.id,
            expectedGeneration: input.expectedGeneration,
            currentGeneration: session.generation,
          },
        )
      }

      if (
        input.bracketedPaste !== undefined &&
        input.bracketedPaste !== 'auto' &&
        typeof input.bracketedPaste !== 'boolean'
      ) {
        throw new HelmxError(
          'validation_error',
          "bracketedPaste must be 'auto', true, or false",
          400,
        )
      }

      if (input.enterDelayMs !== undefined) {
        if (
          !Number.isFinite(input.enterDelayMs) ||
          !Number.isInteger(input.enterDelayMs) ||
          input.enterDelayMs < 0 ||
          input.enterDelayMs > MAX_ENTER_DELAY_MS
        ) {
          throw new HelmxError(
            'validation_error',
            `enterDelayMs must be an integer between 0 and ${MAX_ENTER_DELAY_MS}`,
            400,
            { enterDelayMs: input.enterDelayMs },
          )
        }
      }

      if (input.text !== undefined) {
        const byteLen = utf8Encoder.encode(input.text).length
        if (byteLen > MAX_SEND_TEXT_BYTES) {
          throw new HelmxError(
            'validation_error',
            `text exceeds maximum limit of ${MAX_SEND_TEXT_BYTES} bytes`,
            400,
          )
        }
      }

      if (input.keys !== undefined) {
        if (input.keys.length > MAX_SEND_KEYS) {
          throw new HelmxError(
            'validation_error',
            `keys exceeds maximum count of ${MAX_SEND_KEYS}`,
            400,
          )
        }
        for (const key of input.keys) {
          if (!isAllowedNamedKey(key)) {
            throw new HelmxError(
              'validation_error',
              `Key '${key}' is not in the allowed named-key allowlist`,
              400,
              { key },
            )
          }
        }
      }

      if (input.steps !== undefined) {
        if (
          !Array.isArray(input.steps) ||
          input.steps.length < 1 ||
          input.steps.length > MAX_SEND_STEPS
        ) {
          throw new HelmxError(
            'validation_error',
            `steps must contain between 1 and ${MAX_SEND_STEPS} items`,
            400,
          )
        }
        let totalDelayMs = 0
        for (let i = 0; i < input.steps.length; i += 1) {
          const step = input.steps[i]
          if (step === null || typeof step !== 'object' || Array.isArray(step)) {
            throw new HelmxError('validation_error', `steps[${i}] must be an object`, 400)
          }
          const hasStepText = typeof step.text === 'string' && step.text.length > 0
          const hasStepKey = typeof step.key === 'string' && step.key.length > 0
          const hasStepDelay = step.delayMs !== undefined
          if (!hasStepText && !hasStepKey && !hasStepDelay) {
            throw new HelmxError(
              'validation_error',
              `steps[${i}] must specify at least one of text, key, or delayMs`,
              400,
              { index: i },
            )
          }
          if (step.text !== undefined) {
            if (typeof step.text !== 'string') {
              throw new HelmxError('validation_error', `steps[${i}].text must be a string`, 400)
            }
            if (utf8Encoder.encode(step.text).length > MAX_SEND_STEP_TEXT_BYTES) {
              throw new HelmxError(
                'validation_error',
                `steps[${i}].text exceeds maximum limit of ${MAX_SEND_STEP_TEXT_BYTES} bytes`,
                400,
                { index: i },
              )
            }
          }
          if (step.key !== undefined) {
            if (typeof step.key !== 'string' || !isAllowedNamedKey(step.key)) {
              throw new HelmxError(
                'validation_error',
                `steps[${i}].key '${String(step.key)}' is not in the allowed named-key allowlist`,
                400,
                { index: i, key: step.key },
              )
            }
          }
          if (step.delayMs !== undefined) {
            if (
              !Number.isFinite(step.delayMs) ||
              !Number.isInteger(step.delayMs) ||
              step.delayMs < 0 ||
              step.delayMs > MAX_STEP_DELAY_MS
            ) {
              throw new HelmxError(
                'validation_error',
                `steps[${i}].delayMs must be an integer between 0 and ${MAX_STEP_DELAY_MS}`,
                400,
                { index: i, delayMs: step.delayMs },
              )
            }
            totalDelayMs += step.delayMs
          }
        }
        if (totalDelayMs > MAX_SEND_STEPS_TOTAL_DELAY_MS) {
          throw new HelmxError(
            'validation_error',
            `Total delay across steps (${totalDelayMs}ms) exceeds maximum limit of ${MAX_SEND_STEPS_TOTAL_DELAY_MS}ms`,
            400,
            { totalDelayMs, maxTotalDelayMs: MAX_SEND_STEPS_TOTAL_DELAY_MS },
          )
        }
      }

      const hasText = input.text !== undefined && input.text.length > 0
      const hasEnter = input.enter === true
      const hasKeys = input.keys !== undefined && input.keys.length > 0
      const hasSteps = input.steps !== undefined && input.steps.length > 0
      if (!hasText && !hasEnter && !hasKeys && !hasSteps) {
        throw new HelmxError(
          'validation_error',
          'At least one of text, enter, keys, or steps must be provided',
          400,
        )
      }

      // 10-minute / 200-entry LRU requestId dedup (generation-scoped like the previous contract).
      const settledKey = dedupKey !== undefined ? `${dedupKey}:${session.generation}` : undefined
      if (settledKey !== undefined && this.#sendDedup.has(settledKey)) {
        return {
          id: session.id,
          accepted: true,
          deduplicated: true,
          generation: session.generation,
        }
      }

      const actor = this.#ensureActor(session)
      const linked = linkAbortSignals([callerSignal, this.#stopController.signal])
      try {
        await actor.sendInput({
          text: input.text,
          enter: input.enter,
          keys: input.keys,
          bracketedPaste: input.bracketedPaste,
          enterDelayMs: input.enterDelayMs,
          steps: input.steps,
          humanInteraction: false,
          signal: linked.signal,
        })
      } finally {
        linked.cleanup()
      }

      if (settledKey !== undefined) {
        this.#sendDedup.record(settledKey)
      }

      return {
        id: session.id,
        accepted: true,
        deduplicated: false,
        generation: session.generation,
      }
    })

    if (dedupKey !== undefined) {
      this.#inFlightSends.set(dedupKey, run)
    }
    try {
      return await run
    } finally {
      this.#activeSends.delete(sendId)
      if (dedupKey !== undefined && this.#inFlightSends.get(dedupKey) === run) {
        this.#inFlightSends.delete(dedupKey)
      }
    }
  }

  /** 6. `wait` */
  async wait(
    input: WaitTerminalInput,
    scope?: TerminalScopeGuardContext,
    callerSignal?: AbortSignal,
  ): Promise<TerminalWaitResult> {
    const session = this.#requireOpenSession(input.id)
    assertTerminalAccessAllowedByScope(scope, session)

    const timeoutMs = input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
    if (
      !Number.isFinite(timeoutMs) ||
      timeoutMs < 100 ||
      timeoutMs > MAX_WAIT_TIMEOUT_MS
    ) {
      throw new HelmxError(
        'validation_error',
        `wait timeoutMs must be between 100 and ${MAX_WAIT_TIMEOUT_MS}`,
        400,
        { timeoutMs },
      )
    }

    let matchText: string | undefined
    if (input.matchText !== undefined) {
      if (
        typeof input.matchText !== 'string' ||
        input.matchText.length < 1 ||
        input.matchText.length > MAX_WAIT_MATCH_TEXT_LENGTH
      ) {
        throw new HelmxError(
          'validation_error',
          `wait matchText must be between 1 and ${MAX_WAIT_MATCH_TEXT_LENGTH} characters`,
          400,
        )
      }
      matchText = input.matchText
    }
    const matchCaseSensitive = input.matchCaseSensitive === true

    const defaultTargets =
      matchText !== undefined ? MATCH_TEXT_DEFAULT_WAIT_TARGETS : DEFAULT_WAIT_TARGETS
    const targets = new Set<TerminalWaitTarget>(
      input.targets && input.targets.length > 0 ? input.targets : defaultTargets,
    )
    const actor = this.#ensureActor(session)
    const includeTailLines = input.includeTailLines ?? 0

    const buildResult = (
      status: TerminalWaitResult['status'],
      matchedTarget?: TerminalWaitMatchedTarget,
      matchedLine?: string,
    ): TerminalWaitResult => {
      const rt = actor.getDetailedRuntime()
      const tail =
        includeTailLines > 0
          ? this.#redact(actor.getRingBufferText(includeTailLines).content)
          : undefined
      return {
        id: session.id,
        status,
        ...(matchedTarget !== undefined ? { matchedTarget } : {}),
        ...(matchedLine !== undefined ? { matchedLine } : {}),
        processState: rt.processState,
        agentSignal: rt.agentSignal,
        generation: actor.session.generation,
        ...(tail !== undefined ? { tail } : {}),
      }
    }

    if (callerSignal?.aborted || this.#stopController.signal.aborted) {
      return buildResult('cancelled')
    }

    // Refresh tmux metadata on demand to bypass ~1Hz subscription throttling.
    if (actor.isPipeAttached) {
      await actor.refreshMetadata().catch(() => undefined)
    }

    const checkMatch = (): TerminalWaitTarget | undefined => {
      const rt = actor.getDetailedRuntime()
      if (targets.has('exited') && rt.processState === 'exited') return 'exited'
      if (targets.has('offline') && rt.processState === 'offline') return 'offline'
      if (targets.has('needs_attention') && rt.agentSignal.kind === 'needs_attention') {
        return 'needs_attention'
      }
      if (targets.has('idle_hint') && rt.agentSignal.kind === 'idle_hint' && !actor.isInSendGrace()) {
        return 'idle_hint'
      }
      return undefined
    }

    if (matchText !== undefined) {
      const ringHit = findMatchingTextLine(
        actor.getRingBufferLines(50),
        matchText,
        matchCaseSensitive,
        this.#redact,
      )
      if (ringHit !== undefined) {
        return buildResult('matched', 'match_text', ringHit)
      }
      if (actor.isPipeAttached) {
        const screenLines = await actor.captureVisibleScreenLines().catch(() => [])
        const screenHit = findMatchingTextLine(screenLines, matchText, matchCaseSensitive, this.#redact)
        if (screenHit !== undefined) {
          return buildResult('matched', 'match_text', screenHit)
        }
      }
    }

    const immediate = checkMatch()
    if (immediate !== undefined) {
      return buildResult('matched', immediate)
    }

    const waitId = randomUUID()
    this.#activeWaits.set(waitId, {
      waitId,
      terminalId: session.id,
      nodeId: session.nodeId,
    })

    return new Promise<TerminalWaitResult>((resolve) => {
      let settled = false
      let refreshInFlight = false

      const finish = (
        status: TerminalWaitResult['status'],
        matchedTarget?: TerminalWaitMatchedTarget,
        matchedLine?: string,
      ): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearInterval(metaRefreshTimer)
        unsubState()
        unsubOutput?.()
        callerSignal?.removeEventListener('abort', onAbort)
        this.#stopController.signal.removeEventListener('abort', onAbort)
        this.#activeWaits.delete(waitId)
        resolve(buildResult(status, matchedTarget, matchedLine))
      }

      const onAbort = (): void => finish('cancelled')
      const unsubState = actor.subscribeState(() => {
        const hit = checkMatch()
        if (hit !== undefined) finish('matched', hit)
      })
      const unsubOutput =
        matchText !== undefined
          ? actor.subscribeOutput((lines) => {
              const lineHit = findMatchingTextLine(lines, matchText, matchCaseSensitive, this.#redact)
              if (lineHit !== undefined) {
                finish('matched', 'match_text', lineHit)
              }
            })
          : undefined

      // On-demand metadata refresh while wait() is active: bypasses tmux's ~1Hz subscription
      // throttling, detects `pane_dead` transitions, and inspects rendered TUI screens for `matchText`.
      const metaRefreshTimer = setInterval(() => {
        if (settled || refreshInFlight || !actor.isPipeAttached) return
        refreshInFlight = true
        void (async () => {
          try {
            await actor.refreshMetadata().catch(() => undefined)
            if (!settled && matchText !== undefined && actor.isPipeAttached) {
              const screenLines = await actor.captureVisibleScreenLines().catch(() => [])
              const screenHit = findMatchingTextLine(screenLines, matchText, matchCaseSensitive, this.#redact)
              if (screenHit !== undefined) {
                finish('matched', 'match_text', screenHit)
                return
              }
            }
          } finally {
            refreshInFlight = false
            if (!settled) {
              const hit = checkMatch()
              if (hit !== undefined) finish('matched', hit)
            }
          }
        })()
      }, 250)
      metaRefreshTimer.unref?.()

      const timer = setTimeout(() => {
        finish('timeout')
      }, timeoutMs)
      timer.unref?.()

      callerSignal?.addEventListener('abort', onAbort, { once: true })
      this.#stopController.signal.addEventListener('abort', onAbort, { once: true })

      // Re-check after attaching listeners in case abort/output/state raced synchronously.
      if (callerSignal?.aborted || this.#stopController.signal.aborted) {
        finish('cancelled')
        return
      }
      if (matchText !== undefined) {
        const postRingHit = findMatchingTextLine(
          actor.getRingBufferLines(50),
          matchText,
          matchCaseSensitive,
          this.#redact,
        )
        if (postRingHit !== undefined) {
          finish('matched', 'match_text', postRingHit)
          return
        }
      }
      const postHit = checkMatch()
      if (postHit !== undefined) {
        finish('matched', postHit)
      }
    })
  }

  /** 7. `restart` */
  async restart(
    input: { id: string; expectedGeneration?: number },
    scope?: TerminalScopeGuardContext,
  ): Promise<{ item: TerminalViewItem }> {
    return this.#locks.enqueue(`term:${input.id}`, async () => {
      const sessions = this.#getSessions()
      const idx = sessions.findIndex((s) => s.id === input.id && s.desiredState === 'open')
      if (idx === -1) {
        throw new HelmxError('not_found', `Terminal '${input.id}' not found`, 404, {
          id: input.id,
        })
      }
      const session = sessions[idx]!
      assertTerminalAccessAllowedByScope(scope, session)

      if (
        input.expectedGeneration !== undefined &&
        input.expectedGeneration !== session.generation
      ) {
        throw new HelmxError(
          'terminal_generation_conflict',
          `Generation conflict on terminal '${session.id}': expected ${input.expectedGeneration}, current ${session.generation}`,
          409,
          {
            id: session.id,
            expectedGeneration: input.expectedGeneration,
            currentGeneration: session.generation,
          },
        )
      }

      const node = this.#provider.getNodeInfo(session.nodeId)
      if (!node?.online) {
        throw new HelmxError('node_offline', `Compute node '${session.nodeId}' is offline`, 409, {
          nodeId: session.nodeId,
        })
      }

      const probe = await this.probeNode({ nodeId: session.nodeId })
      if (!probe.capabilities.tmuxAvailable) {
        throw new HelmxError(
          'terminal_tmux_unavailable',
          probe.capabilities.errorMessage ?? 'tmux is unavailable',
          409,
        )
      }

      // Launch configuration lives in the private `launch` doc so `restart` respawns the same
      // program, arguments, and environment without them ever reaching a public doc.
      const launch = this.#getLaunch().sessions[session.id]
      const launchEnv: Record<string, string> = {
        COLORTERM: 'truecolor',
        ...(launch?.env ?? {}),
        HELMX_TERMINAL_ID: session.id,
        HELMX_TMUX_SOCKET: tmuxSocketName(session.ownerId),
      }

      const respawnRes = await this.#provider.exec(
        session.nodeId,
        'tmux',
        buildRespawnPaneArgs({
          ownerId: session.ownerId,
          target: session.tmuxSessionName,
          cwd: session.cwd,
          env: launchEnv,
          command: launch?.command,
          args: launch?.args,
        }),
        { cwd: session.cwd, timeoutMs: 15_000 },
      )

      if (respawnRes.exitCode !== 0) {
        // Session may have been removed on tmux server; recreate cleanly.
        const recreateRes = await this.#provider.exec(
          session.nodeId,
          'tmux',
          buildNewSessionArgs({
            ownerId: session.ownerId,
            sessionName: session.tmuxSessionName,
            cwd: session.cwd,
            env: launchEnv,
            command: launch?.command,
            args: launch?.args,
          }),
          { cwd: session.cwd, timeoutMs: 15_000 },
        )
        if (recreateRes.exitCode !== 0) {
          throw new HelmxError(
            'terminal_restart_failed',
            `Failed to restart terminal '${session.id}': ${recreateRes.stderr.trim() || `exit ${recreateRes.exitCode}`}`,
            500,
          )
        }
        await this.#stampSessionOptions(
          session.nodeId,
          session.tmuxSessionName,
          session.id,
          session.ownerId,
          probe.capabilities,
        )
      }

      const updated: TerminalSession = {
        ...session,
        generation: session.generation + 1,
      }
      await this.#mutateSessions((current) =>
        current.map((s) => (s.id === session.id ? updated : s)),
      )

      const actor = this.#ensureActor(updated, probe.capabilities, launch)
      actor.updateSession(updated)
      actor.markProcessState('running', { exitCode: null })
      if (!actor.isPipeAttached) {
        await actor.attach()
      } else {
        await actor.refreshMetadata().catch(() => undefined)
      }
      this.#publishSummary()

      return { item: this.#toViewItem(updated) }
    })
  }

  /** 8. `rename` */
  async rename(
    input: { id: string; title: string },
    scope?: TerminalScopeGuardContext,
  ): Promise<{ item: TerminalViewItem }> {
    const title = validateTerminalTitle(input.title)
    return this.#locks.enqueue(`term:${input.id}`, async () => {
      const sessions = this.#getSessions()
      const idx = sessions.findIndex((s) => s.id === input.id && s.desiredState === 'open')
      if (idx === -1) {
        throw new HelmxError('not_found', `Terminal '${input.id}' not found`, 404, {
          id: input.id,
        })
      }
      const session = sessions[idx]!
      assertTerminalAccessAllowedByScope(scope, session)

      const updated: TerminalSession = { ...session, title }
      await this.#mutateSessions((current) =>
        current.map((s) => (s.id === session.id ? updated : s)),
      )
      this.#actors.get(session.id)?.updateSession(updated)

      return { item: this.#toViewItem(updated) }
    })
  }

  /** 9. `close` */
  async close(
    input: { id: string },
    scope?: TerminalScopeGuardContext,
  ): Promise<{ id: string; closed: boolean; tombstoned: boolean }> {
    return this.#locks.enqueue(`term:${input.id.trim()}`, async () => {
      const sessions = this.#getSessions()
      const idx = sessions.findIndex((s) => s.id === input.id.trim())
      if (idx === -1) {
        throw new HelmxError('not_found', `Terminal '${input.id}' not found`, 404, {
          id: input.id,
        })
      }
      const session = sessions[idx]!
      assertTerminalAccessAllowedByScope(scope, session)

      const actor = this.#actors.get(session.id)
      if (actor !== undefined) {
        actor.dispose(1000, 'terminal_closed')
        this.#actors.delete(session.id)
      }

      // The record is deleted ONLY once the remote session is confirmed gone (killed or absent).
      // Offline nodes or unconfirmed kills keep a `closing` tombstone that `reconcile()` retries.
      const status: RemoteKillStatus = this.#provider.getNodeInfo(session.nodeId)?.online
        ? await this.#killOwnedRemoteSession(session)
        : 'unconfirmed'
      if (status === 'unconfirmed') {
        await this.#mutateSessions((current) =>
          current.map((s) => (s.id === session.id ? { ...s, desiredState: 'closing' } : s)),
        )
        this.#publishSummary()
        return { id: session.id, closed: true, tombstoned: true }
      }

      await this.#removeSessions(new Set([session.id]))
      this.#publishSummary()
      return { id: session.id, closed: true, tombstoned: false }
    })
  }

  /** 18. `clear`: authoritative tmux clear-history + re-hydrate (safe in alternateScreen). */
  async clear(
    input: { id: string },
    scope?: TerminalScopeGuardContext,
  ): Promise<TerminalClearResult> {
    return this.#locks.enqueue(`term:${input.id}`, async () => {
      const session = this.getOpenSession(input.id, scope)
      const node = this.#provider.getNodeInfo(session.nodeId)
      if (!node?.online) {
        throw new HelmxError(
          'node_offline',
          `Compute node '${session.nodeId}' is offline; cannot clear terminal '${session.id}'`,
          409,
          { id: session.id, nodeId: session.nodeId },
        )
      }
      const actor = this.#ensureActor(session)
      if (!actor.isPipeAttached) {
        await actor.attach()
      }
      const result = await actor.clearScreen()
      return {
        id: session.id,
        clearedHistory: result.clearedHistory,
        alternateScreen: result.alternateScreen,
      }
    })
  }

  /** 19. `prune_exited`: close exited terminals in scope (optionally filtered by nodeId / clean exit). */
  async pruneExited(
    input?: { nodeId?: string; onlyClean?: boolean },
    scope?: TerminalScopeGuardContext,
  ): Promise<TerminalPruneExitedResult> {
    const listed = this.list({ nodeId: input?.nodeId }, scope).items
    const onlyClean = input?.onlyClean === true
    const candidates = listed.filter((item) => {
      if (item.processState !== 'exited') return false
      if (onlyClean && item.exitCode !== 0) return false
      return true
    })
    const skippedCount = Math.max(0, listed.length - candidates.length)
    const closedIds: string[] = []
    const tombstonedIds: string[] = []
    for (const item of candidates) {
      try {
        const res = await this.close({ id: item.id }, scope)
        if (res.tombstoned) {
          tombstonedIds.push(item.id)
        } else if (res.closed) {
          closedIds.push(item.id)
        }
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'not_found') {
          continue
        }
        throw err
      }
    }
    return { closedIds, tombstonedIds, skippedCount }
  }

  /** Resolve verified `(nodeId, cwd)` for an open terminal session (capability bridge for `builtin:changes`). */
  resolveWorkspace(
    terminalId: string,
  ): { id: string; nodeId: string; cwd: string; title: string } | undefined {
    const cleanId = terminalId.trim()
    if (cleanId.length === 0) return undefined
    const session = this.#getSessions().find(
      (s) => s.id === cleanId && s.desiredState === 'open',
    )
    if (session === undefined || session.cwd.trim() === '') return undefined
    return {
      id: session.id,
      nodeId: session.nodeId,
      cwd: session.cwd,
      title: session.title,
    }
  }

  /** 10. `presets_list` (public projection: never carries `command` / `args` / `env`). */
  presetsList(): { items: TerminalPublicPreset[] } {
    return { items: this.#effectivePresets().map(toPublicPreset) }
  }

  /** Effective presets with their private launch configuration joined back in (internal use only). */
  #effectivePresets(): TerminalPreset[] {
    return mergePresets(this.#presetsDoc.get(), this.#getLaunch().presets)
  }

  /** 11. `preset_save`: public metadata in `presets`, launch configuration in the private `launch` doc. */
  async presetSave(input: PresetSaveInput): Promise<{ item: TerminalPublicPreset }> {
    return this.#locks.enqueue('__presets_doc__', async () => {
      const { nextDoc, nextLaunch, saved } = savePresetInDoc(
        this.#presetsDoc.get(),
        input,
        this.#getLaunch().presets,
      )
      this.#presetsDoc.set(nextDoc)
      this.#launchDoc.set({ ...this.#getLaunch(), presets: nextLaunch })
      await Promise.all([this.#presetsDoc.flush(), this.#launchDoc.flush()])
      this.#syncActorPresetPolicies()
      return { item: saved }
    })
  }

  /** 12. `preset_delete`: removes the override from both the public and the private doc. */
  async presetDelete(input: {
    id: string
  }): Promise<{ id: string; deleted: boolean; resetToBuiltin: boolean }> {
    return this.#locks.enqueue('__presets_doc__', async () => {
      const currentLaunch = this.#getLaunch()
      const { nextDoc, nextLaunch, deleted, resetToBuiltin } = deletePresetFromDoc(
        this.#presetsDoc.get(),
        input.id,
        currentLaunch.presets,
      )
      this.#presetsDoc.set(nextDoc)
      this.#launchDoc.set({ ...currentLaunch, presets: nextLaunch })
      await Promise.all([this.#presetsDoc.flush(), this.#launchDoc.flush()])
      this.#syncActorPresetPolicies()
      return { id: input.id.trim(), deleted, resetToBuiltin }
    })
  }

  /** 13. `complete_terminals` */
  completeTerminals(
    input?: { query?: string; limit?: number; nodeId?: string },
    scope?: TerminalScopeGuardContext,
  ): { items: TerminalCompletionItem[] } {
    const query = (input?.query ?? '').trim().toLowerCase()
    const limit = Math.max(1, Math.min(50, Math.floor(input?.limit ?? 20)))
    const listed = this.list({ nodeId: input?.nodeId }, scope).items

    const matched = listed.filter((item) => {
      if (query.length === 0) return true
      return (
        item.title.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query) ||
        item.nodeId.toLowerCase().includes(query) ||
        item.cwd.toLowerCase().includes(query) ||
        item.presetId.toLowerCase().includes(query)
      )
    })

    // Prioritize terminals needing attention or unread at the top.
    matched.sort((a, b) => {
      const score = (x: TerminalViewItem): number =>
        x.agentSignal.kind === 'needs_attention' ? 3 : x.unreadAttention ? 2 : x.processState === 'running' ? 1 : 0
      return score(b) - score(a) || b.createdAt - a.createdAt
    })

    return {
      items: matched.slice(0, limit).map((item) => ({
        id: item.id,
        label: item.title,
        insertText: '',
        hint: `${item.nodeId} · ${item.cwd} · ${item.processState}`,
        icon: 'terminal',
        reference: {
          provider: TERMINAL_PLUGIN_ID,
          id: item.id,
          label: item.title,
          hint: `${item.nodeId} · ${item.cwd}`,
          icon: 'terminal',
          target: `screen:${TERMINAL_PLUGIN_ID}/${TERMINAL_SCREEN_ID}?id=${encodeURIComponent(item.id)}`,
        },
      })),
    }
  }

  /** 14. `preset_models`: return curated static models plus safe hardcoded `agy models` live probe. */
  async presetModels(
    input: { presetId: string; nodeId?: string; refresh?: boolean },
    scope?: TerminalScopeGuardContext,
  ): Promise<TerminalPresetModelsResult> {
    const presetId = input.presetId.trim()
    const preset = this.#effectivePresets().find((p) => p.id === presetId)
    if (!preset) {
      throw new HelmxError('not_found', `Terminal preset '${presetId}' not found`, 404, {
        presetId,
      })
    }

    const targetNodeId = input.nodeId?.trim() || 'local'
    if (
      scope?.restricted === true &&
      scope.conversationNodeId !== undefined &&
      targetNodeId !== scope.conversationNodeId
    ) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: probing models on node '${targetNodeId}' is outside conversation node '${scope.conversationNodeId}'`,
        403,
        { nodeId: targetNodeId, conversationNodeId: scope.conversationNodeId },
      )
    }

    if (!preset.modelFlag) {
      return {
        presetId: preset.id,
        supported: false,
        probed: false,
        items: [],
      }
    }

    const staticItems: TerminalPresetModelItem[] = (preset.models ?? []).map((m) => ({
      id: m.id,
      label: m.label,
      source: 'static',
    }))
    const baseMeta = {
      presetId: preset.id,
      supported: true,
      modelFlag: preset.modelFlag,
      ...(preset.defaultModel !== undefined ? { defaultModel: preset.defaultModel } : {}),
    }

    // Hardcoded safe probe ONLY for un-overridden built-in `agy` preset.
    const canProbeAgy = preset.id === 'agy' && preset.command === 'agy'
    if (!canProbeAgy) {
      return {
        ...baseMeta,
        probed: false,
        items: staticItems,
      }
    }

    const node = this.#provider.getNodeInfo(targetNodeId)
    if (!node || !node.online) {
      return {
        ...baseMeta,
        probed: false,
        probeReason: 'node_offline',
        items: staticItems,
      }
    }

    const cacheKey = `${targetNodeId}:${preset.id}`
    if (input.refresh !== true) {
      const cached = this.#modelProbeCache.get(cacheKey)
      if (cached !== undefined && cached.expiresAt > this.#now()) {
        return {
          ...baseMeta,
          probed: true,
          items: cached.items.map((item) => ({ ...item })),
        }
      }
    }

    let inFlight = this.#modelProbeInFlight.get(cacheKey)
    if (inFlight === undefined) {
      inFlight = this.#runAgyModelsProbe(targetNodeId, preset.models, cacheKey).finally(() => {
        if (this.#modelProbeInFlight.get(cacheKey) === inFlight) {
          this.#modelProbeInFlight.delete(cacheKey)
        }
      })
      this.#modelProbeInFlight.set(cacheKey, inFlight)
    }

    const result = await inFlight
    return {
      ...baseMeta,
      probed: result.probed,
      ...(result.probeReason !== undefined ? { probeReason: result.probeReason } : {}),
      items: result.items.map((item) => ({ ...item })),
    }
  }

  async #runAgyModelsProbe(
    nodeId: string,
    staticModels: readonly TerminalPresetModelOption[] | undefined,
    cacheKey: string,
  ): Promise<{ items: TerminalPresetModelItem[]; probed: boolean; probeReason?: string }> {
    const staticItems: TerminalPresetModelItem[] = (staticModels ?? []).map((m) => ({
      id: m.id,
      label: m.label,
      source: 'static',
    }))

    if (!this.#provider.execEnv) {
      return { items: staticItems, probed: false, probeReason: 'exec_env_unavailable' }
    }
    if (this.#stopped || this.#stopController.signal.aborted) {
      return { items: staticItems, probed: false, probeReason: 'plugin_stopped' }
    }

    try {
      const res = await this.#provider.execEnv(
        {
          command: ['agy', 'models'],
          nodeId,
          timeoutMs: PRESET_MODELS_PROBE_TIMEOUT_MS,
        },
        { signal: this.#stopController.signal },
      )
      if (this.#stopped || this.#stopController.signal.aborted) {
        return { items: staticItems, probed: false, probeReason: 'plugin_stopped' }
      }
      if (res.timedOut) {
        return { items: staticItems, probed: false, probeReason: 'timeout' }
      }
      if (!res.ok || (res.exitCode !== null && res.exitCode !== 0)) {
        const lowerOut = res.output.toLowerCase()
        const reason =
          res.exitCode === 127 ||
          lowerOut.includes('enoent') ||
          lowerOut.includes('not found') ||
          lowerOut.includes('no such file')
            ? 'command_not_found'
            : `exit_${res.exitCode ?? 'error'}`
        return { items: staticItems, probed: false, probeReason: reason }
      }
      const parsed = parseAgyModelsOutput(res.output)
      if (parsed.length === 0) {
        return { items: staticItems, probed: false, probeReason: 'empty_output' }
      }
      const merged = mergePresetModelItems(parsed, staticModels)
      this.#modelProbeCache.set(cacheKey, {
        items: merged,
        expiresAt: this.#now() + PRESET_MODELS_CACHE_TTL_MS,
      })
      return { items: merged, probed: true }
    } catch (err) {
      if (err instanceof HelmxError) {
        return { items: staticItems, probed: false, probeReason: err.code }
      }
      const msg = errorMessageOf(err).toLowerCase()
      const reason =
        msg.includes('abort')
          ? 'aborted'
          : msg.includes('enoent') || msg.includes('not found')
            ? 'command_not_found'
            : 'probe_failed'
      return { items: staticItems, probed: false, probeReason: reason }
    }
  }

  /** Look up an open terminal session with `Profile.restrictToCwd` enforcement (for workspace file listing). */
  getOpenSession(id: string, scope?: TerminalScopeGuardContext): TerminalSession {
    const session = this.#requireOpenSession(id)
    assertTerminalAccessAllowedByScope(scope, session)
    return session
  }

  /** Returns all currently tracked session IDs (open and closing tombstones) for orphan cleanup. */
  getSessionIds(): Set<string> {
    return new Set(this.#getSessions().map((s) => s.id))
  }

  // -------------------------------------------------------------------------
  // Reconcile, nodeBusyReason, inUse, and deterministic 5-step stop()
  // -------------------------------------------------------------------------

  /**
   * Reconcile Hub desired sessions against live tmux sessions on online nodes:
   * - Strictly verifies `@helmx_owner === ownerId` AND `@helmx_term_id` matches
   *   a session in Hub `sessions` doc (ignores foreign/unknown sessions);
   * - Cleans up `desiredState: 'closing'` offline tombstones once node returns;
   * - Re-attaches live `open` sessions or marks missing ones `exited` honestly.
   */
  async reconcile(targetNodeId?: string): Promise<void> {
    if (this.#stopped) return
    const allSessions = this.#getSessions()
    const nodeIds = new Set<string>()
    for (const s of allSessions) {
      if (targetNodeId === undefined || s.nodeId === targetNodeId) {
        nodeIds.add(s.nodeId)
      }
    }

    const removedTombstoneIds = new Set<string>()

    for (const nodeId of nodeIds) {
      const node = this.#provider.getNodeInfo(nodeId)
      const nodeSessions = allSessions.filter((s) => s.nodeId === nodeId)

      if (!node?.online) {
        for (const s of nodeSessions) {
          if (s.desiredState === 'open') {
            this.#ensureActor(s).markProcessState('offline')
          }
        }
        continue
      }

      if (node.platform === 'win32') continue

      let caps: NodeTmuxCapabilities
      try {
        caps = (await this.probeNode({ nodeId })).capabilities
      } catch {
        continue
      }
      if (!caps.tmuxAvailable) continue

      const listRes = await this.#provider
        .exec(nodeId, 'tmux', buildListSessionsArgs(this.ownerId), { timeoutMs: 10_000 })
        .catch(() => ({ stdout: '', stderr: '', exitCode: 1 }))

      // Strictly index ONLY sessions carrying our exact `@helmx_owner === this.ownerId`.
      const ownedByTermId = new Map<string, ReturnType<typeof parseListSessionsOutput>[number]>()
      if (listRes.exitCode === 0) {
        for (const entry of parseListSessionsOutput(listRes.stdout)) {
          if (entry.ownerId !== this.ownerId) continue
          if (entry.terminalId.length === 0) continue
          ownedByTermId.set(entry.terminalId, entry)
        }
      }

      for (const session of nodeSessions) {
        const remote = ownedByTermId.get(session.id)

        if (session.desiredState === 'closing') {
          // Tombstones are retired only when the remote session is confirmed gone: a failed
          // `list-sessions` (exitCode !== 0) or `kill-session` keeps the tombstone for the next
          // reconcile pass instead of silently abandoning a live tmux session.
          if (listRes.exitCode !== 0) continue
          if (remote !== undefined && remote.ownerId === this.ownerId) {
            const killRes = await this.#provider
              .exec(nodeId, 'tmux', buildKillSessionArgs(this.ownerId, remote.sessionName), {
                timeoutMs: 10_000,
              })
              .catch(() => ({ stdout: '', stderr: '', exitCode: 1 }))
            if (killRes.exitCode !== 0) continue
          }
          removedTombstoneIds.add(session.id)
          continue
        }

        const actor = this.#ensureActor(session, caps)
        actor.updateCapabilities(caps)

        if (remote === undefined) {
          // Session vanished on node: honestly mark exited (never silently re-run CLI agents).
          actor.detach()
          actor.markProcessState('exited')
          continue
        }

        if (remote.paneDead) {
          actor.markProcessState('exited', { exitCode: remote.exitCode })
        } else {
          // The exit code of a previous run must not outlive the recovery.
          actor.markProcessState('running', { exitCode: null })
        }
        await actor.attach().catch(() => undefined)
      }
    }

    if (removedTombstoneIds.size > 0) {
      await this.#removeSessions(removedTombstoneIds)
    }

    this.#publishSummary()
  }

  /**
   * Generic `nodeBusyReason(nodeId)` hook for node auto-upgrade gating:
   * returns busy ONLY when a terminal on `nodeId` has recent real human
   * interaction (`<= 30s`) with an attached client OR an active pending `wait`.
   * Silent background terminals do NOT block node upgrades.
   */
  nodeBusyReason(nodeId: string): string | undefined {
    for (const wait of this.#activeWaits.values()) {
      if (wait.nodeId === nodeId) {
        return `terminal '${wait.terminalId}' has an active wait operation`
      }
    }
    const now = this.#now()
    for (const actor of this.#actors.values()) {
      if (actor.session.nodeId !== nodeId) continue
      if (
        actor.attachedClients > 0 &&
        actor.lastHumanInteractionAt > 0 &&
        now - actor.lastHumanInteractionAt <= ACTIVE_INTERACTION_BUSY_WINDOW_MS
      ) {
        return `terminal '${actor.id}' has recent interactive user input`
      }
    }
    return undefined
  }

  /** Hard-block `liveTasks()` report for in-flight send/step executions. */
  liveTasks(): string[] {
    return [...this.#activeSends.values()].map(
      (entry) => `terminal-send:${entry.terminalId}:${entry.sendId}`,
    )
  }

  /** Soft-block `inUse()` report for plugin disable/reload governance (overridable with `--force`). */
  inUse(): PluginInUseItem[] {
    const items: PluginInUseItem[] = []
    for (const session of this.#getSessions()) {
      if (session.desiredState !== 'open') continue
      const actor = this.#actors.get(session.id)
      const attached = actor?.attachedClients ?? 0
      items.push({
        kind: 'terminal',
        id: session.id,
        label:
          attached > 0
            ? `${session.title} (${session.nodeId}, ${attached} attached client${attached === 1 ? '' : 's'})`
            : `${session.title} (${session.nodeId})`,
      })
    }
    for (const wait of this.#activeWaits.values()) {
      items.push({
        kind: 'terminal_wait',
        id: wait.waitId,
        label: `active wait on terminal ${wait.terminalId}`,
      })
    }
    return items
  }

  /**
   * Deterministic 5-step `stop()` cleanup (NEVER kills any node `tmux` server
   * or user tmux session):
   * 1. Abort plugin-level `AbortController` to cancel all active `wait` calls;
   * 2. Revoke unconsumed channel tickets & close all browser WS clients with `4009 plugin_stopped`;
   * 3. Detach all `TerminalActor`s via `pipe.close()` only (zero `kill-session` / `kill-server`);
   * 4. Clear all reconnect/debounce/silence timers and event subscriptions;
   * 5. Flush `sessions` and `presets` docs.
   */
  async stop(): Promise<void> {
    this.#stopped = true

    // Step 1: abort all active wait actions immediately.
    this.#stopController.abort()

    // Step 2: revoke pending channel tickets & close all browser WS clients with 4009.
    try {
      this.#onRevokeChannels?.()
    } catch {
      // Best effort revoke.
    }
    for (const actor of this.#actors.values()) {
      actor.closeAllClients(4009, 'plugin_stopped')
    }

    // Step 3 & Step 4: detach every actor pipe (never killing tmux) & clear timers/subscriptions.
    for (const actor of this.#actors.values()) {
      actor.dispose(4009, 'plugin_stopped')
    }
    this.#actors.clear()

    while (this.#unsubscribes.length > 0) {
      const unsub = this.#unsubscribes.pop()
      try {
        unsub?.()
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.#sendDedup.clear()
    this.#inFlightSends.clear()
    this.#modelProbeCache.clear()
    this.#modelProbeInFlight.clear()
    await this.#locks.drain()

    // Step 5: flush durable docs (public sessions/presets and the private launch doc).
    await Promise.all([
      this.#sessionsDoc.flush(),
      this.#presetsDoc.flush(),
      this.#launchDoc.flush(),
    ])
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  #getSessions(): TerminalSession[] {
    // Every read is reduced to the public contract, so records left behind by an older `sessions`
    // doc can neither reach a DTO nor be spread back into persistence by a later write.
    return (this.#sessionsDoc.get()?.items ?? []).map(toPublicSession)
  }

  /** Re-publish the public `sessions` doc when persisted records deviate from the public contract. */
  async #normalizeSessionsDoc(): Promise<void> {
    await this.#locks.enqueue('__sessions_doc__', async () => {
      const stored = this.#sessionsDoc.get()?.items ?? []
      const items = stored.map(toPublicSession)
      if (JSON.stringify(stored) === JSON.stringify(items)) return
      this.#sessionsDoc.set({ items })
      await this.#sessionsDoc.flush()
    })
  }

  #getLaunch(): TerminalLaunchDoc {
    const current = this.#launchDoc.get()
    return {
      sessions: { ...(current?.sessions ?? {}) },
      presets: { ...(current?.presets ?? {}) },
    }
  }

  /**
   * Atomically re-read the latest `sessions` doc (and the private `launch` doc when given),
   * apply pure transforms, and flush both under a single serialized write lock so concurrent
   * mutations across different terminals never overwrite each other across async awaits.
   */
  async #mutateSessions(
    updater: (current: TerminalSession[]) => TerminalSession[],
    launchUpdater?: (current: TerminalLaunchDoc) => TerminalLaunchDoc,
  ): Promise<void> {
    await this.#locks.enqueue('__sessions_doc__', async () => {
      this.#sessionsDoc.set({ items: updater(this.#getSessions()) })
      if (launchUpdater !== undefined) {
        this.#launchDoc.set(launchUpdater(this.#getLaunch()))
      }
      await Promise.all([
        this.#sessionsDoc.flush(),
        ...(launchUpdater !== undefined ? [this.#launchDoc.flush()] : []),
      ])
    })
  }

  /** Delete sessions and their private launch configuration in one serialized write. */
  async #removeSessions(ids: ReadonlySet<string>): Promise<void> {
    if (ids.size === 0) return
    const removed = this.#getSessions().filter((s) => ids.has(s.id))
    await this.#mutateSessions(
      (current) => current.filter((s) => !ids.has(s.id)),
      // `sessionsDoc.set` already ran synchronously, so the current list IS the surviving set.
      (launch) => pruneSessionLaunch(launch, new Set(this.#getSessions().map((s) => s.id))),
    )
    if (removed.length > 0 && this.#onSessionsRemoved !== undefined) {
      await Promise.resolve(this.#onSessionsRemoved(removed)).catch(() => undefined)
    }
  }

  #requireOpenSession(id: string): TerminalSession {
    const trimmed = id.trim()
    const found = this.#getSessions().find(
      (s) => s.id === trimmed && s.desiredState === 'open',
    )
    if (!found) {
      throw new HelmxError('not_found', `Terminal '${trimmed}' not found`, 404, { id: trimmed })
    }
    return found
  }

  #ensureActor(
    session: TerminalSession,
    caps?: NodeTmuxCapabilities,
    launch?: TerminalLaunchConfig,
  ): TerminalActor {
    const existing = this.#actors.get(session.id)
    if (existing !== undefined) {
      existing.updateSession(session)
      if (caps !== undefined) existing.updateCapabilities(caps)
      return existing
    }
    const preset = this.#effectivePresets().find((p) => p.id === session.presetId)
    const sessionLaunch = launch ?? this.#getLaunch().sessions[session.id]
    const fallbackCaps: NodeTmuxCapabilities =
      caps ??
      this.#probeCache.get(session.nodeId) ?? {
        platform: this.#provider.getNodeInfo(session.nodeId)?.platform ?? 'linux',
        supported: true,
        tmuxAvailable: true,
        supportsControlMode: true,
        supportsExtendedKeys: false,
        supportsAllowPassthrough: false,
        supportsSubscription: false,
        supportsPauseAfter: false,
        supportsSendKeysHexUtf8: false,
        installedBinaries: {},
        probedAt: 0,
      }

    const actor = new TerminalActor({
      session,
      preset,
      ...(sessionLaunch !== undefined ? { launch: sessionLaunch } : {}),
      capabilities: fallbackCaps,
      provider: this.#provider,
      debounceMs: this.#debounceMs,
      pendingIdleMs: this.#pendingIdleMs,
      sendGraceMs: this.#sendGraceMs,
      silenceMs: this.#silenceMs,
      resizeDebounceMs: this.#resizeDebounceMs,
      timers: this.#timers,
      resolveForegroundPresetPolicy: (cmd) => this.#resolvePresetPolicyForCommand(cmd),
      onStateChange: (_actor, discreteChanged) => {
        if (discreteChanged) this.#publishSummary()
      },
      onClientCountChange: () => {
        this.#publishSummary()
      },
    })
    this.#actors.set(session.id, actor)
    return actor
  }

  #resolvePresetPolicyForCommand(command: string): TerminalPresetPolicy | null {
    const norm = normalizeCommandName(command)
    if (norm.length === 0) return null
    for (const preset of this.#effectivePresets()) {
      if (preset.statusStrategy === undefined || preset.statusStrategy === 'shell') continue
      const candidates = [
        normalizeCommandName(preset.command),
        normalizeCommandName(preset.probeBinary),
        ...(preset.command === undefined && preset.probeBinary === undefined
          ? [normalizeCommandName(preset.id)]
          : []),
      ].filter((c) => c.length > 0)
      if (candidates.includes(norm)) {
        return {
          statusStrategy: preset.statusStrategy,
          ...(preset.blockedPatterns !== undefined
            ? { blockedPatterns: preset.blockedPatterns }
            : {}),
          ...(preset.workingPatterns !== undefined
            ? { workingPatterns: preset.workingPatterns }
            : {}),
        }
      }
    }
    return null
  }

  #syncActorPresetPolicies(): void {
    const presetsById = new Map<string, TerminalPreset>(
      this.#effectivePresets().map((preset) => [preset.id, preset]),
    )
    for (const actor of this.#actors.values()) {
      const preset = presetsById.get(actor.session.presetId)
      if (preset !== undefined) {
        actor.updatePresetPolicy({
          statusStrategy: preset.statusStrategy ?? 'shell',
          blockedPatterns: preset.blockedPatterns,
          workingPatterns: preset.workingPatterns,
        })
      } else {
        actor.refreshRuntimePresetPolicy()
      }
    }
  }

  #toViewItem(session: TerminalSession): TerminalViewItem {
    const node = this.#provider.getNodeInfo(session.nodeId)
    const actor = this.#actors.get(session.id)
    const rt: TerminalDetailedRuntime = actor
      ? actor.getDetailedRuntime()
      : {
          id: session.id,
          processState: node?.online ? 'starting' : 'offline',
          agentSignal: {
            kind: 'unknown',
            source: 'none',
            confidence: 'low',
            updatedAt: session.createdAt,
          },
          unreadAttention: false,
          attachedClients: 0,
          cols: DEFAULT_TERMINAL_COLS,
          rows: DEFAULT_TERMINAL_ROWS,
        }

    return {
      ...session,
      processState: rt.processState,
      agentSignal: rt.agentSignal,
      unreadAttention: rt.unreadAttention,
      attachedClients: rt.attachedClients,
      ...(rt.foregroundCommand !== undefined ? { foregroundCommand: rt.foregroundCommand } : {}),
      ...(rt.paneTitle !== undefined ? { paneTitle: rt.paneTitle } : {}),
      cols: rt.cols,
      rows: rt.rows,
      ...(rt.exitCode !== undefined ? { exitCode: rt.exitCode } : {}),
      ...(rt.lastActivityAt !== undefined ? { lastActivityAt: rt.lastActivityAt } : {}),
      ...(rt.errorMessage !== undefined ? { errorMessage: rt.errorMessage } : {}),
      nodeOnline: node?.online === true,
    }
  }

  #publishSummary(force = false): void {
    const openSessions = this.#getSessions().filter((s) => s.desiredState === 'open')
    const next = projectTerminalSummary(
      openSessions.map((session) => {
        const actor = this.#actors.get(session.id)
        if (actor !== undefined) {
          const rt = actor.getDetailedRuntime()
          return {
            id: session.id,
            processState: rt.processState,
            signalKind: rt.agentSignal.kind,
            unreadAttention: rt.unreadAttention,
            attachedClients: rt.attachedClients,
            ...(rt.exitCode !== undefined ? { exitCode: rt.exitCode } : {}),
          }
        }
        const node = this.#provider.getNodeInfo(session.nodeId)
        return {
          id: session.id,
          processState: node?.online ? 'starting' : 'offline',
          signalKind: 'unknown',
          unreadAttention: false,
          attachedClients: 0,
        }
      }),
    )

    if (
      !force &&
      this.#lastPublishedSummary !== undefined &&
      areTerminalSummariesEqual(this.#lastPublishedSummary, next)
    ) {
      return
    }
    this.#lastPublishedSummary = next
    this.#summaryDoc.set(next)
  }

  /**
   * Stamp ownership & `remain-on-exit`. These options are REQUIRED for owner-verified reconcile
   * and honest exit detection, so a non-zero exit code fails the create/restart explicitly instead
   * of leaving an unowned orphan session.
   */
  async #stampSessionOptions(
    nodeId: string,
    sessionName: string,
    terminalId: string,
    ownerId: string,
    caps: NodeTmuxCapabilities,
  ): Promise<void> {
    const required: Array<readonly string[]> = [
      buildSetOptionArgs(ownerId, sessionName, '@helmx_owner', ownerId, 'session'),
      buildSetOptionArgs(ownerId, sessionName, '@helmx_term_id', terminalId, 'session'),
      buildSetOptionArgs(ownerId, sessionName, 'remain-on-exit', 'on', 'window'),
    ]
    for (const args of required) {
      const res = await this.#provider.exec(nodeId, 'tmux', args, { timeoutMs: 5_000 })
      if (res.exitCode !== 0) {
        throw new HelmxError(
          'terminal_create_failed',
          `Failed to stamp ownership on tmux session '${sessionName}' (node '${nodeId}'): ${res.stderr.trim() || `exit ${res.exitCode}`}`,
          500,
          { nodeId, sessionName, stderr: res.stderr },
        )
      }
    }
    // Optional capability options: applied best-effort so minor tmux differences never fail create.
    if (caps.supportsExtendedKeys) {
      await this.#provider
        .exec(
          nodeId,
          'tmux',
          buildSetOptionArgs(ownerId, sessionName, 'extended-keys', 'on', 'session'),
          { timeoutMs: 5_000 },
        )
        .catch(() => undefined)
    }
    if (caps.supportsAllowPassthrough) {
      await this.#provider
        .exec(
          nodeId,
          'tmux',
          buildSetOptionArgs(ownerId, sessionName, 'allow-passthrough', 'on', 'window'),
          { timeoutMs: 5_000 },
        )
        .catch(() => undefined)
    }
  }

  /**
   * Verify `@helmx_owner` before killing to never disturb unrelated sessions. Returns
   * `'killed'` only when `kill-session` exited 0, `'absent'` when a successful listing proves the
   * session is gone, and `'unconfirmed'` when neither could be established.
   */
  async #killOwnedRemoteSession(session: TerminalSession): Promise<RemoteKillStatus> {
    const listRes = await this.#provider
      .exec(session.nodeId, 'tmux', buildListSessionsArgs(session.ownerId), { timeoutMs: 10_000 })
      .catch(() => ({ stdout: '', stderr: '', exitCode: 1 }))
    if (listRes.exitCode !== 0) return 'unconfirmed'

    const match = parseListSessionsOutput(listRes.stdout).find(
      (entry) =>
        entry.sessionName === session.tmuxSessionName && entry.ownerId === session.ownerId,
    )
    if (match === undefined) return 'absent'

    const killRes = await this.#provider
      .exec(session.nodeId, 'tmux', buildKillSessionArgs(session.ownerId, match.sessionName), {
        timeoutMs: 10_000,
      })
      .catch(() => ({ stdout: '', stderr: '', exitCode: 1 }))
    return killRes.exitCode === 0 ? 'killed' : 'unconfirmed'
  }
}
