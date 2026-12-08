/**
 * Evidence-based three-axis orthogonal terminal state machine, agent-specific
 * rendered-screen & OSC title classifiers (grounded in `herdr` manifests for
 * `agy`, `claude`, and `codex`), OSC/BEL & Hook signal parsers, `PendingIdle`
 * confirmation, `send` startup grace, and low-frequency `TerminalSummaryDoc`
 * projector.
 *
 * Orthogonal invariants:
 * 1. `processState`: objective OS process lifecycle (`starting | running | exited | offline | error`).
 * 2. `agentSignal`: observed signal with explicit `source`, `confidence`, and sanitized `summary <= 160`.
 *    Arbitrary `%output` bytes NEVER flip a terminal to `working`.
 * 3. `unreadAttention`: pure user attention/unread state — focusing clears ONLY `unreadAttention`,
 *    NEVER mutates `agentSignal.kind`.
 * 4. `TerminalSummaryDoc`: contains ONLY 3 badge scalars + 5 discrete fields per terminal
 *    (zero millisecond timestamps or high-frequency telemetry).
 */
import type { LocalizedText, WorkspaceTabStatusTone } from '@helmx/protocol'
import {
  MAX_SUMMARY_LENGTH,
  PENDING_IDLE_CONFIRM_MS,
  SEND_STARTUP_GRACE_MS,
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

export type DetectedAgentKind = 'agy' | 'claude' | 'codex'

const HOOK_ALLOWED_KINDS: ReadonlySet<string> = new Set([
  'working',
  'needs_attention',
  'idle_hint',
])

/** Recognized interactive POSIX/modern shells (matched after stripping leading `-` and path). */
export const INTERACTIVE_SHELL_COMMANDS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ash',
  'ksh',
  'tcsh',
  'csh',
  'nu',
  'nushell',
  'elvish',
  'pwsh',
])

const RUNTIME_WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  'node',
  'nodejs',
  'bun',
  'deno',
  'python',
  'python3',
])

/**
 * Unambiguous approval/blocked prompt substrings checked in the bottom 8
 * non-empty rendered lines. Deliberately avoids overly broad words such as
 * bare `approve` or `permission` that appear in idle banners (for example,
 * `Accept-edits mode: file edits auto-approved`).
 */
export const DEFAULT_BLOCKED_PATTERNS: readonly string[] = [
  'Do you want to proceed?',
  'Do you want to continue?',
  'Allow once',
  'Yes, allow',
  'Allow command?',
  'Press Enter to continue',
  'press enter to confirm or esc to cancel',
  '(y/n)',
  '[y/N]',
  '[Y/n]',
  '[y/n]',
  'y/n?',
]

const SIGNAL_SOURCE_PRIORITY: Record<TerminalAgentSignalSource, number> = {
  none: 0,
  output_heuristic: 1,
  tmux_meta: 2,
  osc_bell: 3,
  hook: 4,
}

// Compiled generic & agent-specific detection regexes (grounded in herdr manifests)
const GENERIC_SPINNER_WORKING_RE = /^\s*[\u2800-\u28FF]+\s+\S/
const GENERIC_BG_TASKS_WORKING_RE = /·\s*[1-9]\d*\s+(?:task|subagent)/i
const AGY_AGENT_DOCK_RE = /^\s*[●○◐◑◒◓]\s+Agent\(/
const HORIZONTAL_RULE_RE = /^\s*[─━]{8,}\s*$/
const COMPOSER_PROMPT_RE = /^>(?:\s.*)?$/
const GENERIC_TITLE_WORKING_RE = /^[\u2800-\u28FF\u25D0-\u25D3] /

const PENDING_IDLE_CONFIRMATIONS = 3
const PENDING_IDLE_CAP_MS = 1_800
const DEFAULT_OSC_PROGRESS_TTL_MS = 60_000

const CLAUDE_TITLE_WORKING_RE = GENERIC_TITLE_WORKING_RE
const CLAUDE_TITLE_IDLE_RE = /^\u2733 /
const CLAUDE_LIVE_TURN_SPINNER_RE =
  /^\s*[\u002A\u00B7\u2722\u2736\u273B\u273D\u2800-\u28FF]\s+\S.*(?:…|\.\.\.)(?:\s+\(\d+[smh](?:\s|·)|\s*$)/
const CLAUDE_BG_AGENTS_RE = /Waiting for [1-9]\d* background agents?/i
const CLAUDE_BG_MCP_RE = /[1-9]\d*\s+MCP\s+tasks?\s+still\s+running/i
const CLAUDE_MCP_ELICITATION_HEADER_RE =
  /^\s*MCP server ["\u201C].+["\u201D] requests your input\s*$/i
const CLAUDE_YES_OPTION_RE = /^\s*❯?\s*(?:1\.\s*)?yes\b/i

const CODEX_TITLE_SPINNER_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/
const CODEX_SCREEN_WORKING_RE = /^[•◦]\s+Working \([^)]*esc to interrupt\)(?: · .*)?$/

/**
 * Parse POSIX `ps -eo pid=,ppid=,stat=` output and return all live non-zombie
 * descendant PIDs rooted at `rootPid` (excluding `rootPid` itself).
 */
export function parseDescendantProcessPids(psOutput: string, rootPid: number): Set<number> {
  const result = new Set<number>()
  if (!Number.isInteger(rootPid) || rootPid <= 0 || psOutput.trim().length === 0) {
    return result
  }
  const childrenByParent = new Map<number, number[]>()
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 3) continue
    const pid = Number(parts[0])
    const ppid = Number(parts[1])
    const stat = parts[2] ?? ''
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue
    if (stat.toUpperCase().startsWith('Z')) continue
    let children = childrenByParent.get(ppid)
    if (children === undefined) {
      children = []
      childrenByParent.set(ppid, children)
    }
    children.push(pid)
  }

  const queue: number[] = [rootPid]
  const visited = new Set<number>([rootPid])
  while (queue.length > 0) {
    const parent = queue.shift()!
    const children = childrenByParent.get(parent)
    if (children === undefined) continue
    for (const child of children) {
      if (visited.has(child)) continue
      visited.add(child)
      result.add(child)
      queue.push(child)
    }
  }
  return result
}

/**
 * Return descendant PIDs that were spawned after the idle baseline snapshot
 * (`current \ baseline`), sorted ascending.
 */
export function findEphemeralDescendantPids(
  currentDescendants: ReadonlySet<number>,
  baselineDescendants: ReadonlySet<number>,
): number[] {
  const ephemeral: number[] = []
  for (const pid of currentDescendants) {
    if (!baselineDescendants.has(pid)) {
      ephemeral.push(pid)
    }
  }
  ephemeral.sort((a, b) => a - b)
  return ephemeral
}

/**
 * Normalize a command string by extracting its basename, stripping any leading
 * login-shell `-`, and lowercasing.
 */
export function normalizeCommandName(raw: string | undefined): string {
  if (raw === undefined) return ''
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  const withoutDash = trimmed.startsWith('-') ? trimmed.slice(1) : trimmed
  const slashIdx = Math.max(withoutDash.lastIndexOf('/'), withoutDash.lastIndexOf('\\'))
  const base = slashIdx >= 0 ? withoutDash.slice(slashIdx + 1) : withoutDash
  return base.toLowerCase()
}

export function isInteractiveShellCommand(raw: string | undefined): boolean {
  const norm = normalizeCommandName(raw)
  return norm.length > 0 && INTERACTIVE_SHELL_COMMANDS.has(norm)
}

export function isRuntimeWrapperCommand(raw: string | undefined): boolean {
  const norm = normalizeCommandName(raw)
  if (norm.length === 0) return false
  return RUNTIME_WRAPPER_COMMANDS.has(norm) || /^python3(?:\.\d+)?$/.test(norm)
}

export function detectAgentKindFromCommand(raw: string | undefined): DetectedAgentKind | null {
  const norm = normalizeCommandName(raw)
  if (norm === 'agy' || norm === 'antigravity' || norm === 'antigravity-cli') return 'agy'
  if (norm === 'claude' || norm === 'claude-code') return 'claude'
  if (norm === 'codex') return 'codex'
  return null
}

export function detectAgentKindFromPreset(
  presetId: string | undefined,
  presetCommand?: string,
): DetectedAgentKind | null {
  const fromId = detectAgentKindFromCommand(presetId)
  if (fromId !== null) return fromId
  return detectAgentKindFromCommand(presetCommand)
}

/**
 * Inspect `ps -o args= --ppid <pane_pid>` output to identify Node/Bun/Python
 * wrapped CLI agents (`claude`, `codex`, `agy`) launched inside an interactive shell.
 */
export function detectAgentKindFromProcessArgs(rawArgs: string | undefined): DetectedAgentKind | null {
  if (rawArgs === undefined || rawArgs.trim().length === 0) return null
  for (const line of rawArgs.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const tokens = trimmed.split(/\s+/)
    // Inspect executable and first few script/entry arguments (never arbitrary data flags later).
    const maxTokens = Math.min(tokens.length, 4)
    for (let i = 0; i < maxTokens; i += 1) {
      const token = tokens[i]!
      if (token.startsWith('-') && i > 0) continue
      const lower = token.toLowerCase()
      const base = normalizeCommandName(token).replace(/\.(?:m?c?js|py|sh|exe)$/, '')
      const direct = detectAgentKindFromCommand(base)
      if (direct !== null) return direct
      if (
        lower.includes('@anthropic-ai/claude-code') ||
        /(?:^|[\\/])claude-code(?:[\\/]|$)/.test(lower)
      ) {
        return 'claude'
      }
      if (lower.includes('@openai/codex') || /(?:^|[\\/])codex(?:[\\/]|$)/.test(lower)) {
        return 'codex'
      }
      if (
        /(?:^|[\\/])antigravity(?:-cli)?(?:[\\/]|$)/.test(lower) ||
        /(?:^|[\\/])agy(?:[\\/]|$)/.test(lower)
      ) {
        return 'agy'
      }
    }
  }
  return null
}

/**
 * Fallback screen/OSC title signature detector for runtime-wrapped CLIs (`node`,
 * `bun`, `python`) when `ps` inspection is unavailable.
 */
export function detectAgentKindFromScreen(
  screenLines: readonly string[],
  paneTitle?: string,
): DetectedAgentKind | null {
  const title = paneTitle ?? ''
  if (title.includes('Action Required') || CODEX_TITLE_SPINNER_RE.test(title)) {
    return 'codex'
  }
  if (CLAUDE_TITLE_IDLE_RE.test(title) || CLAUDE_TITLE_WORKING_RE.test(title)) {
    return 'claude'
  }

  const nonEmpty = screenLines
    .map((l) => stripAnsiAndControl(l, false))
    .filter((l) => l.trim().length > 0)
  if (nonEmpty.length === 0) return null
  const recentText = nonEmpty.slice(-20).join('\n')
  const lower = recentText.toLowerCase()

  if (
    lower.includes('antigravity cli') ||
    (lower.includes('requesting permission for:') &&
      (lower.includes('do you want to proceed?') || lower.includes('tab amend')))
  ) {
    return 'agy'
  }
  if (
    lower.includes('claude code') ||
    CLAUDE_BG_AGENTS_RE.test(recentText) ||
    (lower.includes('esc to cancel') && lower.includes('enter to confirm'))
  ) {
    return 'claude'
  }
  if (
    lower.includes('openai codex') ||
    nonEmpty.slice(-3).some((l) => CODEX_SCREEN_WORKING_RE.test(l.trim())) ||
    lower.includes('press enter to confirm or esc to cancel')
  ) {
    return 'codex'
  }
  return null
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
  protocol: 'osc9' | 'osc9_4' | 'osc777' | 'osc99' | 'bel'
  /** Present for `osc9_4` progress frames: 0=clear, 1=normal, 2=error, 3=indeterminate, 4=paused. */
  progressState?: 0 | 1 | 2 | 3 | 4
  progressPercent?: number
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
    // OSC 9: `9;4;<state>[;<progress>]` (ConEmu / Windows Terminal / Ghostty progress)
    // or `9;<message>` (iTerm2 / ConEmu notification)
    if (payload.startsWith('9;')) {
      const body = payload.slice(2)
      if (body.startsWith('4;')) {
        const parts = body.slice(2).split(';')
        const stateNum = Number(parts[0])
        if (Number.isInteger(stateNum) && stateNum >= 0 && stateNum <= 4) {
          const progressState = stateNum as 0 | 1 | 2 | 3 | 4
          const rawPct =
            parts[1] !== undefined && parts[1].trim().length > 0 ? Number(parts[1]) : undefined
          const progressPercent =
            rawPct !== undefined && Number.isFinite(rawPct) && rawPct >= 0 && rawPct <= 100
              ? Math.round(rawPct)
              : undefined
          const summary =
            progressState === 1 && progressPercent !== undefined
              ? `Working (${progressPercent}%)`
              : progressState === 2
                ? 'Error'
                : undefined
          out.push({
            protocol: 'osc9_4',
            progressState,
            ...(progressPercent !== undefined ? { progressPercent } : {}),
            ...(summary !== undefined ? { summary } : {}),
          })
        }
        return
      }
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
 * Inspect the bottom 8 non-blank lines of a terminal screen for unambiguous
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

/**
 * Inspect the bottom 6 non-blank lines of a terminal screen for preset-configured
 * working substrings (plain case-insensitive substring matching, zero Regex/ReDoS).
 */
export function matchWorkingTailHeuristic(
  tailLines: readonly string[],
  patterns?: readonly string[],
): string | undefined {
  if (!patterns || patterns.length === 0) return undefined
  const bottom = tailLines.slice(-6)
  for (let i = bottom.length - 1; i >= 0; i -= 1) {
    const line = bottom[i]!
    const lower = line.toLowerCase()
    for (const pattern of patterns) {
      if (pattern.trim().length < 3) continue
      if (lower.includes(pattern.toLowerCase())) {
        return sanitizeSignalSummary(line)
      }
    }
  }
  return undefined
}

export interface AgentScreenClassification {
  kind: 'needs_attention' | 'working' | 'idle_hint'
  source: 'tmux_meta' | 'output_heuristic'
  confidence: 'medium' | 'low'
  summary?: string
  skipUpdate?: boolean
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function findMatchingLineSummary(lines: readonly string[], needle: string): string | undefined {
  const lowerNeedle = needle.toLowerCase()
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.toLowerCase().includes(lowerNeedle)) {
      return sanitizeSignalSummary(lines[i])
    }
  }
  return undefined
}

/**
 * Return the live TUI chrome lines rendered strictly below the bordered `>` composer
 * input box (`─── / > ... / ───`), isolating the status dock from chat history above.
 */
function extractLinesBelowComposerBox(bottomLines: readonly string[]): readonly string[] {
  const ruleIndices: number[] = []
  for (let i = 0; i < bottomLines.length; i += 1) {
    if (HORIZONTAL_RULE_RE.test(bottomLines[i]!)) {
      ruleIndices.push(i)
    }
  }
  for (let r = ruleIndices.length - 1; r >= 1; r -= 1) {
    const topIdx = ruleIndices[r - 1]!
    const bottomIdx = ruleIndices[r]!
    if (bottomIdx - topIdx <= 1) continue
    if (COMPOSER_PROMPT_RE.test(bottomLines[topIdx + 1]!)) {
      return bottomLines.slice(bottomIdx + 1)
    }
  }
  return []
}

function findBackgroundTasksWorkingSummary(bottom15: readonly string[]): string | undefined {
  // 1. Live subagent/swarm dock rows strictly below the composer box work even on narrow
  //    mobile viewports (e.g. 50 cols) where the footer drops `· N subagent(s)`.
  const belowComposer = extractLinesBelowComposerBox(bottom15)
  const dockAgentLine = belowComposer.find((line) => AGY_AGENT_DOCK_RE.test(line))
  if (dockAgentLine !== undefined) {
    return sanitizeSignalSummary(dockAgentLine) ?? ''
  }

  // 2. Wide-screen footer task / subagent counter fallback (e.g. `· 1 task`, `· 2 subagent(s)`).
  const bottom5 = bottom15.slice(-5)
  const tasksLine = bottom5.find((line) => GENERIC_BG_TASKS_WORKING_RE.test(line))
  if (tasksLine === undefined) return undefined
  const fallbackAgentLine = [...bottom5].reverse().find((line) => AGY_AGENT_DOCK_RE.test(line))
  return sanitizeSignalSummary(fallbackAgentLine ?? tasksLine) ?? ''
}

/**
 * Generic evidence-based screen + OSC `paneTitle` classifier for custom
 * `statusStrategy: 'agent-heuristic'` presets without hardcoded agent branches.
 */
export function classifyGenericAgentScreen(input: {
  screenLines: readonly string[]
  paneTitle?: string
  extraBlockedPatterns?: readonly string[]
  extraWorkingPatterns?: readonly string[]
}): AgentScreenClassification {
  const nonEmpty = input.screenLines
    .map((line) => stripAnsiAndControl(line, false))
    .filter((line) => line.trim().length > 0)
  const recent = nonEmpty.slice(-60)
  const bottom15 = nonEmpty.slice(-15)
  const bottom8 = nonEmpty.slice(-8)
  const bottom6 = nonEmpty.slice(-6)
  const paneTitle = input.paneTitle ?? ''

  const blockedTail = matchBlockedTailHeuristic(bottom8, input.extraBlockedPatterns)
  if (blockedTail !== undefined) {
    return {
      kind: 'needs_attention',
      source: 'output_heuristic',
      confidence: 'medium',
      summary: blockedTail,
    }
  }

  if (GENERIC_TITLE_WORKING_RE.test(paneTitle)) {
    const summary = sanitizeSignalSummary(paneTitle)
    return {
      kind: 'working',
      source: 'tmux_meta',
      confidence: 'medium',
      ...(summary !== undefined ? { summary } : {}),
    }
  }

  const spinnerLine = recent.find((line) => GENERIC_SPINNER_WORKING_RE.test(line))
  if (spinnerLine !== undefined) {
    const summary = sanitizeSignalSummary(spinnerLine)
    return {
      kind: 'working',
      source: 'output_heuristic',
      confidence: 'medium',
      ...(summary !== undefined ? { summary } : {}),
    }
  }

  const bgSummary = findBackgroundTasksWorkingSummary(bottom15)
  if (bgSummary !== undefined) {
    return {
      kind: 'working',
      source: 'output_heuristic',
      confidence: 'medium',
      ...(bgSummary.length > 0 ? { summary: bgSummary } : {}),
    }
  }

  const presetWorking = matchWorkingTailHeuristic(bottom6, input.extraWorkingPatterns)
  if (presetWorking !== undefined) {
    return {
      kind: 'working',
      source: 'output_heuristic',
      confidence: 'medium',
      summary: presetWorking,
    }
  }

  const escInterruptLine = findMatchingLineSummary(bottom6, 'esc to interrupt')
  if (escInterruptLine !== undefined) {
    return {
      kind: 'working',
      source: 'output_heuristic',
      confidence: 'medium',
      summary: escInterruptLine,
    }
  }

  return { kind: 'idle_hint', source: 'output_heuristic', confidence: 'medium' }
}

/**
 * Evidence-based rendered-screen + OSC `paneTitle` classifier for `agy`,
 * `claude`, and `codex` grounded in `herdr` manifests.
 */
export function classifyAgentScreen(
  agentKind: DetectedAgentKind,
  input: {
    screenLines: readonly string[]
    paneTitle?: string
    extraBlockedPatterns?: readonly string[]
    extraWorkingPatterns?: readonly string[]
  },
): AgentScreenClassification {
  const nonEmpty = input.screenLines
    .map((line) => stripAnsiAndControl(line, false))
    .filter((line) => line.trim().length > 0)
  // Full visible pane scan (`whole_recent`, up to 60 non-empty lines) matching herdr manifests.
  const recent = nonEmpty.slice(-60)
  const recentLower = recent.join('\n').toLowerCase()
  const bottom15 = nonEmpty.slice(-15)
  const bottom12 = nonEmpty.slice(-12)
  const bottom8 = nonEmpty.slice(-8)
  const bottom6 = nonEmpty.slice(-6)
  const bottom3 = nonEmpty.slice(-3)
  const paneTitle = input.paneTitle ?? ''

  if (agentKind === 'agy') {
    // 1. Permission / trust / approval prompt (`needs_attention`)
    const hasAgyPermission =
      recentLower.includes('requesting permission for:') &&
      (recentLower.includes('do you want to proceed?') ||
        recentLower.includes('tab amend') ||
        recentLower.includes('edit command'))
    if (hasAgyPermission) {
      const summary =
        findMatchingLineSummary(recent, 'requesting permission for:') ??
        findMatchingLineSummary(recent, 'do you want to proceed?')
      return {
        kind: 'needs_attention',
        source: 'output_heuristic',
        confidence: 'medium',
        ...(summary !== undefined ? { summary } : {}),
      }
    }

    const hasAgyTrustPrompt =
      recentLower.includes('do you trust the contents of this project?') &&
      (recentLower.includes('yes, i trust this folder') || recentLower.includes('enter confirm'))
    if (hasAgyTrustPrompt) {
      return {
        kind: 'needs_attention',
        source: 'output_heuristic',
        confidence: 'medium',
        summary: 'Do you trust the contents of this project?',
      }
    }

    const blockedTail = matchBlockedTailHeuristic(bottom8, input.extraBlockedPatterns)
    if (blockedTail !== undefined) {
      return {
        kind: 'needs_attention',
        source: 'output_heuristic',
        confidence: 'medium',
        summary: blockedTail,
      }
    }

    // 2. Active working indicators
    const spinnerLine = recent.find((line) => GENERIC_SPINNER_WORKING_RE.test(line))
    if (spinnerLine !== undefined) {
      return {
        kind: 'working',
        source: 'output_heuristic',
        confidence: 'medium',
        ...(sanitizeSignalSummary(spinnerLine) !== undefined
          ? { summary: sanitizeSignalSummary(spinnerLine) }
          : {}),
      }
    }

    const bgSummary = findBackgroundTasksWorkingSummary(bottom15)
    if (bgSummary !== undefined) {
      return {
        kind: 'working',
        source: 'output_heuristic',
        confidence: 'medium',
        ...(bgSummary.length > 0 ? { summary: bgSummary } : {}),
      }
    }

    const presetWorking = matchWorkingTailHeuristic(bottom6, input.extraWorkingPatterns)
    if (presetWorking !== undefined) {
      return {
        kind: 'working',
        source: 'output_heuristic',
        confidence: 'medium',
        summary: presetWorking,
      }
    }

    const escInterruptLine = findMatchingLineSummary(bottom8, 'esc to interrupt')
    if (escInterruptLine !== undefined) {
      return {
        kind: 'working',
        source: 'output_heuristic',
        confidence: 'medium',
        summary: escInterruptLine,
      }
    }

    return { kind: 'idle_hint', source: 'output_heuristic', confidence: 'medium' }
  }

  if (agentKind === 'claude') {
    // Non-state overlays (transcript viewer / model picker) skip state mutations.
    const bottom3Lower = bottom3.join('\n').toLowerCase()
    if (
      bottom3Lower.includes('showing detailed transcript') &&
      (bottom3Lower.includes('ctrl+o') ||
        bottom3Lower.includes('ctrl+e') ||
        bottom3Lower.includes('↑↓ scroll') ||
        bottom3Lower.includes('? for shortcuts'))
    ) {
      return { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', skipUpdate: true }
    }
    if (
      recentLower.includes('select model') &&
      recentLower.includes('enter to set as default') &&
      recentLower.includes('esc to cancel') &&
      !recentLower.includes('do you want to proceed?') &&
      !recentLower.includes('enter to select')
    ) {
      return { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', skipUpdate: true }
    }

    // 1. Blocked / permission forms (`needs_attention`)
    const hasBlockedForm =
      recentLower.includes('esc to cancel') &&
      (recentLower.includes('enter to confirm') ||
        recentLower.includes('enter to select') ||
        recentLower.includes('run a dynamic workflow?') ||
        recent.some((l) => CLAUDE_MCP_ELICITATION_HEADER_RE.test(l)))
    const hasPermissionWait =
      recentLower.includes('waiting for permission') ||
      recentLower.includes('do you want to allow this connection?') ||
      (recentLower.includes('do you want to proceed?') &&
        (recentLower.includes('esc to cancel') ||
          recentLower.includes('bash command') ||
          recentLower.includes('tab to amend') ||
          recentLower.includes('ctrl+e to explain') ||
          recent.some((l) => CLAUDE_YES_OPTION_RE.test(l))))

    if (hasBlockedForm || hasPermissionWait) {
      const summary =
        findMatchingLineSummary(recent, 'do you want to proceed?') ??
        findMatchingLineSummary(recent, 'waiting for permission') ??
        findMatchingLineSummary(recent, 'esc to cancel')
      return {
        kind: 'needs_attention',
        source: 'output_heuristic',
        confidence: 'medium',
        ...(summary !== undefined ? { summary } : {}),
      }
    }

    const blockedTail = matchBlockedTailHeuristic(bottom8, input.extraBlockedPatterns)
    if (blockedTail !== undefined) {
      return {
        kind: 'needs_attention',
        source: 'output_heuristic',
        confidence: 'medium',
        summary: blockedTail,
      }
    }

    // 2. Working indicators (OSC title spinner or bottom-12 screen evidence)
    if (CLAUDE_TITLE_WORKING_RE.test(paneTitle)) {
      const summary = sanitizeSignalSummary(paneTitle)
      return {
        kind: 'working',
        source: 'tmux_meta',
        confidence: 'medium',
        ...(summary !== undefined ? { summary } : {}),
      }
    }

    const bottom12Text = bottom12.join('\n')
    const workingLine =
      bottom12.find((l) => /esc to interrupt/i.test(l)) ??
      bottom12.find((l) => CLAUDE_BG_AGENTS_RE.test(l)) ??
      bottom12.find((l) => CLAUDE_LIVE_TURN_SPINNER_RE.test(l))
    if (workingLine !== undefined || CLAUDE_BG_MCP_RE.test(bottom12Text)) {
      const summary = sanitizeSignalSummary(workingLine ?? bottom12[bottom12.length - 1])
      return {
        kind: 'working',
        source: 'output_heuristic',
        confidence: 'medium',
        ...(summary !== undefined ? { summary } : {}),
      }
    }

    const claudePresetWorking = matchWorkingTailHeuristic(bottom6, input.extraWorkingPatterns)
    if (claudePresetWorking !== undefined) {
      return {
        kind: 'working',
        source: 'output_heuristic',
        confidence: 'medium',
        summary: claudePresetWorking,
      }
    }

    return {
      kind: 'idle_hint',
      source: CLAUDE_TITLE_IDLE_RE.test(paneTitle) ? 'tmux_meta' : 'output_heuristic',
      confidence: 'medium',
    }
  }

  // `codex`
  if (
    recentLower.includes('↑/↓ to scroll') &&
    recentLower.includes('pgup/pgdn to') &&
    recentLower.includes('q to quit')
  ) {
    return { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', skipUpdate: true }
  }

  // 1. Blocked / approval prompts (`needs_attention`)
  if (paneTitle.includes('Action Required')) {
    const summary = sanitizeSignalSummary(paneTitle)
    return {
      kind: 'needs_attention',
      source: 'tmux_meta',
      confidence: 'medium',
      ...(summary !== undefined ? { summary } : {}),
    }
  }

  if (
    recentLower.includes('press enter to confirm or esc to cancel') ||
    recentLower.includes('allow command?') ||
    recentLower.includes('enter to submit answer') ||
    recentLower.includes('enter to submit all') ||
    recentLower.includes('do you trust the contents of this directory?')
  ) {
    const summary =
      findMatchingLineSummary(recent, 'allow command?') ??
      findMatchingLineSummary(recent, 'press enter to confirm or esc to cancel') ??
      findMatchingLineSummary(recent, 'do you trust the contents of this directory?') ??
      findMatchingLineSummary(recent, 'enter to submit')
    return {
      kind: 'needs_attention',
      source: 'output_heuristic',
      confidence: 'medium',
      ...(summary !== undefined ? { summary } : {}),
    }
  }

  const codexBlockedTail = matchBlockedTailHeuristic(bottom8, input.extraBlockedPatterns)
  if (codexBlockedTail !== undefined) {
    return {
      kind: 'needs_attention',
      source: 'output_heuristic',
      confidence: 'medium',
      summary: codexBlockedTail,
    }
  }

  // 2. Working indicators
  if (CODEX_TITLE_SPINNER_RE.test(paneTitle)) {
    const summary = sanitizeSignalSummary(paneTitle)
    return {
      kind: 'working',
      source: 'tmux_meta',
      confidence: 'medium',
      ...(summary !== undefined ? { summary } : {}),
    }
  }

  if (!recentLower.includes('■ conversation interrupted')) {
    const workingLine = bottom3.find((l) => CODEX_SCREEN_WORKING_RE.test(l.trim()))
    if (workingLine !== undefined) {
      const summary = sanitizeSignalSummary(workingLine)
      return {
        kind: 'working',
        source: 'output_heuristic',
        confidence: 'medium',
        ...(summary !== undefined ? { summary } : {}),
      }
    }

    const codexPresetWorking = matchWorkingTailHeuristic(bottom6, input.extraWorkingPatterns)
    if (codexPresetWorking !== undefined) {
      return {
        kind: 'working',
        source: 'output_heuristic',
        confidence: 'medium',
        summary: codexPresetWorking,
      }
    }
  }

  return {
    kind: 'idle_hint',
    source: paneTitle.trim().length > 0 ? 'tmux_meta' : 'output_heuristic',
    confidence: 'medium',
  }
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

export interface TerminalPresetPolicy {
  statusStrategy?: TerminalStatusStrategy
  blockedPatterns?: readonly string[]
  workingPatterns?: readonly string[]
}

export interface TerminalStateMachineOptions {
  presetId?: string
  presetCommand?: string
  statusStrategy?: TerminalStatusStrategy
  blockedPatterns?: readonly string[]
  workingPatterns?: readonly string[]
  debounceMs?: number
  pendingIdleMs?: number
  pendingIdleConfirmations?: number
  pendingIdleCapMs?: number
  sendGraceMs?: number
  oscProgressTtlMs?: number
  silenceMs?: number
  timers?: Partial<StateMachineTimers>
  getTailLines: (count: number) => string[]
  onChange?: (snapshot: TerminalStateSnapshot, discreteChanged: boolean) => void
  onPendingIdleChange?: (active: boolean) => void
}

/**
 * Lifecycle states that authoritative tmux metadata (`pane_dead === 0`) may resume into `running`.
 * `error` is deliberately absent: it is only left through an explicit `restart`.
 */
const RESUMABLE_PROCESS_STATES: ReadonlySet<TerminalProcessState> = new Set([
  'starting',
  'offline',
])

export class TerminalStateMachine {
  readonly #presetAgentKind: DetectedAgentKind | null
  #statusStrategy: TerminalStatusStrategy
  #blockedPatterns: readonly string[]
  #workingPatterns: readonly string[]
  #runtimePresetPolicy: TerminalPresetPolicy | null = null
  readonly #debounceMs: number
  readonly #pendingIdleMs: number
  readonly #pendingIdleConfirmationsRequired: number
  readonly #pendingIdleCapMs: number
  readonly #sendGraceMs: number
  readonly #oscProgressTtlMs: number
  readonly #timers: StateMachineTimers
  readonly #onChange?: (snapshot: TerminalStateSnapshot, discreteChanged: boolean) => void
  readonly #onPendingIdleChange?: (active: boolean) => void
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
  #detectedRuntimeAgent: DetectedAgentKind | null = null

  #hasHookState = false
  #hasOscAttention = false
  #oscProgressActive = false
  #oscProgressTimer: unknown
  #hadActiveWork = false
  #backgroundWorkActive = false
  #idleVerifyPending = false
  #deferredIdleCandidate: TerminalAgentSignal | undefined

  #pendingSignal: TerminalAgentSignal | undefined
  #debounceTimer: unknown
  #pendingIdleCandidate: TerminalAgentSignal | undefined
  #pendingIdleStartedAt = 0
  #pendingIdleConfirmations = 0
  #pendingIdleRequireMinDuration = false
  #sendGraceUntil = 0
  #sendGraceTimer: unknown
  #disposed = false

  constructor(options: TerminalStateMachineOptions) {
    this.#presetAgentKind = detectAgentKindFromPreset(options.presetId, options.presetCommand)
    this.#statusStrategy = options.statusStrategy ?? 'shell'
    this.#blockedPatterns = options.blockedPatterns ? [...options.blockedPatterns] : []
    this.#workingPatterns = options.workingPatterns ? [...options.workingPatterns] : []
    this.#debounceMs = options.debounceMs ?? STATE_DEBOUNCE_MS
    this.#pendingIdleMs = options.pendingIdleMs ?? PENDING_IDLE_CONFIRM_MS
    this.#pendingIdleConfirmationsRequired =
      options.pendingIdleConfirmations ?? PENDING_IDLE_CONFIRMATIONS
    this.#pendingIdleCapMs =
      options.pendingIdleCapMs ?? Math.max(PENDING_IDLE_CAP_MS, this.#pendingIdleMs)
    this.#sendGraceMs = options.sendGraceMs ?? SEND_STARTUP_GRACE_MS
    this.#oscProgressTtlMs = options.oscProgressTtlMs ?? DEFAULT_OSC_PROGRESS_TTL_MS
    this.#timers = {
      now: options.timers?.now ?? DEFAULT_TIMERS.now,
      setTimer: options.timers?.setTimer ?? DEFAULT_TIMERS.setTimer,
      clearTimer: options.timers?.clearTimer ?? DEFAULT_TIMERS.clearTimer,
    }
    this.#onChange = options.onChange
    this.#onPendingIdleChange = options.onPendingIdleChange
    this.#agentSignal = {
      kind: 'unknown',
      source: 'none',
      confidence: 'low',
      updatedAt: this.#timers.now(),
    }
  }

  get activeAgentKind(): DetectedAgentKind | null {
    return (
      this.#presetAgentKind ??
      detectAgentKindFromCommand(this.#foregroundCommand) ??
      this.#detectedRuntimeAgent
    )
  }

  get effectiveStatusStrategy(): TerminalStatusStrategy {
    return this.#runtimePresetPolicy?.statusStrategy ?? this.#statusStrategy
  }

  /**
   * True when rendered-screen classification should run for this terminal
   * (either a built-in detected agent or a preset using `agent-heuristic`
   * whose foreground has not returned to an interactive shell).
   */
  isHeuristicAgentActive(): boolean {
    if (this.activeAgentKind !== null) return true
    if (this.effectiveStatusStrategy !== 'agent-heuristic') return false
    return !isInteractiveShellCommand(this.#foregroundCommand)
  }

  /** Hot-update the base preset policy (called on `preset_save` / `preset_delete`). */
  updatePresetPolicy(policy: TerminalPresetPolicy): boolean {
    const nextStrategy = policy.statusStrategy ?? 'shell'
    const nextBlocked = policy.blockedPatterns ? [...policy.blockedPatterns] : []
    const nextWorking = policy.workingPatterns ? [...policy.workingPatterns] : []
    const changed =
      this.#statusStrategy !== nextStrategy ||
      !arraysEqual(this.#blockedPatterns, nextBlocked) ||
      !arraysEqual(this.#workingPatterns, nextWorking)
    this.#statusStrategy = nextStrategy
    this.#blockedPatterns = nextBlocked
    this.#workingPatterns = nextWorking
    return changed
  }

  /**
   * Attach or clear a temporary foreground preset policy (for example when a
   * `shell` terminal runs a registered custom agent command interactively).
   */
  setRuntimePresetPolicy(policy: TerminalPresetPolicy | null): boolean {
    const prev = this.#runtimePresetPolicy
    const next =
      policy === null
        ? null
        : {
            ...(policy.statusStrategy !== undefined
              ? { statusStrategy: policy.statusStrategy }
              : {}),
            ...(policy.blockedPatterns !== undefined
              ? { blockedPatterns: [...policy.blockedPatterns] }
              : {}),
            ...(policy.workingPatterns !== undefined
              ? { workingPatterns: [...policy.workingPatterns] }
              : {}),
          }
    const changed =
      (prev === null) !== (next === null) ||
      (prev !== null &&
        next !== null &&
        (prev.statusStrategy !== next.statusStrategy ||
          !arraysEqual(prev.blockedPatterns ?? [], next.blockedPatterns ?? []) ||
          !arraysEqual(prev.workingPatterns ?? [], next.workingPatterns ?? [])))
    this.#runtimePresetPolicy = next
    return changed
  }

  /** True while an active OSC 9;4 progress frame is holding `working`. */
  isOscProgressActive(): boolean {
    return this.#oscProgressActive
  }

  /** True while `PendingIdle` active screen re-confirmation is waiting for consecutive non-working captures. */
  isPendingIdleActive(): boolean {
    return this.#pendingIdleCandidate !== undefined
  }

  /** True while ephemeral descendant processes under `pane_pid` are holding the terminal in `working`. */
  isBackgroundWorkActive(): boolean {
    return this.#backgroundWorkActive
  }

  /** True during the post-send startup grace window before new activity occurs. */
  isInSendGrace(): boolean {
    return this.#sendGraceUntil > 0 && this.#timers.now() < this.#sendGraceUntil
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

  /** Record a CLI agent discovered via runtime child-process (`ps`) inspection. */
  setDetectedRuntimeAgent(kind: DetectedAgentKind | null): void {
    if (this.#disposed) return
    if (this.#detectedRuntimeAgent === kind) return
    this.#detectedRuntimeAgent = kind
  }

  /**
   * Hold final `PendingIdle -> idle_hint` commit while an asynchronous process-tree
   * check is in flight so slow remote `ps` calls cannot race a premature green dot.
   */
  setIdleVerificationPending(pending: boolean): void {
    if (this.#disposed) return
    if (this.#idleVerifyPending === pending) return
    this.#idleVerifyPending = pending
    if (pending) return

    const deferred = this.#deferredIdleCandidate
    this.#deferredIdleCandidate = undefined
    if (
      deferred !== undefined &&
      !this.#backgroundWorkActive &&
      !this.#hasHookState &&
      this.#processState === 'running' &&
      this.#agentSignal.kind === 'working'
    ) {
      this.#applySignal(deferred)
    }
  }

  /**
   * Report whether ephemeral descendant processes spawned under `pane_pid` are
   * currently alive (OS-level agent-agnostic guard against premature `idle_hint`).
   */
  setBackgroundWorkActive(active: boolean): void {
    if (this.#disposed || this.#processState !== 'running') {
      this.#backgroundWorkActive = false
      this.#deferredIdleCandidate = undefined
      return
    }
    if (this.#backgroundWorkActive === active) return
    this.#backgroundWorkActive = active
    const now = this.#timers.now()

    if (active) {
      this.#clearPendingIdleTimer()
      this.#deferredIdleCandidate = undefined
      if (this.#pendingSignal?.kind === 'idle_hint') {
        this.#clearDebounceTimer()
      }
      if (
        !this.#hasHookState &&
        this.#agentSignal.kind !== 'working' &&
        this.#agentSignal.kind !== 'needs_attention'
      ) {
        this.#applySignal({
          kind: 'working',
          source: 'tmux_meta',
          confidence: 'medium',
          updatedAt: now,
        })
      } else if (this.#agentSignal.kind === 'working') {
        this.#hadActiveWork = true
      }
      return
    }

    // All ephemeral descendant processes have exited.
    if (this.#hasHookState || this.#agentSignal.kind !== 'working') return
    const idleCandidate: TerminalAgentSignal = {
      kind: 'idle_hint',
      source: 'tmux_meta',
      confidence: 'medium',
      updatedAt: now,
    }
    if (this.isHeuristicAgentActive()) {
      // Agent mode: run a full PendingIdle handoff window (`>= pendingIdleMs`) so
      // an agent waking up on background task completion stays seamlessly `working`.
      this.#clearDebounceTimer()
      this.#confirmPendingIdleCapture(idleCandidate, now, { requireMinDuration: true })
      return
    }

    // Shell mode: if foreground is back at an interactive shell, commit idle cleanly.
    const fg = this.#foregroundCommand?.trim() ?? ''
    if (fg.length === 0 || isInteractiveShellCommand(fg)) {
      this.#scheduleSignalCandidate(idleCandidate)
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
      this.#clearDebounceTimer()
      this.#clearPendingIdleTimer()
      this.#clearSendGraceTimer()
      this.#clearOscProgress()
      this.#backgroundWorkActive = false
      this.#idleVerifyPending = false
      this.#deferredIdleCandidate = undefined
      if (nextState === 'exited' && prevProcess !== 'exited' && this.#focusedClients === 0) {
        this.#unreadAttention = true
      }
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

  /**
   * Feed raw `%output` bytes strictly for activity timestamps and OSC/BEL
   * attention notifications. Arbitrary output bytes NEVER claim `working`.
   */
  onOutputBytes(rawBytes: Uint8Array): void {
    if (this.#disposed || rawBytes.length === 0) return
    const now = this.#timers.now()
    this.#lastActivityAt = now

    if (this.#processState === 'starting') {
      this.#processState = 'running'
    }

    const notifications = this.#oscParser.feed(rawBytes)
    if (notifications.length > 0 && !this.#hasHookState) {
      for (const ev of notifications) {
        if (ev.protocol === 'osc9_4') {
          if (ev.progressState === 1 || ev.progressState === 3) {
            this.#armOscProgress()
            this.#hasOscAttention = false
            this.#clearPendingIdleTimer()
            this.#deferredIdleCandidate = undefined
            this.#scheduleSignalCandidate({
              kind: 'working',
              source: 'osc_bell',
              confidence: 'medium',
              ...(ev.summary !== undefined ? { summary: ev.summary } : {}),
              updatedAt: now,
            })
          } else if (ev.progressState === 2) {
            this.#clearOscProgress()
            this.#hasOscAttention = true
            this.#clearPendingIdleTimer()
            this.#deferredIdleCandidate = undefined
            this.#scheduleSignalCandidate({
              kind: 'needs_attention',
              source: 'osc_bell',
              confidence: 'medium',
              ...(ev.summary !== undefined ? { summary: ev.summary } : {}),
              updatedAt: now,
            })
          } else if (ev.progressState === 0) {
            const wasProgressActive = this.#oscProgressActive
            this.#clearOscProgress()
            if (
              wasProgressActive &&
              !this.#backgroundWorkActive &&
              this.#agentSignal.kind === 'working' &&
              this.#agentSignal.source === 'osc_bell'
            ) {
              const idleCandidate: TerminalAgentSignal = {
                kind: 'idle_hint',
                source: 'osc_bell',
                confidence: 'medium',
                updatedAt: now,
              }
              if (this.isHeuristicAgentActive()) {
                this.#clearDebounceTimer()
                this.#confirmPendingIdleCapture(idleCandidate, now)
              } else {
                const fg = this.#foregroundCommand?.trim() ?? ''
                if (fg.length === 0 || isInteractiveShellCommand(fg)) {
                  this.#scheduleSignalCandidate(idleCandidate)
                }
              }
            }
          }
          // `progressState === 4` (paused) neither claims `working` nor raises attention.
          continue
        }

        this.#clearOscProgress()
        this.#hasOscAttention = true
        this.#clearPendingIdleTimer()
        this.#deferredIdleCandidate = undefined
        this.#scheduleSignalCandidate({
          kind: 'needs_attention',
          source: 'osc_bell',
          confidence: 'medium',
          ...(ev.summary !== undefined ? { summary: ev.summary } : {}),
          updatedAt: now,
        })
      }
    }
  }

  /** Called when the user or an agent sends input/keys to the terminal. */
  onUserInput(options?: { submitted?: boolean }): void {
    if (this.#disposed) return
    const now = this.#timers.now()
    this.#lastActivityAt = now
    this.#hasOscAttention = false
    this.#clearOscProgress()

    let discreteChanged = false
    if (this.#unreadAttention) {
      this.#unreadAttention = false
      discreteChanged = true
    }

    if (options?.submitted === true && this.#processState === 'running') {
      this.#armSendGrace(now)
    }

    if (
      this.#processState === 'running' &&
      this.#agentSignal.kind === 'needs_attention' &&
      !this.#hasHookState
    ) {
      this.#clearDebounceTimer()
      this.#clearPendingIdleTimer()
      this.#agentSignal = {
        kind: 'unknown',
        source: 'none',
        confidence: 'low',
        updatedAt: now,
      }
      discreteChanged = true
    }

    if (discreteChanged) this.#emit(true)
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
    const now = this.#timers.now()
    let metaChanged = false

    if (
      meta.foregroundCommand !== undefined &&
      meta.foregroundCommand !== this.#foregroundCommand
    ) {
      this.#foregroundCommand = meta.foregroundCommand
      metaChanged = true
      if (isInteractiveShellCommand(meta.foregroundCommand)) {
        this.#detectedRuntimeAgent = null
        this.#runtimePresetPolicy = null
        this.#clearOscProgress()
      }
    }
    if (meta.paneTitle !== undefined && meta.paneTitle !== this.#paneTitle) {
      this.#paneTitle = meta.paneTitle
      metaChanged = true
    }

    if (meta.paneDead === true) {
      this.setProcessState('exited', { exitCode: meta.exitCode ?? null })
      return
    }
    if (meta.paneDead === false && RESUMABLE_PROCESS_STATES.has(this.#processState)) {
      // Only authoritative tmux metadata resumes the lifecycle: a resolved `attach()` or an open
      // control pipe proves nothing about the pane. `error` is never overridden here (explicit
      // `restart` only) and the exit code of the previous run must not outlive the recovery.
      this.setProcessState('running', { exitCode: null })
    }

    // Priority 1: Hook `@helmx_state` (explicit high-confidence signal).
    if (meta.hookStateRaw !== undefined) {
      const trimmedHook = meta.hookStateRaw.trim()
      if (trimmedHook.length > 0) {
        const parsed = parseHookStatePayload(trimmedHook)
        if (parsed !== undefined) {
          this.#hasHookState = true
          this.#hasOscAttention = false
          this.#clearPendingIdleTimer()
          if (parsed.kind === 'working') {
            this.#hadActiveWork = true
            this.#clearSendGraceTimer()
          }
          this.#scheduleSignalCandidate({
            kind: parsed.kind,
            source: 'hook',
            confidence: 'high',
            ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
            updatedAt: now,
          })
          return
        }
      } else if (this.#hasHookState) {
        this.#hasHookState = false
      }
    }

    if (this.#hasHookState) {
      if (metaChanged) this.#emit(false)
      return
    }

    if (this.#processState !== 'running') {
      if (metaChanged) this.#emit(false)
      return
    }

    const agent = this.activeAgentKind
    const heuristicGeneric = agent === null && this.isHeuristicAgentActive()
    if (agent === null && !heuristicGeneric) {
      // Shell mode (no active CLI agent).
      if (this.#hasOscAttention) {
        if (metaChanged) this.#emit(false)
        return
      }
      const fg = this.#foregroundCommand?.trim() ?? ''
      if (fg.length === 0 || isInteractiveShellCommand(fg)) {
        if (this.#backgroundWorkActive) {
          if (metaChanged) this.#emit(false)
          return
        }
        this.#clearPendingIdleTimer()
        this.#scheduleSignalCandidate({
          kind: 'idle_hint',
          source: 'tmux_meta',
          confidence: 'medium',
          updatedAt: now,
        })
      } else {
        if (this.#oscProgressActive) {
          if (metaChanged) this.#emit(false)
          return
        }
        this.#hadActiveWork = true
        this.#clearSendGraceTimer()
        this.#clearPendingIdleTimer()
        const summary = sanitizeSignalSummary(fg)
        this.#scheduleSignalCandidate({
          kind: 'unknown',
          source: 'tmux_meta',
          confidence: 'low',
          ...(summary !== undefined ? { summary } : {}),
          updatedAt: now,
        })
      }
      return
    }

    // Agent mode: inspect OSC `paneTitle` fast-path signals immediately.
    const title = this.#paneTitle ?? ''
    if (agent === 'codex' && title.includes('Action Required')) {
      this.#clearPendingIdleTimer()
      const summary = sanitizeSignalSummary(title)
      this.#scheduleSignalCandidate({
        kind: 'needs_attention',
        source: 'tmux_meta',
        confidence: 'medium',
        ...(summary !== undefined ? { summary } : {}),
        updatedAt: now,
      })
      return
    }
    if (
      GENERIC_TITLE_WORKING_RE.test(title) ||
      (agent === 'codex' && CODEX_TITLE_SPINNER_RE.test(title))
    ) {
      this.#hasOscAttention = false
      this.#hadActiveWork = true
      this.#clearSendGraceTimer()
      this.#clearPendingIdleTimer()
      const summary = sanitizeSignalSummary(title)
      this.#scheduleSignalCandidate({
        kind: 'working',
        source: 'tmux_meta',
        confidence: 'medium',
        ...(summary !== undefined ? { summary } : {}),
        updatedAt: now,
      })
      return
    }

    if (metaChanged) {
      this.#emit(false)
    }
  }

  /**
   * Feed rendered bottom screen lines (from throttled `capture-pane -p -S -20`)
   * into agent-specific classification with `PendingIdle` confirmation.
   */
  onScreenCapture(screenLines: readonly string[]): void {
    if (this.#disposed || this.#processState !== 'running') return
    if (this.#hasHookState) return

    const now = this.#timers.now()
    let agent = this.activeAgentKind

    // Fallback runtime detection via screen/OSC signatures when running inside a shell wrapper.
    if (agent === null && !isInteractiveShellCommand(this.#foregroundCommand)) {
      const detected = detectAgentKindFromScreen(screenLines, this.#paneTitle)
      if (detected !== null) {
        this.#detectedRuntimeAgent = detected
        agent = detected
      }
    }

    const useGenericHeuristic = agent === null && this.isHeuristicAgentActive()
    if (agent === null && !useGenericHeuristic) return

    const extraBlockedPatterns = this.#runtimePresetPolicy?.blockedPatterns ?? this.#blockedPatterns
    const extraWorkingPatterns = this.#runtimePresetPolicy?.workingPatterns ?? this.#workingPatterns

    const classification =
      agent !== null
        ? classifyAgentScreen(agent, {
            screenLines,
            paneTitle: this.#paneTitle,
            extraBlockedPatterns,
            extraWorkingPatterns,
          })
        : classifyGenericAgentScreen({
            screenLines,
            paneTitle: this.#paneTitle,
            extraBlockedPatterns,
            extraWorkingPatterns,
          })
    if (classification.skipUpdate) return

    // Priority 2: OSC/BEL `needs_attention` holds over screen `idle_hint` until user responds or agent resumes working.
    if (this.#hasOscAttention) {
      if (classification.kind === 'working') {
        this.#hasOscAttention = false
      } else if (classification.kind === 'idle_hint') {
        return
      }
    }

    const candidate: TerminalAgentSignal = {
      kind: classification.kind,
      source: classification.source,
      confidence: classification.confidence,
      ...(classification.summary !== undefined ? { summary: classification.summary } : {}),
      updatedAt: now,
    }

    if (candidate.kind === 'working') {
      this.#hadActiveWork = true
      this.#clearSendGraceTimer()
      this.#clearPendingIdleTimer()
      this.#deferredIdleCandidate = undefined
      this.#scheduleSignalCandidate(candidate)
      return
    }

    if (candidate.kind === 'needs_attention') {
      this.#clearOscProgress()
      this.#clearPendingIdleTimer()
      this.#deferredIdleCandidate = undefined
      this.#scheduleSignalCandidate(candidate)
      return
    }

    // While ephemeral background child processes or an active OSC 9;4 progress
    // frame are still alive, hold `working` instead of letting a quiet foreground
    // screen drop prematurely to `idle_hint`.
    if (this.#backgroundWorkActive || this.#oscProgressActive) {
      return
    }

    // `idle_hint`: require consecutive active screen re-confirmations when leaving `working`.
    if (this.#agentSignal.kind === 'working') {
      this.#clearDebounceTimer()
      this.#confirmPendingIdleCapture(candidate, now)
      return
    }

    if (this.#pendingSignal?.kind === 'working') {
      this.#clearDebounceTimer()
    }
    this.#clearPendingIdleTimer()
    this.#scheduleSignalCandidate(candidate)
  }

  /**
   * Immediately flush a pending short debounce transition (useful on explicit
   * `wait` probe). Deliberately does NOT bypass `PendingIdle` ~1.2s confirmation.
   */
  flushPendingTransition(): void {
    if (this.#pendingSignal !== undefined) {
      const candidate = this.#pendingSignal
      this.#clearDebounceTimer()
      this.#applySignal(candidate)
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#backgroundWorkActive = false
    this.#idleVerifyPending = false
    this.#deferredIdleCandidate = undefined
    this.#clearOscProgress()
    this.#clearDebounceTimer()
    this.#clearPendingIdleTimer()
    this.#clearSendGraceTimer()
    this.#oscParser.reset()
  }

  #armOscProgress(): void {
    this.#clearOscProgress()
    this.#oscProgressActive = true
    if (this.#oscProgressTtlMs <= 0) return
    this.#oscProgressTimer = this.#timers.setTimer(() => {
      this.#oscProgressTimer = undefined
      this.#oscProgressActive = false
      if (this.#disposed || this.#hasHookState || this.#backgroundWorkActive) return
      if (this.#agentSignal.kind === 'working' && this.#agentSignal.source === 'osc_bell') {
        const now = this.#timers.now()
        const idleCandidate: TerminalAgentSignal = {
          kind: 'idle_hint',
          source: 'osc_bell',
          confidence: 'low',
          updatedAt: now,
        }
        if (this.isHeuristicAgentActive()) {
          this.#clearDebounceTimer()
          this.#confirmPendingIdleCapture(idleCandidate, now)
        } else {
          const fg = this.#foregroundCommand?.trim() ?? ''
          if (fg.length === 0 || isInteractiveShellCommand(fg)) {
            this.#scheduleSignalCandidate(idleCandidate)
          }
        }
      }
    }, this.#oscProgressTtlMs)
  }

  #clearOscProgress(): void {
    this.#oscProgressActive = false
    if (this.#oscProgressTimer !== undefined) {
      this.#timers.clearTimer(this.#oscProgressTimer)
      this.#oscProgressTimer = undefined
    }
  }

  #armSendGrace(now: number): void {
    this.#clearSendGraceTimer()
    if (this.#sendGraceMs <= 0) return
    this.#sendGraceUntil = now + this.#sendGraceMs
    this.#sendGraceTimer = this.#timers.setTimer(() => {
      this.#sendGraceTimer = undefined
      this.#sendGraceUntil = 0
      if (!this.#disposed) {
        // Wake waiting callers once grace expires even if discrete signal stayed `idle_hint`.
        this.#emit(false)
      }
    }, this.#sendGraceMs)
  }

  #clearSendGraceTimer(): void {
    this.#sendGraceUntil = 0
    if (this.#sendGraceTimer !== undefined) {
      this.#timers.clearTimer(this.#sendGraceTimer)
      this.#sendGraceTimer = undefined
    }
  }

  #confirmPendingIdleCapture(
    candidate: TerminalAgentSignal,
    now: number,
    options?: { requireMinDuration?: boolean },
  ): void {
    if (this.#backgroundWorkActive) {
      this.#clearPendingIdleTimer()
      return
    }
    if (this.#pendingIdleMs <= 0 || this.#pendingIdleConfirmationsRequired <= 1) {
      this.#clearPendingIdleTimer()
      if (this.#idleVerifyPending) {
        this.#deferredIdleCandidate = candidate
        return
      }
      this.#applySignal(candidate)
      return
    }

    // First non-working capture enters PendingIdle; never blindly commit via passive setTimeout.
    if (this.#pendingIdleCandidate === undefined) {
      this.#pendingIdleCandidate = candidate
      this.#pendingIdleStartedAt = now
      this.#pendingIdleConfirmations = 1
      this.#pendingIdleRequireMinDuration = options?.requireMinDuration === true
      this.#onPendingIdleChange?.(true)
      return
    }

    this.#pendingIdleCandidate = candidate
    this.#pendingIdleConfirmations += 1
    const elapsed = now - this.#pendingIdleStartedAt
    const confirmationsReady =
      this.#pendingIdleConfirmations >= this.#pendingIdleConfirmationsRequired &&
      (!this.#pendingIdleRequireMinDuration || elapsed >= this.#pendingIdleMs)
    if (confirmationsReady || elapsed >= this.#pendingIdleCapMs) {
      this.#clearPendingIdleTimer()
      if (this.#idleVerifyPending) {
        this.#deferredIdleCandidate = candidate
        return
      }
      this.#applySignal(candidate)
    }
  }

  #clearPendingIdleTimer(): void {
    const wasActive = this.#pendingIdleCandidate !== undefined
    this.#pendingIdleCandidate = undefined
    this.#pendingIdleStartedAt = 0
    this.#pendingIdleConfirmations = 0
    this.#pendingIdleRequireMinDuration = false
    if (wasActive) {
      this.#onPendingIdleChange?.(false)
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

    // Asymmetric fast-enter `working`: commit real work immediately so brief
    // post-background wake-up turns are never swallowed by debounce; leaving
    // `working` still passes through PendingIdle confirmation.
    if (candidate.kind === 'working') {
      this.#clearDebounceTimer()
      this.#applySignal(candidate)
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

    if (next.kind === 'working') {
      this.#hadActiveWork = true
      this.#clearSendGraceTimer()
      if (this.#unreadAttention) {
        this.#unreadAttention = false
      }
    }

    if (this.#focusedClients === 0) {
      const enteredNeedsAttention =
        next.kind === 'needs_attention' && prevKind !== 'needs_attention'
      const completedRealWorkToIdle =
        next.kind === 'idle_hint' &&
        (prevKind === 'working' || (prevKind === 'unknown' && this.#hadActiveWork))
      if (enteredNeedsAttention || completedRealWorkToIdle) {
        this.#unreadAttention = true
      }
    }

    if (next.kind === 'idle_hint') {
      this.#hadActiveWork = false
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
  exitCode?: number | null
}

const SUMMARY_STATUS_LABELS = {
  offline: { en: 'Node offline', 'zh-CN': '节点离线' } as LocalizedText,
  error: { en: 'Error', 'zh-CN': '错误' } as LocalizedText,
  exited: { en: 'Exited', 'zh-CN': '已退出' } as LocalizedText,
  starting: { en: 'Starting', 'zh-CN': '启动中' } as LocalizedText,
  blocked: { en: 'Needs Attention', 'zh-CN': '待确认' } as LocalizedText,
  working: { en: 'Working', 'zh-CN': '工作中' } as LocalizedText,
  done: { en: 'Done', 'zh-CN': '已完成' } as LocalizedText,
} as const

function resolveSummaryStatusLight(item: TerminalSummarySourceItem): {
  statusTone: WorkspaceTabStatusTone | null
  statusLabel?: LocalizedText
} {
  if (item.processState === 'offline') {
    return { statusTone: 'idle', statusLabel: SUMMARY_STATUS_LABELS.offline }
  }
  if (item.processState === 'error') {
    return { statusTone: 'failed', statusLabel: SUMMARY_STATUS_LABELS.error }
  }
  if (item.processState === 'exited') {
    if (!item.unreadAttention) return { statusTone: null }
    const isErrorExit =
      item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0
    return {
      statusTone: isErrorExit ? 'failed' : 'done',
      statusLabel: SUMMARY_STATUS_LABELS.exited,
    }
  }
  if (item.processState === 'starting') {
    return { statusTone: 'working', statusLabel: SUMMARY_STATUS_LABELS.starting }
  }
  if (item.signalKind === 'needs_attention') {
    return { statusTone: 'blocked', statusLabel: SUMMARY_STATUS_LABELS.blocked }
  }
  if (item.signalKind === 'working') {
    return { statusTone: 'working', statusLabel: SUMMARY_STATUS_LABELS.working }
  }
  if (item.unreadAttention) {
    return { statusTone: 'done', statusLabel: SUMMARY_STATUS_LABELS.done }
  }
  return { statusTone: null }
}

/**
 * Project the global public `summary` doc strictly into 3 badge scalars and
 * discrete per-terminal status fields (no timestamps, byte counters, or text summaries).
 */
export function projectTerminalSummary(
  items: ReadonlyArray<TerminalSummarySourceItem>,
): TerminalSummaryDoc {
  let attentionCount = 0
  let hasError = false
  let hasNeedsAttention = false
  let hasWorking = false

  const terminals: TerminalSummaryEntry[] = items.map((item) => {
    const statusLight = resolveSummaryStatusLight(item)
    if (statusLight.statusTone === 'failed') {
      hasError = true
      attentionCount += 1
    } else if (statusLight.statusTone === 'blocked') {
      hasNeedsAttention = true
      attentionCount += 1
    } else if (statusLight.statusTone === 'done') {
      attentionCount += 1
    } else if (statusLight.statusTone === 'working') {
      hasWorking = true
    }
    return {
      id: item.id,
      processState: item.processState,
      signalKind: item.signalKind,
      unreadAttention: item.unreadAttention,
      attachedClients: item.attachedClients,
      statusTone: statusLight.statusTone,
      ...(statusLight.statusLabel !== undefined ? { statusLabel: statusLight.statusLabel } : {}),
    }
  })

  let attentionTone: TerminalAttentionTone = 'neutral'
  if (hasError) {
    attentionTone = 'error'
  } else if (hasNeedsAttention) {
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
      x.attachedClients !== y.attachedClients ||
      x.statusTone !== y.statusTone
    ) {
      return false
    }
  }
  return true
}
