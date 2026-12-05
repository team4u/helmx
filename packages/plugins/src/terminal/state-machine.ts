/**
 * Three-axis orthogonal terminal state machine, OSC/BEL & Hook signal parsers,
 * 3s silence + bottom-8-lines heuristic, 400ms transition debounce, and
 * low-frequency `TerminalSummaryDoc` projector.
 *
 * Orthogonal invariants:
 * 1. `processState`: objective OS process lifecycle (`starting | running | exited | offline | error`).
 * 2. `agentSignal`: observed signal with explicit `source`, `confidence`, and sanitized `summary <= 160`.
 * 3. `unreadAttention`: pure user attention/unread state — focusing clears ONLY `unreadAttention`,
 *    NEVER mutates `agentSignal.kind`.
 * 4. `TerminalSummaryDoc`: contains ONLY 3 badge scalars + 5 discrete fields per terminal
 *    (zero millisecond timestamps or high-frequency telemetry).
 */
import {
  MAX_SUMMARY_LENGTH,
  SILENCE_HEURISTIC_MS,
  STATE_DEBOUNCE_MS,
  type TerminalAgentSignal,
  type TerminalAgentSignalKind,
  type TerminalAgentSignalSource,
  type TerminalAttentionTone,
  type TerminalProcessState,
  type TerminalStatusStrategy,
  type TerminalSummaryDoc,
  type TerminalSummaryEntry,
} from './contracts.js'
import { stripAnsiAndControl } from './ring-buffer.js'

const HOOK_ALLOWED_KINDS: ReadonlySet<string> = new Set([
  'working',
  'needs_attention',
  'idle_hint',
])

/**
 * Default high-confidence blocked prompt patterns checked ONLY in the bottom 8
 * lines after >= 3s of output silence.
 */
export const DEFAULT_BLOCKED_PATTERNS: readonly string[] = [
  'Do you want to proceed?',
  'Do you want to continue?',
  'Allow once',
  'Yes, allow',
  'permission',
  'Approve',
  'Press Enter to continue',
  '(y/n)',
  '[y/N]',
  '[Y/n]',
  'y/n?',
]

const SIGNAL_SOURCE_PRIORITY: Record<TerminalAgentSignalSource, number> = {
  none: 0,
  output_heuristic: 1,
  tmux_meta: 2,
  osc_bell: 3,
  hook: 4,
}

/**
 * Sanitize untrusted Hook / OSC / heuristic summary text:
 * strips ANSI escapes and C0/DEL/C1 control chars, collapses whitespace, and
 * truncates cleanly to `<= 160` Unicode code points.
 */
export function sanitizeSignalSummary(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const stripped = stripAnsiAndControl(raw, false).replace(/\s+/g, ' ').trim()
  if (stripped.length === 0) return undefined
  const chars = Array.from(stripped)
  if (chars.length <= MAX_SUMMARY_LENGTH) return stripped
  return chars.slice(0, MAX_SUMMARY_LENGTH).join('')
}

export interface ParsedHookSignal {
  kind: 'working' | 'needs_attention' | 'idle_hint'
  summary?: string
}

/**
 * Parse a `@helmx_state` tmux pane option value of the form `<kind>[:<summary>]`.
 * Only allowlisted kinds (`working`, `needs_attention`, `idle_hint`) are accepted.
 */
export function parseHookStatePayload(raw: string | undefined): ParsedHookSignal | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const colonIdx = trimmed.indexOf(':')
  const kindRaw = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).trim()
  if (!HOOK_ALLOWED_KINDS.has(kindRaw)) return undefined
  const summaryRaw = colonIdx === -1 ? undefined : trimmed.slice(colonIdx + 1)
  const summary = sanitizeSignalSummary(summaryRaw)
  return {
    kind: kindRaw as ParsedHookSignal['kind'],
    ...(summary !== undefined ? { summary } : {}),
  }
}

export interface OscBellNotification {
  protocol: 'osc9' | 'osc777' | 'osc99' | 'bel'
  summary?: string
}

/**
 * Stateful streaming parser for OSC 9 / OSC 777 / OSC 99 desktop notifications
 * and standalone BEL (`0x07`) alerts inside raw terminal output.
 *
 * Notice: BEL (`\x07`) terminating an OSC sequence is NOT double-counted as a
 * standalone BEL alert.
 */
export class OscBellParser {
  #decoder = new TextDecoder('utf-8', { fatal: false })
  #inOsc = false
  #oscBuffer = ''
  #prevWasEsc = false

  feed(chunk: Uint8Array | string): OscBellNotification[] {
    const text =
      typeof chunk === 'string' ? chunk : this.#decoder.decode(chunk, { stream: true })
    if (text.length === 0) return []

    const events: OscBellNotification[] = []
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!
      if (this.#inOsc) {
        if (ch === '\x07') {
          this.#emitOsc(this.#oscBuffer, events)
          this.#inOsc = false
          this.#oscBuffer = ''
          this.#prevWasEsc = false
          continue
        }
        if (this.#prevWasEsc && ch === '\\') {
          // ST terminator (`ESC \`): strip the preceding ESC from buffer.
          this.#emitOsc(this.#oscBuffer.slice(0, -1), events)
          this.#inOsc = false
          this.#oscBuffer = ''
          this.#prevWasEsc = false
          continue
        }
        this.#prevWasEsc = ch === '\x1b'
        if (this.#oscBuffer.length < 2048) {
          this.#oscBuffer += ch
        } else {
          // Guard against unbounded unterminated OSC sequences.
          this.#inOsc = false
          this.#oscBuffer = ''
          this.#prevWasEsc = false
        }
        continue
      }

      if (this.#prevWasEsc) {
        this.#prevWasEsc = false
        if (ch === ']') {
          this.#inOsc = true
          this.#oscBuffer = ''
          continue
        }
      }

      if (ch === '\x1b') {
        this.#prevWasEsc = true
        continue
      }

      if (ch === '\x07') {
        events.push({ protocol: 'bel' })
      }
    }
    return events
  }

  reset(): void {
    this.#decoder = new TextDecoder('utf-8', { fatal: false })
    this.#inOsc = false
    this.#oscBuffer = ''
    this.#prevWasEsc = false
  }

  #emitOsc(payload: string, out: OscBellNotification[]): void {
    // OSC 9: `9;<message>` (iTerm2 / ConEmu notification; ignore ConEmu progress `9;4;...`)
    if (payload.startsWith('9;')) {
      const body = payload.slice(2)
      if (body.startsWith('4;')) return
      const summary = sanitizeSignalSummary(body)
      out.push({ protocol: 'osc9', ...(summary !== undefined ? { summary } : {}) })
      return
    }
    // OSC 777: `777;notify;<title>;<body>`
    if (payload.startsWith('777;notify;')) {
      const rest = payload.slice('777;notify;'.length)
      const sep = rest.indexOf(';')
      const title = sep === -1 ? rest : rest.slice(0, sep)
      const body = sep === -1 ? '' : rest.slice(sep + 1)
      const combined = body.length > 0 && title.length > 0 ? `${title}: ${body}` : title || body
      const summary = sanitizeSignalSummary(combined)
      out.push({ protocol: 'osc777', ...(summary !== undefined ? { summary } : {}) })
      return
    }
    // OSC 99: `99;<params>;<payload>` (Kitty desktop notification)
    if (payload.startsWith('99;')) {
      const rest = payload.slice(3)
      const sep = rest.indexOf(';')
      const body = sep === -1 ? rest : rest.slice(sep + 1)
      const summary = sanitizeSignalSummary(body)
      out.push({ protocol: 'osc99', ...(summary !== undefined ? { summary } : {}) })
    }
  }
}

/**
 * Inspect the bottom 8 non-blank lines of a terminal tail buffer for high-confidence
 * blocked/approval prompts.
 */
export function matchBlockedTailHeuristic(
  tailLines: readonly string[],
  extraPatterns?: readonly string[],
): string | undefined {
  const bottom = tailLines.slice(-8)
  const patterns =
    extraPatterns && extraPatterns.length > 0
      ? [...extraPatterns, ...DEFAULT_BLOCKED_PATTERNS]
      : DEFAULT_BLOCKED_PATTERNS

  // Scan bottom-up so the most recent prompt line wins.
  for (let i = bottom.length - 1; i >= 0; i -= 1) {
    const line = bottom[i]!
    const lower = line.toLowerCase()
    for (const pattern of patterns) {
      if (pattern.length === 0) continue
      if (lower.includes(pattern.toLowerCase())) {
        return sanitizeSignalSummary(line)
      }
    }
  }
  return undefined
}

export interface StateMachineTimers {
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

const DEFAULT_TIMERS: StateMachineTimers = {
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return t
  },
  clearTimer: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

export interface TerminalStateSnapshot {
  processState: TerminalProcessState
  agentSignal: TerminalAgentSignal
  unreadAttention: boolean
  foregroundCommand?: string
  paneTitle?: string
  exitCode?: number | null
  errorMessage?: string
  lastActivityAt?: number
}

export interface TerminalStateMachineOptions {
  statusStrategy?: TerminalStatusStrategy
  blockedPatterns?: readonly string[]
  debounceMs?: number
  silenceMs?: number
  timers?: Partial<StateMachineTimers>
  getTailLines: (count: number) => string[]
  onChange?: (snapshot: TerminalStateSnapshot, discreteChanged: boolean) => void
}

export class TerminalStateMachine {
  readonly #statusStrategy: TerminalStatusStrategy
  readonly #blockedPatterns: readonly string[]
  readonly #debounceMs: number
  readonly #silenceMs: number
  readonly #timers: StateMachineTimers
  readonly #getTailLines: (count: number) => string[]
  readonly #onChange?: (snapshot: TerminalStateSnapshot, discreteChanged: boolean) => void
  readonly #oscParser = new OscBellParser()

  #processState: TerminalProcessState = 'starting'
  #agentSignal: TerminalAgentSignal
  #unreadAttention = false
  #focusedClients = 0
  #foregroundCommand?: string
  #paneTitle?: string
  #exitCode?: number | null
  #errorMessage?: string
  #lastActivityAt?: number
  #lastOutputAt = 0
  #lastHookAt = 0

  #pendingSignal: TerminalAgentSignal | undefined
  #debounceTimer: unknown
  #silenceTimer: unknown
  #disposed = false

  constructor(options: TerminalStateMachineOptions) {
    this.#statusStrategy = options.statusStrategy ?? 'shell'
    this.#blockedPatterns = options.blockedPatterns ?? []
    this.#debounceMs = options.debounceMs ?? STATE_DEBOUNCE_MS
    this.#silenceMs = options.silenceMs ?? SILENCE_HEURISTIC_MS
    this.#timers = {
      now: options.timers?.now ?? DEFAULT_TIMERS.now,
      setTimer: options.timers?.setTimer ?? DEFAULT_TIMERS.setTimer,
      clearTimer: options.timers?.clearTimer ?? DEFAULT_TIMERS.clearTimer,
    }
    this.#getTailLines = options.getTailLines
    this.#onChange = options.onChange
    this.#agentSignal = {
      kind: 'unknown',
      source: 'none',
      confidence: 'low',
      updatedAt: this.#timers.now(),
    }
  }

  get snapshot(): TerminalStateSnapshot {
    return {
      processState: this.#processState,
      agentSignal: { ...this.#agentSignal },
      unreadAttention: this.#unreadAttention,
      ...(this.#foregroundCommand !== undefined
        ? { foregroundCommand: this.#foregroundCommand }
        : {}),
      ...(this.#paneTitle !== undefined ? { paneTitle: this.#paneTitle } : {}),
      ...(this.#exitCode !== undefined ? { exitCode: this.#exitCode } : {}),
      ...(this.#errorMessage !== undefined ? { errorMessage: this.#errorMessage } : {}),
      ...(this.#lastActivityAt !== undefined ? { lastActivityAt: this.#lastActivityAt } : {}),
    }
  }

  /**
   * Update number of actively focused browser clients.
   * Focusing clears ONLY `unreadAttention = false` and NEVER mutates `agentSignal.kind`.
   */
  setFocusedClients(count: number): void {
    this.#focusedClients = Math.max(0, Math.floor(count))
    if (this.#focusedClients > 0 && this.#unreadAttention) {
      this.#unreadAttention = false
      this.#emit(true)
    }
  }

  /** Axis 1 update: process lifecycle transitions (immediate, never debounced). */
  setProcessState(
    nextState: TerminalProcessState,
    meta?: { exitCode?: number | null; errorMessage?: string },
  ): void {
    const prevProcess = this.#processState
    const prevUnread = this.#unreadAttention
    const prevSignalKind = this.#agentSignal.kind

    this.#processState = nextState
    if (meta?.exitCode !== undefined) this.#exitCode = meta.exitCode
    if (meta?.errorMessage !== undefined) {
      this.#errorMessage = meta.errorMessage
    } else if (nextState === 'running' || nextState === 'starting') {
      this.#errorMessage = undefined
    }

    if (nextState === 'exited' || nextState === 'offline' || nextState === 'error') {
      this.#clearSilenceTimer()
      this.#clearDebounceTimer()
      if (nextState === 'exited' && prevProcess !== 'exited' && this.#focusedClients === 0) {
        this.#unreadAttention = true
      }
      // Once exited, stop claiming active working state.
      if (nextState === 'exited' && this.#agentSignal.kind === 'working') {
        this.#agentSignal = {
          kind: 'unknown',
          source: 'none',
          confidence: 'low',
          updatedAt: this.#timers.now(),
        }
      }
    }

    const discreteChanged =
      prevProcess !== this.#processState ||
      prevUnread !== this.#unreadAttention ||
      prevSignalKind !== this.#agentSignal.kind
    this.#emit(discreteChanged)
  }

  /** Feed raw `%output` bytes into OSC/BEL inspection and output/silence heuristic. */
  onOutputBytes(rawBytes: Uint8Array): void {
    if (this.#disposed || rawBytes.length === 0) return
    const now = this.#timers.now()
    this.#lastActivityAt = now
    this.#lastOutputAt = now

    if (this.#processState === 'starting') {
      this.#processState = 'running'
    }

    const notifications = this.#oscParser.feed(rawBytes)
    if (notifications.length > 0) {
      const latest = notifications[notifications.length - 1]!
      this.#scheduleSignalCandidate({
        kind: 'needs_attention',
        source: 'osc_bell',
        confidence: 'medium',
        ...(latest.summary !== undefined ? { summary: latest.summary } : {}),
        updatedAt: now,
      })
    } else if (this.#processState === 'running') {
      // Ongoing output indicates active work unless a fresher high-confidence hook signal holds.
      if (this.#agentSignal.source !== 'hook' || now - this.#lastHookAt > this.#silenceMs) {
        this.#scheduleSignalCandidate({
          kind: 'working',
          source: 'output_heuristic',
          confidence: 'low',
          updatedAt: now,
        })
      }
    }

    this.#armSilenceTimer()
  }

  /** Called when the user or an agent sends input/keys to the terminal. */
  onUserInput(): void {
    if (this.#disposed) return
    const now = this.#timers.now()
    this.#lastActivityAt = now
    let discreteChanged = false
    if (this.#unreadAttention) {
      this.#unreadAttention = false
      discreteChanged = true
    }
    if (this.#processState === 'running' && this.#agentSignal.kind === 'needs_attention') {
      this.#clearDebounceTimer()
      this.#agentSignal = {
        kind: 'working',
        source: 'output_heuristic',
        confidence: 'low',
        updatedAt: now,
      }
      discreteChanged = true
    }
    if (discreteChanged) this.#emit(true)
    if (this.#processState === 'running') {
      this.#armSilenceTimer()
    }
  }

  /** Feed tmux pane metadata (from `refresh-client -B` or on-demand `display-message`). */
  onTmuxMetadata(meta: {
    foregroundCommand?: string
    paneTitle?: string
    paneDead?: boolean
    exitCode?: number | null
    hookStateRaw?: string
  }): void {
    if (this.#disposed) return
    let metaChanged = false
    if (
      meta.foregroundCommand !== undefined &&
      meta.foregroundCommand !== this.#foregroundCommand
    ) {
      this.#foregroundCommand = meta.foregroundCommand
      metaChanged = true
    }
    if (meta.paneTitle !== undefined && meta.paneTitle !== this.#paneTitle) {
      this.#paneTitle = meta.paneTitle
      metaChanged = true
    }

    if (meta.paneDead === true) {
      this.setProcessState('exited', { exitCode: meta.exitCode ?? null })
      return
    }
    if (meta.paneDead === false && this.#processState === 'starting') {
      this.setProcessState('running')
    }

    if (meta.hookStateRaw !== undefined && meta.hookStateRaw.trim().length > 0) {
      const parsed = parseHookStatePayload(meta.hookStateRaw)
      if (parsed !== undefined) {
        const now = this.#timers.now()
        this.#lastHookAt = now
        this.#scheduleSignalCandidate({
          kind: parsed.kind,
          source: 'hook',
          confidence: 'high',
          ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
          updatedAt: now,
        })
        return
      }
    }

    if (metaChanged) {
      this.#emit(false)
    }
  }

  /** Immediately flush any pending debounced transition (useful on explicit `wait` probe). */
  flushPendingTransition(): void {
    if (this.#pendingSignal !== undefined) {
      const candidate = this.#pendingSignal
      this.#clearDebounceTimer()
      this.#applySignal(candidate)
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#clearDebounceTimer()
    this.#clearSilenceTimer()
    this.#oscParser.reset()
  }

  #armSilenceTimer(): void {
    this.#clearSilenceTimer()
    if (this.#disposed || this.#processState !== 'running') return
    this.#silenceTimer = this.#timers.setTimer(() => {
      this.#silenceTimer = undefined
      this.#evaluateSilenceHeuristic()
    }, this.#silenceMs)
  }

  #evaluateSilenceHeuristic(): void {
    if (this.#disposed || this.#processState !== 'running') return
    const now = this.#timers.now()

    // Do not downgrade an active higher-priority Hook or fresh OSC `needs_attention`.
    if (
      this.#agentSignal.kind === 'needs_attention' &&
      (this.#agentSignal.source === 'hook' || this.#agentSignal.source === 'osc_bell')
    ) {
      return
    }
    if (this.#agentSignal.source === 'hook' && this.#lastHookAt >= this.#lastOutputAt) {
      return
    }

    const tailLines = this.#getTailLines(8)
    const blockedSummary = matchBlockedTailHeuristic(tailLines, this.#blockedPatterns)
    if (blockedSummary !== undefined) {
      this.#scheduleSignalCandidate({
        kind: 'needs_attention',
        source: 'output_heuristic',
        confidence: 'medium',
        summary: blockedSummary,
        updatedAt: now,
      })
      return
    }

    // Never claim task completion — silence without blocked prompt produces `idle_hint` (low).
    const shouldEmitIdleHint =
      this.#statusStrategy !== 'shell' ||
      this.#agentSignal.kind === 'working' ||
      this.#agentSignal.kind === 'unknown'
    if (shouldEmitIdleHint) {
      this.#scheduleSignalCandidate({
        kind: 'idle_hint',
        source: 'output_heuristic',
        confidence: 'low',
        updatedAt: now,
      })
    }
  }

  #scheduleSignalCandidate(candidate: TerminalAgentSignal): void {
    if (this.#disposed) return
    // Reject downgrade from a higher-priority pending candidate within the same debounce window.
    if (
      this.#pendingSignal !== undefined &&
      SIGNAL_SOURCE_PRIORITY[candidate.source] < SIGNAL_SOURCE_PRIORITY[this.#pendingSignal.source]
    ) {
      return
    }

    // No-op if identical discrete signal and summary already active.
    if (
      this.#pendingSignal === undefined &&
      this.#agentSignal.kind === candidate.kind &&
      this.#agentSignal.source === candidate.source &&
      this.#agentSignal.confidence === candidate.confidence &&
      this.#agentSignal.summary === candidate.summary
    ) {
      return
    }

    this.#pendingSignal = candidate
    if (this.#debounceMs <= 0) {
      this.#clearDebounceTimer()
      this.#applySignal(candidate)
      return
    }

    if (this.#debounceTimer !== undefined) {
      this.#timers.clearTimer(this.#debounceTimer)
    }
    this.#debounceTimer = this.#timers.setTimer(() => {
      this.#debounceTimer = undefined
      const next = this.#pendingSignal
      this.#pendingSignal = undefined
      if (next !== undefined) {
        this.#applySignal(next)
      }
    }, this.#debounceMs)
  }

  #applySignal(next: TerminalAgentSignal): void {
    if (this.#disposed) return
    const prevKind = this.#agentSignal.kind
    const prevUnread = this.#unreadAttention

    this.#agentSignal = next

    if (this.#focusedClients === 0) {
      const enteredNeedsAttention =
        next.kind === 'needs_attention' && prevKind !== 'needs_attention'
      const transitionedWorkingToIdle =
        prevKind === 'working' && next.kind === 'idle_hint'
      if (enteredNeedsAttention || transitionedWorkingToIdle) {
        this.#unreadAttention = true
      }
    }

    const discreteChanged =
      prevKind !== this.#agentSignal.kind || prevUnread !== this.#unreadAttention
    this.#emit(discreteChanged)
  }

  #clearDebounceTimer(): void {
    this.#pendingSignal = undefined
    if (this.#debounceTimer !== undefined) {
      this.#timers.clearTimer(this.#debounceTimer)
      this.#debounceTimer = undefined
    }
  }

  #clearSilenceTimer(): void {
    if (this.#silenceTimer !== undefined) {
      this.#timers.clearTimer(this.#silenceTimer)
      this.#silenceTimer = undefined
    }
  }

  #emit(discreteChanged: boolean): void {
    this.#onChange?.(this.snapshot, discreteChanged)
  }
}

// ---------------------------------------------------------------------------
// Low-frequency global `summary` doc projector (ZERO millisecond timestamps)
// ---------------------------------------------------------------------------

export interface TerminalSummarySourceItem {
  id: string
  processState: TerminalProcessState
  signalKind: TerminalAgentSignalKind
  unreadAttention: boolean
  attachedClients: number
}

/**
 * Project the global public `summary` doc strictly into 3 badge scalars and
 * 5 discrete fields per terminal (no timestamps, byte counters, or summaries).
 */
export function projectTerminalSummary(
  items: ReadonlyArray<TerminalSummarySourceItem>,
): TerminalSummaryDoc {
  let attentionCount = 0
  let hasNeedsAttention = false
  let hasWorking = false

  const terminals: TerminalSummaryEntry[] = items.map((item) => {
    if (item.signalKind === 'needs_attention') {
      hasNeedsAttention = true
      attentionCount += 1
    } else if (item.unreadAttention) {
      attentionCount += 1
    }
    if (item.processState === 'running' && item.signalKind === 'working') {
      hasWorking = true
    }
    return {
      id: item.id,
      processState: item.processState,
      signalKind: item.signalKind,
      unreadAttention: item.unreadAttention,
      attachedClients: item.attachedClients,
    }
  })

  let attentionTone: TerminalAttentionTone = 'neutral'
  if (hasNeedsAttention) {
    attentionTone = 'warn'
  } else if (attentionCount > 0) {
    attentionTone = 'ok'
  } else if (hasWorking) {
    attentionTone = 'accent'
  }

  return {
    attentionCount,
    attentionTone,
    hasWorking,
    terminals,
  }
}

/** Deep discrete equality check preventing redundant SSE broadcasts on `summary`. */
export function areTerminalSummariesEqual(
  a: TerminalSummaryDoc,
  b: TerminalSummaryDoc,
): boolean {
  if (
    a.attentionCount !== b.attentionCount ||
    a.attentionTone !== b.attentionTone ||
    a.hasWorking !== b.hasWorking ||
    a.terminals.length !== b.terminals.length
  ) {
    return false
  }
  for (let i = 0; i < a.terminals.length; i += 1) {
    const x = a.terminals[i]!
    const y = b.terminals[i]!
    if (
      x.id !== y.id ||
      x.processState !== y.processState ||
      x.signalKind !== y.signalKind ||
      x.unreadAttention !== y.unreadAttention ||
      x.attachedClients !== y.attachedClients
    ) {
      return false
    }
  }
  return true
}
