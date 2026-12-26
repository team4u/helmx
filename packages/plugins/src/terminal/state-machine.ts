/**
 * Evidence-based three-axis orthogonal terminal state machine, agent-specific
 * rendered-screen & OSC title classifiers (`agy`, `claude`, `codex`, generic),
 * OSC/BEL & Hook signal parsers, `PendingIdle` confirmation, `send` startup
 * grace, and low-frequency `TerminalSummaryDoc` projector.
 */
import { TimeoutSlots } from './timeout-slots.js'
import {
  MAX_SUMMARY_LENGTH,
  PENDING_IDLE_CONFIRM_MS,
  SEND_STARTUP_GRACE_MS,
  STATE_DEBOUNCE_MS,
  type TerminalAgentSignal,
  type TerminalDetailedRuntime,
  type TerminalAgentSignalSource,
  type TerminalAttentionTone,
  type TerminalProcessState,
  type TerminalStatusStrategy,
  type TerminalSummaryDoc,
  type TerminalSummaryEntry,
} from './contracts.js'
import { resolveTerminalStatus, TERMINAL_OFFLINE_DETAIL, TERMINAL_STATUS } from './terminal-status.js'
import { isInteractiveShellCommand, normalizeCommandName } from './terminal-input.js'
import { stripAnsiAndControl } from './ring-buffer.js'

export { INTERACTIVE_SHELL_COMMANDS, isInteractiveShellCommand, normalizeCommandName } from './terminal-input.js'

export type DetectedAgentKind = 'agy' | 'claude' | 'codex'

const HOOK_ALLOWED_KINDS: ReadonlySet<string> = new Set(['working', 'needs_attention', 'idle_hint'])
const RUNTIME_WRAPPER_COMMANDS: ReadonlySet<string> = new Set(['node', 'nodejs', 'bun', 'deno', 'python', 'python3'])

export const DEFAULT_BLOCKED_PATTERNS: readonly string[] = [
  'Do you want to proceed?', 'Do you want to continue?', 'Allow once', 'Yes, allow', 'Allow command?',
  'Press Enter to continue', 'press enter to confirm or esc to cancel', '(y/n)', '[y/N]', '[Y/n]', '[y/n]', 'y/n?',
]

const SIGNAL_SOURCE_PRIORITY: Record<TerminalAgentSignalSource, number> = {
  none: 0, output_heuristic: 1, tmux_meta: 2, osc_bell: 3, hook: 4,
}

const GENERIC_SPINNER_WORKING_RE = /^\s*[\u2800-\u28FF]+\s+\S/
const GENERIC_BG_TASKS_WORKING_RE = /·\s*[1-9]\d*\s+(?:task|subagent)/i
const AGY_AGENT_DOCK_RE = /^\s*[●○◐◑◒◓]\s+Agent\(/
const HORIZONTAL_RULE_RE = /^\s*[─━]{8,}\s*$/
const COMPOSER_PROMPT_RE = /^>(?:\s.*)?$/
const GENERIC_TITLE_WORKING_RE = /^[\u2800-\u28FF\u25D0-\u25D3] /
const CLAUDE_TITLE_IDLE_RE = /^\u2733 /
const CLAUDE_LIVE_TURN_SPINNER_RE = /^\s*[\u002A\u00B7\u2722\u2736\u273B\u273D\u2800-\u28FF]\s+\S.*(?:…|\.\.\.)(?:\s+\(\d+[smh](?:\s|·)|\s*$)/
const CLAUDE_BG_AGENTS_RE = /Waiting for [1-9]\d* background agents?/i
const CLAUDE_BG_MCP_RE = /[1-9]\d*\s+MCP\s+tasks?\s+still\s+running/i
const CLAUDE_MCP_ELICITATION_HEADER_RE = /^\s*MCP server ["\u201C].+["\u201D] requests your input\s*$/i
const CLAUDE_YES_OPTION_RE = /^\s*❯?\s*(?:1\.\s*)?yes\b/i
const CODEX_TITLE_SPINNER_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/
const CODEX_SCREEN_WORKING_RE = /^[•◦]\s+Working \([^)]*esc to interrupt\)(?: · .*)?$/

const PENDING_IDLE_CONFIRMATIONS = 3
const PENDING_IDLE_CAP_MS = 1_800
const DEFAULT_OSC_PROGRESS_TTL_MS = 60_000
const DEFAULT_BEL_ECHO_SUPPRESS_MS = 400
const MAX_OSC_BUFFER_CHARS = 2_048
const MAX_CONTROL_STRING_SCAN_CHARS = 2 * 1024 * 1024

export function parseDescendantProcessPids(psOutput: string, rootPid: number): Set<number> {
  const result = new Set<number>()
  if (!Number.isInteger(rootPid) || rootPid <= 0 || psOutput.trim().length === 0) return result
  const childrenByParent = new Map<number, number[]>()
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/)
    if (parts.length < 3) continue
    const pid = Number(parts[0])
    const ppid = Number(parts[1])
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0 || (parts[2] ?? '').toUpperCase().startsWith('Z')) continue
    const list = childrenByParent.get(ppid)
    if (list) list.push(pid)
    else childrenByParent.set(ppid, [pid])
  }
  // Set iteration visits appended children in breadth-first order, including in cyclic input.
  result.add(rootPid)
  for (const parent of result) {
    for (const child of childrenByParent.get(parent) ?? []) result.add(child)
  }
  result.delete(rootPid)
  return result
}

export function findEphemeralDescendantPids(current: ReadonlySet<number>, baseline: ReadonlySet<number>): number[] {
  const out: number[] = []
  for (const pid of current) if (!baseline.has(pid)) out.push(pid)
  return out.sort((a, b) => a - b)
}

export function isRuntimeWrapperCommand(raw: string | undefined): boolean {
  const norm = normalizeCommandName(raw)
  return norm.length > 0 && (RUNTIME_WRAPPER_COMMANDS.has(norm) || /^python3(?:\.\d+)?$/.test(norm))
}

export function detectAgentKindFromCommand(raw: string | undefined): DetectedAgentKind | null {
  const norm = normalizeCommandName(raw)
  if (norm === 'agy' || norm === 'antigravity' || norm === 'antigravity-cli') return 'agy'
  if (norm === 'claude' || norm === 'claude-code') return 'claude'
  return norm === 'codex' ? 'codex' : null
}

export const detectAgentKindFromPreset = (presetId: string | undefined, presetCommand?: string): DetectedAgentKind | null =>
  detectAgentKindFromCommand(presetId) ?? detectAgentKindFromCommand(presetCommand)

export interface DirectChildProcessInfo { readonly processName: string | null; readonly detectedAgent: DetectedAgentKind | null }

const VALID_EXTRACTED_PROCESS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const SCRIPT_WRAPPER_EXECUTABLES: ReadonlySet<string> = new Set([
  'env', 'sh', 'bash', 'zsh', 'dash', 'ash', 'fish', 'node', 'nodejs', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl', 'tsx', 'ts-node',
])

function extractProcessNameFromCommandLine(rawArgs: string): string | null {
  const agent = detectAgentKindFromProcessArgs(rawArgs)
  if (agent !== null) return agent
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  const firstRaw = normalizeCommandName(tokens[0]).replace(/\.(?:m?c?js|ts|py|sh|exe)$/, '')
  if (!firstRaw) return null
  if (!SCRIPT_WRAPPER_EXECUTABLES.has(firstRaw) && !isRuntimeWrapperCommand(firstRaw)) {
    return VALID_EXTRACTED_PROCESS_PATTERN.test(firstRaw) ? firstRaw : null
  }
  for (let i = 1; i < Math.min(tokens.length, 8); i += 1) {
    const token = tokens[i]!
    if (token.startsWith('-') || token.includes('=')) continue
    const base = normalizeCommandName(token).replace(/\.(?:m?c?js|ts|py|sh|exe)$/, '')
    if (!base || SCRIPT_WRAPPER_EXECUTABLES.has(base) || isRuntimeWrapperCommand(base)) continue
    const known = detectAgentKindFromCommand(base)
    if (known) return known
    if (base === 'cli' || base === 'index' || base === 'main' || base === 'run') {
      const parts = token.split(/[\\/]/).filter(Boolean)
      const parent = parts.length >= 2 ? normalizeCommandName(parts[parts.length - 2]) : ''
      if (parent && parent !== 'dist' && parent !== 'bin' && parent !== 'src' && VALID_EXTRACTED_PROCESS_PATTERN.test(parent)) {
        return detectAgentKindFromCommand(parent) ?? parent
      }
      continue
    }
    if (VALID_EXTRACTED_PROCESS_PATTERN.test(base)) return base
  }
  return VALID_EXTRACTED_PROCESS_PATTERN.test(firstRaw) ? firstRaw : null
}

export function extractDirectChildProcessInfo(psOutput: string, shellPid: number): DirectChildProcessInfo {
  if (!Number.isSafeInteger(shellPid) || shellPid <= 0 || psOutput.trim().length === 0) return { processName: null, detectedAgent: null }
  let detectedAgent: DetectedAgentKind | null = null
  let firstProcessName: string | null = null
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(rawLine)
    if (!m || Number(m[2]) !== shellPid || !m[3]) continue
    const agent = detectAgentKindFromProcessArgs(m[3])
    if (agent && !detectedAgent) detectedAgent = agent
    const proc = extractProcessNameFromCommandLine(m[3])
    if (proc && !firstProcessName) firstProcessName = proc
  }
  return { processName: detectedAgent ?? firstProcessName, detectedAgent }
}

export function detectAgentKindFromProcessArgs(rawArgs: string | undefined): DetectedAgentKind | null {
  if (!rawArgs?.trim()) return null
  for (const line of rawArgs.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/).filter(Boolean)
    for (let i = 0; i < Math.min(tokens.length, 4); i += 1) {
      const token = tokens[i]!
      if (token.startsWith('-') && i > 0) continue
      const lower = token.toLowerCase()
      const direct = detectAgentKindFromCommand(normalizeCommandName(token).replace(/\.(?:m?c?js|py|sh|exe)$/, ''))
      if (direct) return direct
      if (lower.includes('@anthropic-ai/claude-code') || /(?:^|[\\/])claude-code(?:[\\/]|$)/.test(lower)) return 'claude'
      if (lower.includes('@openai/codex') || /(?:^|[\\/])codex(?:[\\/]|$)/.test(lower)) return 'codex'
      if (/(?:^|[\\/])antigravity(?:-cli)?(?:[\\/]|$)/.test(lower) || /(?:^|[\\/])agy(?:[\\/]|$)/.test(lower)) return 'agy'
    }
  }
  return null
}

export function detectAgentKindFromScreen(screenLines: readonly string[], paneTitle?: string): DetectedAgentKind | null {
  const title = paneTitle ?? ''
  if (title.includes('Action Required') || CODEX_TITLE_SPINNER_RE.test(title)) return 'codex'
  if (CLAUDE_TITLE_IDLE_RE.test(title) || GENERIC_TITLE_WORKING_RE.test(title)) return 'claude'
  const nonEmpty = screenLines.map((l) => stripAnsiAndControl(l, false)).filter((l) => l.trim().length > 0)
  if (nonEmpty.length === 0) return null
  const recent = nonEmpty.slice(-20).join('\n')
  const lower = recent.toLowerCase()
  if (lower.includes('antigravity cli') || (lower.includes('requesting permission for:') && (lower.includes('do you want to proceed?') || lower.includes('tab amend')))) return 'agy'
  if (lower.includes('claude code') || CLAUDE_BG_AGENTS_RE.test(recent) || (lower.includes('esc to cancel') && lower.includes('enter to confirm'))) return 'claude'
  if (lower.includes('openai codex') || nonEmpty.slice(-3).some((l) => CODEX_SCREEN_WORKING_RE.test(l.trim())) || lower.includes('press enter to confirm or esc to cancel')) return 'codex'
  return null
}

export function sanitizeSignalSummary(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const stripped = stripAnsiAndControl(raw, false).replace(/\s+/g, ' ').trim()
  if (!stripped) return undefined
  const chars = Array.from(stripped)
  return chars.length <= MAX_SUMMARY_LENGTH ? stripped : chars.slice(0, MAX_SUMMARY_LENGTH).join('')
}

export interface ParsedHookSignal { kind: 'working' | 'needs_attention' | 'idle_hint'; summary?: string }

export function parseHookStatePayload(raw: string | undefined): ParsedHookSignal | undefined {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return undefined
  const colonIdx = trimmed.indexOf(':')
  const kindRaw = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).trim()
  if (!HOOK_ALLOWED_KINDS.has(kindRaw)) return undefined
  const summary = sanitizeSignalSummary(colonIdx === -1 ? undefined : trimmed.slice(colonIdx + 1))
  return { kind: kindRaw as ParsedHookSignal['kind'], ...(summary !== undefined ? { summary } : {}) }
}

export interface OscBellNotification {
  protocol: 'osc9' | 'osc9_4' | 'osc777' | 'osc99' | 'bel'
  progressState?: 0 | 1 | 2 | 3 | 4
  progressPercent?: number
  summary?: string
}

type OscBellParserMode = 'ground' | 'esc' | 'osc' | 'dcs_str'
const isCtrlStrIntro = (ch: string) => ch === 'P' || ch === '_' || ch === '^' || ch === 'X'
const isOscNotifPrefix = (buf: string) => buf === '9;' || buf === '99;' || buf === '777;'

export class OscBellParser {
  #decoder = new TextDecoder('utf-8', { fatal: false })
  #mode: OscBellParserMode = 'ground'
  #oscBuffer: string | undefined
  #scanChars = 0

  feed(chunk: Uint8Array | string): OscBellNotification[] {
    const text = typeof chunk === 'string' ? chunk : this.#decoder.decode(chunk, { stream: true })
    const events: OscBellNotification[] = []
    const enter = (mode: OscBellParserMode) => {
      this.#mode = mode
      this.#oscBuffer = mode === 'osc' ? '' : undefined
      this.#scanChars = 0
    }
    const finish = () => {
      if (this.#oscBuffer !== undefined) this.#emitOsc(this.#oscBuffer, events)
      enter('ground')
    }
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!
      switch (this.#mode) {
        case 'ground':
          if (ch === '\x1b') enter('esc')
          else if (ch === '\x07') events.push({ protocol: 'bel' })
          else if (ch === '\x9d') enter('osc')
          else if (ch === '\x90' || ch === '\x98' || ch === '\x9e' || ch === '\x9f') enter('dcs_str')
          break
        case 'esc':
          // tmux Ptmux can double ESC inside a control string.
          if (ch === '\\') finish()
          else if (ch === ']') enter('osc')
          else if (isCtrlStrIntro(ch)) enter('dcs_str')
          else if (ch !== '\x1b') enter('ground')
          break
        case 'osc':
        case 'dcs_str':
          if (ch === '\x9c' || (this.#mode === 'osc' && ch === '\x07')) finish()
          else if (ch === '\x1b') this.#mode = 'esc'
          else if (ch === '\x18' || ch === '\x1a' || ++this.#scanChars > MAX_CONTROL_STRING_SCAN_CHARS) enter('ground')
          else if (this.#oscBuffer !== undefined) {
            const buf = this.#oscBuffer + ch
            const sep = buf.indexOf(';')
            const discard = buf.length > MAX_OSC_BUFFER_CHARS || (sep === -1 ? buf.length >= 4 : sep === buf.length - 1 && !isOscNotifPrefix(buf))
            this.#oscBuffer = discard ? undefined : buf
          }
          break
      }
    }
    return events
  }

  reset(): void {
    this.#decoder = new TextDecoder('utf-8', { fatal: false })
    this.#mode = 'ground'
    this.#oscBuffer = undefined
    this.#scanChars = 0
  }

  #emitOsc(payload: string, out: OscBellNotification[]): void {
    if (payload.startsWith('9;4;')) {
      const [sRaw, pRaw] = payload.slice(4).split(';')
      const stateNum = Number(sRaw)
      if (Number.isInteger(stateNum) && stateNum >= 0 && stateNum <= 4) {
        const progressState = stateNum as 0 | 1 | 2 | 3 | 4
        const rawPct = pRaw?.trim() ? Number(pRaw) : undefined
        const progressPercent = rawPct !== undefined && Number.isFinite(rawPct) && rawPct >= 0 && rawPct <= 100 ? Math.round(rawPct) : undefined
        const summary = progressState === 1 && progressPercent !== undefined ? `Working (${progressPercent}%)` : progressState === 2 ? 'Error' : undefined
        out.push({ protocol: 'osc9_4', progressState, ...(progressPercent !== undefined ? { progressPercent } : {}), ...(summary !== undefined ? { summary } : {}) })
      }
      return
    }
    if (payload.startsWith('9;')) {
      const summary = sanitizeSignalSummary(payload.slice(2))
      out.push({ protocol: 'osc9', ...(summary !== undefined ? { summary } : {}) })
    } else if (payload.startsWith('777;notify;')) {
      const rest = payload.slice(11)
      const sep = rest.indexOf(';')
      const title = sep === -1 ? rest : rest.slice(0, sep)
      const body = sep === -1 ? '' : rest.slice(sep + 1)
      const summary = sanitizeSignalSummary(body && title ? `${title}: ${body}` : title || body)
      out.push({ protocol: 'osc777', ...(summary !== undefined ? { summary } : {}) })
    } else if (payload.startsWith('99;')) {
      const rest = payload.slice(3)
      const sep = rest.indexOf(';')
      const summary = sanitizeSignalSummary(sep === -1 ? rest : rest.slice(sep + 1))
      out.push({ protocol: 'osc99', ...(summary !== undefined ? { summary } : {}) })
    }
  }
}

function matchTailSubstring(tailLines: readonly string[], limit: number, patterns: readonly string[], minLen: number): string | undefined {
  const bottom = tailLines.slice(-limit)
  for (let i = bottom.length - 1; i >= 0; i -= 1) {
    const lower = bottom[i]!.toLowerCase()
    for (const pat of patterns) {
      if ((minLen > 0 ? pat.trim().length < minLen : pat.length === 0)) continue
      if (lower.includes(pat.toLowerCase())) return sanitizeSignalSummary(bottom[i])
    }
  }
  return undefined
}

export const matchBlockedTailHeuristic = (tailLines: readonly string[], extra?: readonly string[]): string | undefined =>
  matchTailSubstring(tailLines, 8, extra?.length ? [...extra, ...DEFAULT_BLOCKED_PATTERNS] : DEFAULT_BLOCKED_PATTERNS, 0)

export const matchWorkingTailHeuristic = (tailLines: readonly string[], patterns?: readonly string[]): string | undefined =>
  patterns?.length ? matchTailSubstring(tailLines, 6, patterns, 3) : undefined

export interface AgentScreenClassification {
  kind: 'needs_attention' | 'working' | 'idle_hint'
  source: 'tmux_meta' | 'output_heuristic'
  confidence: 'medium' | 'low'
  summary?: string
  skipUpdate?: boolean
}

const arraysEqual = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i])

function findBackgroundTasksWorkingSummary(bottom15: readonly string[]): string | undefined {
  const ruleIdx: number[] = []
  bottom15.forEach((l, i) => { if (HORIZONTAL_RULE_RE.test(l)) ruleIdx.push(i) })
  for (let r = ruleIdx.length - 1; r >= 1; r -= 1) {
    const top = ruleIdx[r - 1]!, bot = ruleIdx[r]!
    if (bot - top > 1 && COMPOSER_PROMPT_RE.test(bottom15[top + 1]!)) {
      const dock = bottom15.slice(bot + 1).find((l) => AGY_AGENT_DOCK_RE.test(l))
      if (dock !== undefined) return sanitizeSignalSummary(dock) ?? ''
      break
    }
  }
  const bottom5 = bottom15.slice(-5)
  const tasksLine = bottom5.find((l) => GENERIC_BG_TASKS_WORKING_RE.test(l))
  if (tasksLine === undefined) return undefined
  return sanitizeSignalSummary([...bottom5].reverse().find((l) => AGY_AGENT_DOCK_RE.test(l)) ?? tasksLine) ?? ''
}

interface ScreenInput {
  screenLines: readonly string[]
  paneTitle?: string
  extraBlockedPatterns?: readonly string[]
  extraWorkingPatterns?: readonly string[]
}

const SKIP_OVERLAY: AgentScreenClassification = { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', skipUpdate: true }
const makeHit = (kind: AgentScreenClassification['kind'], summary?: string, source: AgentScreenClassification['source'] = 'output_heuristic'): AgentScreenClassification =>
  ({ kind, source, confidence: 'medium', ...(summary ? { summary } : {}) })

export function classifyAgentScreen(agent: DetectedAgentKind | null, input: ScreenInput): AgentScreenClassification {
  const title = input.paneTitle ?? ''
  const recent = input.screenLines.map((line) => stripAnsiAndControl(line, false)).filter((line) => line.trim()).slice(-60)
  const lower = recent.join('\n').toLowerCase()
  const has = (...needles: string[]) => needles.some((needle) => lower.includes(needle))
  // Prefer the most specific prompt, then the last matching line for that prompt.
  const attention = (...prompts: string[]) => {
    for (const prompt of prompts) {
      const summary = matchTailSubstring(recent, 60, [prompt], 0)
      if (summary !== undefined) return makeHit('needs_attention', summary)
    }
    return makeHit('needs_attention')
  }

  // Overlay and approval rules must precede both custom patterns and activity signals.
  if (agent === 'agy') {
    if (has('requesting permission for:') && has('do you want to proceed?', 'tab amend', 'edit command')) {
      return attention('requesting permission for:', 'do you want to proceed?')
    }
    if (has('do you trust the contents of this project?') && has('yes, i trust this folder', 'enter confirm')) {
      return makeHit('needs_attention', 'Do you trust the contents of this project?')
    }
  } else if (agent === 'claude') {
    const footer = recent.slice(-3).join('\n').toLowerCase()
    if (footer.includes('showing detailed transcript') && ['ctrl+o', 'ctrl+e', '↑↓ scroll', '? for shortcuts'].some((s) => footer.includes(s))) return SKIP_OVERLAY
    if (has('select model') && has('enter to set as default') && has('esc to cancel') && !has('do you want to proceed?', 'enter to select')) return SKIP_OVERLAY
    const form = has('esc to cancel') && (has('enter to confirm', 'enter to select', 'run a dynamic workflow?') || recent.some((l) => CLAUDE_MCP_ELICITATION_HEADER_RE.test(l)))
    const permission = has('waiting for permission', 'do you want to allow this connection?') ||
      (has('do you want to proceed?') && (has('esc to cancel', 'bash command', 'tab to amend', 'ctrl+e to explain') || recent.some((l) => CLAUDE_YES_OPTION_RE.test(l))))
    if (form || permission) return attention('do you want to proceed?', 'waiting for permission', 'esc to cancel')
  } else if (agent === 'codex') {
    if (has('↑/↓ to scroll') && has('pgup/pgdn to') && has('q to quit')) return SKIP_OVERLAY
    if (title.includes('Action Required')) return makeHit('needs_attention', sanitizeSignalSummary(title), 'tmux_meta')
    if (has('press enter to confirm or esc to cancel', 'allow command?', 'enter to submit answer', 'enter to submit all', 'do you trust the contents of this directory?')) {
      return attention('allow command?', 'press enter to confirm or esc to cancel', 'do you trust the contents of this directory?', 'enter to submit')
    }
  }
  const blocked = matchBlockedTailHeuristic(recent, input.extraBlockedPatterns)
  if (blocked !== undefined) return makeHit('needs_attention', blocked)

  const titleSpinner = agent === 'codex' ? CODEX_TITLE_SPINNER_RE : GENERIC_TITLE_WORKING_RE
  if (agent !== 'agy' && titleSpinner.test(title)) return makeHit('working', sanitizeSignalSummary(title), 'tmux_meta')
  const titleIdle = agent === 'claude' ? CLAUDE_TITLE_IDLE_RE.test(title) : agent === 'codex' && title.trim() !== ''
  const idle = makeHit('idle_hint', undefined, titleIdle ? 'tmux_meta' : 'output_heuristic')
  if (agent === 'claude') {
    const tail = recent.slice(-12)
    const line = tail.find((l) => /esc to interrupt/i.test(l)) ?? tail.find((l) => CLAUDE_BG_AGENTS_RE.test(l)) ?? tail.find((l) => CLAUDE_LIVE_TURN_SPINNER_RE.test(l))
    if (line !== undefined || CLAUDE_BG_MCP_RE.test(tail.join('\n'))) return makeHit('working', sanitizeSignalSummary(line ?? tail.at(-1)))
  } else if (agent === 'codex') {
    if (has('■ conversation interrupted')) return idle
    const line = recent.slice(-3).find((l) => CODEX_SCREEN_WORKING_RE.test(l.trim()))
    if (line !== undefined) return makeHit('working', sanitizeSignalSummary(line))
  } else {
    const spinner = recent.find((l) => GENERIC_SPINNER_WORKING_RE.test(l))
    if (spinner !== undefined) return makeHit('working', sanitizeSignalSummary(spinner))
    const tasks = findBackgroundTasksWorkingSummary(recent.slice(-15))
    if (tasks !== undefined) return makeHit('working', tasks)
  }
  const working = matchWorkingTailHeuristic(recent, input.extraWorkingPatterns) ??
    (agent === null || agent === 'agy' ? matchTailSubstring(recent, agent === 'agy' ? 8 : 6, ['esc to interrupt'], 0) : undefined)
  return working === undefined ? idle : makeHit('working', working)
}

export type TerminalStateSnapshot = Omit<TerminalDetailedRuntime, 'id' | 'attachedClients' | 'cols' | 'rows'>
export interface TerminalPresetPolicy {
  statusStrategy?: TerminalStatusStrategy; blockedPatterns?: readonly string[]; workingPatterns?: readonly string[]
}
export interface TerminalStateMachineOptions extends TerminalPresetPolicy {
  presetId?: string; presetCommand?: string
  debounceMs?: number; pendingIdleMs?: number; pendingIdleConfirmations?: number; pendingIdleCapMs?: number
  sendGraceMs?: number; oscProgressTtlMs?: number; belEchoSuppressMs?: number
  now?: () => number
  onChange?: (snapshot: TerminalStateSnapshot, discreteChanged: boolean) => void
  onPendingIdleChange?: (active: boolean) => void
}

function copyPolicy(policy: TerminalPresetPolicy, defaultStrategy?: TerminalStatusStrategy): TerminalPresetPolicy {
  return {
    statusStrategy: policy.statusStrategy ?? defaultStrategy,
    blockedPatterns: policy.blockedPatterns?.slice(),
    workingPatterns: policy.workingPatterns?.slice(),
  }
}

function samePolicy(a: TerminalPresetPolicy | null, b: TerminalPresetPolicy | null): boolean {
  if (!a || !b) return a === b
  return a.statusStrategy === b.statusStrategy && arraysEqual(a.blockedPatterns ?? [], b.blockedPatterns ?? []) &&
    arraysEqual(a.workingPatterns ?? [], b.workingPatterns ?? [])
}

const RESUMABLE_PROCESS_STATES: ReadonlySet<TerminalProcessState> = new Set(['starting', 'offline', 'error'])
type SmTimerSlot = 'debounce' | 'sendGrace' | 'oscProgress'

export class TerminalStateMachine {
  readonly #presetAgentKind: DetectedAgentKind | null
  readonly #lockedPresetProcess: string | null
  #presetPolicy: TerminalPresetPolicy
  #runtimePresetPolicy: TerminalPresetPolicy | null = null
  readonly #debounceMs: number
  readonly #pendingIdleMs: number
  readonly #pendingIdleConfirmationsRequired: number
  readonly #pendingIdleCapMs: number
  readonly #sendGraceMs: number
  readonly #oscProgressTtlMs: number
  readonly #belEchoSuppressMs: number
  readonly #now: () => number
  readonly #timers = new TimeoutSlots<SmTimerSlot>()
  readonly #onChange?: (snapshot: TerminalStateSnapshot, discreteChanged: boolean) => void
  readonly #onPendingIdleChange?: (active: boolean) => void
  readonly #oscParser = new OscBellParser()

  readonly #state: Omit<TerminalStateSnapshot, 'activeProcess'>
  #focusedClients = 0
  #detectedRuntimeAgent: DetectedAgentKind | null = null
  #detectedRuntimeProcess: string | null = null
  #hasHookState = false
  #hasOscAttention = false
  #oscProgressActive = false
  #hadActiveWork = false
  #backgroundWorkActive = false
  #idleVerifyPending = false
  #deferredIdleCandidate: TerminalAgentSignal | undefined
  #pendingSignal: TerminalAgentSignal | undefined
  #pendingIdle?: { startedAt: number; confirmations: number; requireMinDuration: boolean }
  #sendGraceUntil = 0
  #lastNonSubmitInputAt = -Infinity
  #disposed = false

  constructor(options: TerminalStateMachineOptions) {
    this.#presetAgentKind = detectAgentKindFromPreset(options.presetId, options.presetCommand)
    const rawId = normalizeCommandName(options.presetId)
    const rawCmd = normalizeCommandName(options.presetCommand)
    this.#lockedPresetProcess = rawId && rawId !== 'shell' && !isInteractiveShellCommand(rawId)
      ? (this.#presetAgentKind ?? (rawCmd && !isInteractiveShellCommand(rawCmd) ? rawCmd : rawId)) : null
    this.#presetPolicy = copyPolicy(options, 'shell')
    this.#debounceMs = options.debounceMs ?? STATE_DEBOUNCE_MS
    this.#pendingIdleMs = options.pendingIdleMs ?? PENDING_IDLE_CONFIRM_MS
    this.#pendingIdleConfirmationsRequired = options.pendingIdleConfirmations ?? PENDING_IDLE_CONFIRMATIONS
    this.#pendingIdleCapMs = options.pendingIdleCapMs ?? Math.max(PENDING_IDLE_CAP_MS, this.#pendingIdleMs)
    this.#sendGraceMs = options.sendGraceMs ?? SEND_STARTUP_GRACE_MS
    this.#oscProgressTtlMs = options.oscProgressTtlMs ?? DEFAULT_OSC_PROGRESS_TTL_MS
    this.#belEchoSuppressMs = options.belEchoSuppressMs ?? DEFAULT_BEL_ECHO_SUPPRESS_MS
    this.#now = options.now ?? (() => Date.now())
    this.#onChange = options.onChange
    this.#onPendingIdleChange = options.onPendingIdleChange
    this.#state = {
      processState: 'starting', unreadAttention: false,
      agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: this.#now() },
    }
  }

  get processState() { return this.#state.processState }
  get foregroundCommand() { return this.#state.foregroundCommand }
  get signalKind() { return this.#state.agentSignal.kind }

  get activeAgentKind(): DetectedAgentKind | null {
    return this.#presetAgentKind ?? detectAgentKindFromCommand(this.#state.foregroundCommand) ?? this.#detectedRuntimeAgent
  }

  get activeProcess(): string | undefined {
    if (this.#lockedPresetProcess !== null) return this.#lockedPresetProcess
    const fg = this.#state.foregroundCommand?.trim() ?? ''
    if (!fg || isInteractiveShellCommand(fg)) return 'shell'
    if (this.#detectedRuntimeProcess !== null) return this.#detectedRuntimeProcess
    return detectAgentKindFromCommand(fg) ?? (normalizeCommandName(fg) || undefined)
  }

  get effectiveStatusStrategy(): TerminalStatusStrategy { return this.#runtimePresetPolicy?.statusStrategy ?? this.#presetPolicy.statusStrategy ?? 'shell' }
  isHeuristicAgentActive(): boolean {
    return this.activeAgentKind !== null || (this.effectiveStatusStrategy === 'agent-heuristic' && !isInteractiveShellCommand(this.#state.foregroundCommand))
  }

  updatePresetPolicy(policy: TerminalPresetPolicy): boolean {
    const prev = this.#presetPolicy
    this.#presetPolicy = copyPolicy(policy, 'shell')
    return !samePolicy(prev, this.#presetPolicy)
  }

  syncForegroundPolicy(fg: string | undefined, resolve: (command: string) => TerminalPresetPolicy | null): boolean {
    const command = fg?.trim()
    const policy = this.#presetPolicy.statusStrategy === 'shell' && command && !isInteractiveShellCommand(command) ? resolve(command) : null
    const prev = this.#runtimePresetPolicy
    this.#runtimePresetPolicy = policy && copyPolicy(policy)
    return !samePolicy(prev, this.#runtimePresetPolicy)
  }

  isOscProgressActive(): boolean { return this.#oscProgressActive }
  isPendingIdleActive(): boolean { return this.#pendingIdle !== undefined }
  isBackgroundWorkActive(): boolean { return this.#backgroundWorkActive }
  isInSendGrace(): boolean { return this.#sendGraceUntil > 0 && this.#now() < this.#sendGraceUntil }

  get snapshot(): TerminalStateSnapshot {
    const snapshot: TerminalStateSnapshot = { ...this.#state, agentSignal: { ...this.#state.agentSignal } }
    const activeProcess = this.activeProcess
    if (activeProcess !== undefined) snapshot.activeProcess = activeProcess
    return snapshot
  }

  setFocusedClients(count: number): void {
    this.#focusedClients = Math.max(0, Math.floor(count))
    if (this.#focusedClients > 0 && this.#state.unreadAttention) { this.#state.unreadAttention = false; this.#emit(true) }
  }

  clearUnreadAttention(): boolean {
    if (this.#disposed || !this.#state.unreadAttention) return false
    this.#state.unreadAttention = false; this.#emit(true); return true
  }

  setDetectedRuntimeAgent(kind: DetectedAgentKind | null): void {
    if (!this.#disposed && this.#detectedRuntimeAgent !== kind) this.#detectedRuntimeAgent = kind
  }

  setDetectedRuntimeProcess(name: string | null): void {
    if (this.#disposed) return
    const next = name !== null ? (normalizeCommandName(name) || null) : null
    if (this.#detectedRuntimeProcess === next) return
    this.#detectedRuntimeProcess = next
    this.#emit(false)
  }

  setIdleVerificationPending(pending: boolean): void {
    if (this.#disposed || this.#idleVerifyPending === pending) return
    this.#idleVerifyPending = pending
    if (pending) return
    const deferred = this.#deferredIdleCandidate
    this.#deferredIdleCandidate = undefined
    if (deferred && !this.#backgroundWorkActive && !this.#hasHookState && this.#state.processState === 'running' && this.signalKind === 'working') {
      this.#applySignal(deferred)
    }
  }

  setBackgroundWorkActive(active: boolean): void {
    if (this.#disposed || this.#state.processState !== 'running') { this.#backgroundWorkActive = false; this.#deferredIdleCandidate = undefined; return }
    if (this.#backgroundWorkActive === active) return
    this.#backgroundWorkActive = active
    const now = this.#now()
    if (active) {
      this.#clearPendingIdle(); this.#deferredIdleCandidate = undefined
      if (this.#pendingSignal?.kind === 'idle_hint') this.#clearDebounce()
      if (!this.#hasHookState && this.signalKind !== 'working' && this.signalKind !== 'needs_attention') {
        this.#applySignal({ kind: 'working', source: 'tmux_meta', confidence: 'medium', updatedAt: now })
      } else if (this.signalKind === 'working') this.#hadActiveWork = true
      return
    }
    if (!this.#hasHookState && this.signalKind === 'working') {
      this.#handoffToIdle({ kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: now }, now, { requireMinDuration: true })
    }
  }

  setProcessState(nextState: TerminalProcessState, meta?: { exitCode?: number | null; errorMessage?: string }): void {
    const prevProcess = this.#state.processState, prevUnread = this.#state.unreadAttention, prevKind = this.signalKind
    this.#state.processState = nextState
    if (meta?.exitCode !== undefined) this.#state.exitCode = meta.exitCode
    if (meta?.errorMessage !== undefined) this.#state.errorMessage = meta.errorMessage
    else if (nextState === 'running' || nextState === 'starting') delete this.#state.errorMessage
    if (nextState === 'exited' || nextState === 'offline' || nextState === 'error') {
      this.#clearDebounce(); this.#clearPendingIdle(); this.#clearSendGrace(); this.#clearOscProgress()
      this.#backgroundWorkActive = false; this.#idleVerifyPending = false; this.#deferredIdleCandidate = undefined
      if (nextState === 'exited' && prevProcess !== 'exited' && this.#focusedClients === 0) this.#state.unreadAttention = true
      if (prevProcess === 'running' && (nextState === 'exited' || nextState === 'error')) this.#state.lastActivityAt = this.#now()
      if (nextState === 'exited' && this.signalKind === 'working') {
        this.#state.agentSignal = { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: this.#now() }
      }
    }
    this.#emit(prevProcess !== this.#state.processState || prevUnread !== this.#state.unreadAttention || prevKind !== this.signalKind)
  }

  onOutputBytes(rawBytes: Uint8Array): void {
    if (this.#disposed || rawBytes.length === 0) return
    const now = this.#now()
    if (this.#state.processState === 'starting') this.#state.processState = 'running'
    const notifications = this.#oscParser.feed(rawBytes)
    if (notifications.length === 0 || this.#hasHookState) return
    for (const ev of notifications) {
      if (ev.protocol === 'osc9_4') {
        if (ev.progressState === 1 || ev.progressState === 3) {
          this.#armOscProgress(); this.#hasOscAttention = false; this.#clearPendingIdle(); this.#deferredIdleCandidate = undefined
          this.#scheduleSignalCandidate({ kind: 'working', source: 'osc_bell', confidence: 'medium', ...(ev.summary !== undefined ? { summary: ev.summary } : {}), updatedAt: now })
        } else if (ev.progressState === 2) {
          this.#raiseOscAttention(ev.summary, now)
        } else if (ev.progressState === 0) {
          const wasActive = this.#oscProgressActive
          this.#clearOscProgress()
          if (wasActive && !this.#backgroundWorkActive && this.signalKind === 'working' && this.#state.agentSignal.source === 'osc_bell') {
            this.#handoffToIdle({ kind: 'idle_hint', source: 'osc_bell', confidence: 'medium', updatedAt: now }, now)
          }
        }
        continue
      }
      if (ev.protocol === 'bel' && this.#shouldSuppressBelEcho(now)) continue
      this.#raiseOscAttention(ev.summary, now)
    }
  }

  onUserInput(options?: { submitted?: boolean }): void {
    if (this.#disposed) return
    const now = this.#now()
    this.#state.lastActivityAt = now
    this.#lastNonSubmitInputAt = options?.submitted === true ? -Infinity : now
    this.#hasOscAttention = false
    this.#clearOscProgress()
    let discreteChanged = false
    if (this.#state.unreadAttention) { this.#state.unreadAttention = false; discreteChanged = true }
    if (options?.submitted === true && this.#state.processState === 'running') this.#armSendGrace(now)
    if (this.#state.processState === 'running' && this.signalKind === 'needs_attention' && !this.#hasHookState) {
      this.#clearDebounce(); this.#clearPendingIdle()
      this.#state.agentSignal = { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: now }
      discreteChanged = true
    }
    if (discreteChanged || options?.submitted === true) this.#emit(discreteChanged)
  }

  onTmuxMetadata(meta: { foregroundCommand?: string; paneTitle?: string; paneDead?: boolean; exitCode?: number | null; hookStateRaw?: string }): void {
    if (this.#disposed) return
    const now = this.#now()
    let metaChanged = false
    if (meta.foregroundCommand !== undefined && meta.foregroundCommand !== this.#state.foregroundCommand) {
      if (this.#state.foregroundCommand !== undefined) this.#state.lastActivityAt = now
      this.#state.foregroundCommand = meta.foregroundCommand
      metaChanged = true
      this.#detectedRuntimeProcess = null
      if (isInteractiveShellCommand(meta.foregroundCommand)) {
        this.#detectedRuntimeAgent = null; this.#runtimePresetPolicy = null; this.#clearOscProgress()
      }
    }
    if (meta.paneTitle !== undefined && meta.paneTitle !== this.#state.paneTitle) { this.#state.paneTitle = meta.paneTitle; metaChanged = true }
    if (meta.paneDead === true) { this.setProcessState('exited', { exitCode: meta.exitCode ?? null }); return }
    if (meta.paneDead === false && RESUMABLE_PROCESS_STATES.has(this.#state.processState)) this.setProcessState('running', { exitCode: null })

    if (meta.hookStateRaw !== undefined) {
      const trimmedHook = meta.hookStateRaw.trim()
      if (trimmedHook) {
        const parsed = parseHookStatePayload(trimmedHook)
        if (parsed) {
          this.#hasHookState = true; this.#hasOscAttention = false; this.#clearPendingIdle()
          if (parsed.kind === 'working') { this.#hadActiveWork = true; this.#clearSendGrace() }
          this.#scheduleSignalCandidate({ kind: parsed.kind, source: 'hook', confidence: 'high', ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}), updatedAt: now })
          return
        }
      } else if (this.#hasHookState) this.#hasHookState = false
    }
    if (this.#hasHookState || this.#state.processState !== 'running') { if (metaChanged) this.#emit(false); return }

    const agent = this.activeAgentKind
    if (agent === null && !this.isHeuristicAgentActive()) {
      if (this.#hasOscAttention) { if (metaChanged) this.#emit(false); return }
      const fg = this.#state.foregroundCommand?.trim() ?? ''
      if (!fg || isInteractiveShellCommand(fg)) {
        if (this.#backgroundWorkActive) { if (metaChanged) this.#emit(false); return }
        this.#clearPendingIdle()
        this.#scheduleSignalCandidate({ kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: now })
      } else {
        if (this.#oscProgressActive) { if (metaChanged) this.#emit(false); return }
        this.#hadActiveWork = true; this.#clearSendGrace(); this.#clearPendingIdle()
        const summary = sanitizeSignalSummary(fg)
        this.#scheduleSignalCandidate({ kind: 'unknown', source: 'tmux_meta', confidence: 'low', ...(summary !== undefined ? { summary } : {}), updatedAt: now })
      }
      return
    }

    const title = this.#state.paneTitle ?? ''
    if (agent === 'codex' && title.includes('Action Required')) {
      this.#clearPendingIdle()
      const summary = sanitizeSignalSummary(title)
      this.#scheduleSignalCandidate({ kind: 'needs_attention', source: 'tmux_meta', confidence: 'medium', ...(summary !== undefined ? { summary } : {}), updatedAt: now })
      return
    }
    if (GENERIC_TITLE_WORKING_RE.test(title) || (agent === 'codex' && CODEX_TITLE_SPINNER_RE.test(title))) {
      this.#hasOscAttention = false; this.#hadActiveWork = true; this.#clearSendGrace(); this.#clearPendingIdle()
      const summary = sanitizeSignalSummary(title)
      this.#scheduleSignalCandidate({ kind: 'working', source: 'tmux_meta', confidence: 'medium', ...(summary !== undefined ? { summary } : {}), updatedAt: now })
      return
    }
    if (metaChanged) this.#emit(false)
  }

  onScreenCapture(screenLines: readonly string[]): void {
    if (this.#disposed || this.#state.processState !== 'running' || this.#hasHookState) return
    const now = this.#now()
    let agent = this.activeAgentKind
    if (agent === null && !isInteractiveShellCommand(this.#state.foregroundCommand)) {
      const detected = detectAgentKindFromScreen(screenLines, this.#state.paneTitle)
      if (detected) { this.#detectedRuntimeAgent = detected; agent = detected }
    }
    if (agent === null && !this.isHeuristicAgentActive()) return
    const input = {
      screenLines, paneTitle: this.#state.paneTitle,
      extraBlockedPatterns: this.#runtimePresetPolicy?.blockedPatterns ?? this.#presetPolicy.blockedPatterns ?? [],
      extraWorkingPatterns: this.#runtimePresetPolicy?.workingPatterns ?? this.#presetPolicy.workingPatterns ?? [],
    }
    const cls = classifyAgentScreen(agent, input)
    if (cls.skipUpdate) return
    if (this.#hasOscAttention) {
      if (cls.kind === 'working') this.#hasOscAttention = false
      else if (cls.kind === 'idle_hint') return
    }
    const candidate: TerminalAgentSignal = { ...cls, updatedAt: now }
    if (candidate.kind === 'working' || candidate.kind === 'needs_attention') {
      if (candidate.kind === 'working') {
        this.#hadActiveWork = true
        this.#clearSendGrace()
      } else this.#clearOscProgress()
      this.#clearPendingIdle()
      this.#deferredIdleCandidate = undefined
      return this.#scheduleSignalCandidate(candidate)
    }
    if (this.#backgroundWorkActive || this.#oscProgressActive) return
    if (this.signalKind === 'working') { this.#clearDebounce(); this.#confirmPendingIdleCapture(candidate, now); return }
    if (this.#pendingSignal?.kind === 'working') this.#clearDebounce()
    this.#clearPendingIdle()
    this.#scheduleSignalCandidate(candidate)
  }

  flushPendingTransition(): void {
    if (this.#pendingSignal !== undefined) {
      const c = this.#pendingSignal
      this.#clearDebounce()
      this.#applySignal(c)
    }
  }

  dispose(): void {
    this.#disposed = true; this.#backgroundWorkActive = false; this.#idleVerifyPending = false
    this.#deferredIdleCandidate = undefined; this.#lastNonSubmitInputAt = -Infinity
    this.#clearOscProgress(); this.#clearDebounce(); this.#clearPendingIdle(); this.#clearSendGrace()
    this.#oscParser.reset()
  }

  #shouldSuppressBelEcho(now: number): boolean {
    if (this.#belEchoSuppressMs <= 0 || this.signalKind === 'working') return false
    const elapsed = now - this.#lastNonSubmitInputAt
    return elapsed >= 0 && elapsed <= this.#belEchoSuppressMs
  }


  #raiseOscAttention(summary: string | undefined, now: number): void {
    this.#clearOscProgress(); this.#hasOscAttention = true; this.#clearPendingIdle(); this.#deferredIdleCandidate = undefined
    this.#scheduleSignalCandidate({ kind: 'needs_attention', source: 'osc_bell', confidence: 'medium', ...(summary !== undefined ? { summary } : {}), updatedAt: now })
  }

  #handoffToIdle(idleCandidate: TerminalAgentSignal, now: number, options?: { requireMinDuration?: boolean }): void {
    if (this.isHeuristicAgentActive()) { this.#clearDebounce(); this.#confirmPendingIdleCapture(idleCandidate, now, options); return }
    const fg = this.#state.foregroundCommand?.trim() ?? ''
    if (!fg || isInteractiveShellCommand(fg)) this.#scheduleSignalCandidate(idleCandidate)
  }

  #armOscProgress(): void {
    this.#clearOscProgress(); this.#oscProgressActive = true
    if (this.#oscProgressTtlMs <= 0) return
    this.#timers.schedule('oscProgress', this.#oscProgressTtlMs, () => {
      this.#oscProgressActive = false
      if (!this.#disposed && !this.#hasHookState && !this.#backgroundWorkActive && this.signalKind === 'working' && this.#state.agentSignal.source === 'osc_bell') {
        const now = this.#now()
        this.#handoffToIdle({ kind: 'idle_hint', source: 'osc_bell', confidence: 'low', updatedAt: now }, now)
      }
    })
  }
  #clearOscProgress(): void { this.#oscProgressActive = false; this.#timers.cancel('oscProgress') }

  #armSendGrace(now: number): void {
    this.#clearSendGrace()
    if (this.#sendGraceMs <= 0) return
    this.#sendGraceUntil = now + this.#sendGraceMs
    this.#timers.schedule('sendGrace', this.#sendGraceMs, () => { this.#sendGraceUntil = 0; if (!this.#disposed) this.#emit(false) })
  }
  #clearSendGrace(): void { this.#sendGraceUntil = 0; this.#timers.cancel('sendGrace') }

  #confirmPendingIdleCapture(candidate: TerminalAgentSignal, now: number, options?: { requireMinDuration?: boolean }): void {
    if (this.#backgroundWorkActive) { this.#clearPendingIdle(); return }
    const immediate = this.#pendingIdleMs <= 0 || this.#pendingIdleConfirmationsRequired <= 1
    if (!immediate) {
      const pending = this.#pendingIdle
      if (!pending) {
        this.#pendingIdle = { startedAt: now, confirmations: 1, requireMinDuration: options?.requireMinDuration === true }
        this.#onPendingIdleChange?.(true)
        return
      }
      pending.confirmations += 1
      const elapsed = now - pending.startedAt
      const confirmed = pending.confirmations >= this.#pendingIdleConfirmationsRequired && (!pending.requireMinDuration || elapsed >= this.#pendingIdleMs)
      const expired = elapsed >= this.#pendingIdleCapMs
      if (!confirmed && !expired) return
    }
    this.#clearPendingIdle()
    if (this.#idleVerifyPending) this.#deferredIdleCandidate = candidate
    else this.#applySignal(candidate)
  }

  #clearPendingIdle(): void {
    if (!this.#pendingIdle) return
    this.#pendingIdle = undefined
    this.#onPendingIdleChange?.(false)
  }

  #scheduleSignalCandidate(candidate: TerminalAgentSignal): void {
    if (this.#disposed) return
    if (this.#pendingSignal && SIGNAL_SOURCE_PRIORITY[candidate.source] < SIGNAL_SOURCE_PRIORITY[this.#pendingSignal.source]) return
    if (!this.#pendingSignal && this.signalKind === candidate.kind && this.#state.agentSignal.source === candidate.source && this.#state.agentSignal.confidence === candidate.confidence && this.#state.agentSignal.summary === candidate.summary) return
    if (candidate.kind === 'working' || this.#debounceMs <= 0) { this.#clearDebounce(); this.#applySignal(candidate); return }
    this.#pendingSignal = candidate
    this.#timers.schedule('debounce', this.#debounceMs, () => {
      const next = this.#pendingSignal; this.#pendingSignal = undefined
      if (next) this.#applySignal(next)
    })
  }

  #applySignal(next: TerminalAgentSignal): void {
    if (this.#disposed) return
    const prevKind = this.signalKind, prevUnread = this.#state.unreadAttention
    this.#state.agentSignal = next
    if (next.kind === 'working') { this.#hadActiveWork = true; this.#clearSendGrace(); this.#state.unreadAttention = false }
    const enteredWorking = next.kind === 'working' && prevKind !== 'working'
    const enteredAttention = next.kind === 'needs_attention' && prevKind !== 'needs_attention'
    const completedWork = next.kind === 'idle_hint' && (prevKind === 'working' || (prevKind === 'unknown' && this.#hadActiveWork))
    if (enteredWorking || enteredAttention || completedWork) this.#state.lastActivityAt = next.updatedAt
    if (this.#focusedClients === 0 && (enteredAttention || completedWork)) this.#state.unreadAttention = true
    if (next.kind === 'idle_hint') this.#hadActiveWork = false
    this.#emit(prevKind !== this.signalKind || prevUnread !== this.#state.unreadAttention)
  }

  #clearDebounce(): void { this.#pendingSignal = undefined; this.#timers.cancel('debounce') }
  #emit(discreteChanged: boolean): void { this.#onChange?.(this.snapshot, discreteChanged) }
}

// Low-frequency global `summary` doc projector
export type TerminalSummarySourceItem = Pick<TerminalSummaryEntry, 'id' | 'title' | 'subtitle' | 'processState' | 'signalKind' | 'unreadAttention' | 'attachedClients'> & Pick<TerminalDetailedRuntime, 'exitCode'>

export function projectTerminalSummary(items: ReadonlyArray<TerminalSummarySourceItem>): TerminalSummaryDoc {
  let attentionCount = 0, hasError = false, hasNeedsAttention = false, hasWorking = false
  const terminals: TerminalSummaryEntry[] = items.map((item) => {
    const status = resolveTerminalStatus(item)
    const { tone: statusTone, label } = TERMINAL_STATUS[status]
    const statusLabel = status === 'offline' ? TERMINAL_OFFLINE_DETAIL : label
    if (statusTone === 'failed') { hasError = true; attentionCount += 1 }
    else if (statusTone === 'blocked') { hasNeedsAttention = true; attentionCount += 1 }
    else if (statusTone === 'done') attentionCount += 1
    else if (statusTone === 'working') hasWorking = true
    const title = item.title?.trim()
    const subtitle = item.subtitle?.trim()
    return {
      id: item.id, ...(title ? { title } : {}), ...(subtitle ? { subtitle } : {}),
      processState: item.processState, signalKind: item.signalKind,
      unreadAttention: item.unreadAttention, attachedClients: item.attachedClients,
      statusTone, ...(statusTone !== null ? { statusLabel } : {}),
    }
  })
  const attentionTone: TerminalAttentionTone = hasError ? 'error' : hasNeedsAttention ? 'warn' : attentionCount > 0 ? 'ok' : hasWorking ? 'accent' : 'neutral'
  return { attentionCount, attentionTone, hasWorking, terminals }
}

export function areTerminalSummariesEqual(a: TerminalSummaryDoc, b: TerminalSummaryDoc): boolean {
  if (a.attentionCount !== b.attentionCount || a.attentionTone !== b.attentionTone || a.hasWorking !== b.hasWorking || a.terminals.length !== b.terminals.length) return false
  return a.terminals.every((x, i) => {
    const y = b.terminals[i]!
    return x.id === y.id && x.title === y.title && x.subtitle === y.subtitle && x.processState === y.processState &&
      x.signalKind === y.signalKind && x.unreadAttention === y.unreadAttention && x.attachedClients === y.attachedClients && x.statusTone === y.statusTone
  })
}
