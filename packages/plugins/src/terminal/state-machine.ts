/**
 * Evidence-based three-axis orthogonal terminal state machine, agent-specific
 * rendered-screen & OSC title classifiers (`agy`, `claude`, `codex`, generic),
 * OSC/BEL & Hook signal parsers, `PendingIdle` confirmation, `send` startup
 * grace, and low-frequency `TerminalSummaryDoc` projector.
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

const HOOK_ALLOWED_KINDS: ReadonlySet<string> = new Set(['working', 'needs_attention', 'idle_hint'])
export const INTERACTIVE_SHELL_COMMANDS: ReadonlySet<string> = new Set([
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'tcsh', 'csh', 'nu', 'nushell', 'elvish', 'pwsh', 'powershell', 'cmd',
])
const WINDOWS_EXECUTABLE_SUFFIX_RE = /\.(?:exe|cmd|bat)$/i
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
  const queue: number[] = [rootPid]
  const visited = new Set<number>([rootPid])
  while (queue.length > 0) {
    for (const child of childrenByParent.get(queue.shift()!) ?? []) {
      if (!visited.has(child)) { visited.add(child); result.add(child); queue.push(child) }
    }
  }
  return result
}

export function findEphemeralDescendantPids(current: ReadonlySet<number>, baseline: ReadonlySet<number>): number[] {
  const out: number[] = []
  for (const pid of current) if (!baseline.has(pid)) out.push(pid)
  return out.sort((a, b) => a - b)
}

export function normalizeCommandName(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return ''
  const withoutDash = trimmed.startsWith('-') ? trimmed.slice(1) : trimmed
  const slashIdx = Math.max(withoutDash.lastIndexOf('/'), withoutDash.lastIndexOf('\\'))
  const base = slashIdx >= 0 ? withoutDash.slice(slashIdx + 1) : withoutDash
  return base.replace(WINDOWS_EXECUTABLE_SUFFIX_RE, '').toLowerCase()
}

export const isInteractiveShellCommand = (raw: string | undefined): boolean => INTERACTIVE_SHELL_COMMANDS.has(normalizeCommandName(raw))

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

type OscBellParserMode = 'ground' | 'esc' | 'osc' | 'osc_esc' | 'dcs_str' | 'dcs_esc'
const isCtrlStrIntro = (ch: string) => ch === 'P' || ch === '_' || ch === '^' || ch === 'X'
const isOscNotifPrefix = (buf: string) => buf === '9;' || buf === '99;' || buf === '777;'

export class OscBellParser {
  #decoder = new TextDecoder('utf-8', { fatal: false })
  #mode: OscBellParserMode = 'ground'
  #oscBuffer = ''
  #oscDiscarding = false
  #scanChars = 0

  feed(chunk: Uint8Array | string): OscBellNotification[] {
    const text = typeof chunk === 'string' ? chunk : this.#decoder.decode(chunk, { stream: true })
    if (!text) return []
    const events: OscBellNotification[] = []
    const enter = (mode: OscBellParserMode) => { this.#mode = mode; this.#oscBuffer = ''; this.#oscDiscarding = false; this.#scanChars = 0 }

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!
      switch (this.#mode) {
        case 'ground':
          if (ch === '\x1b') this.#mode = 'esc'
          else if (ch === '\x07') events.push({ protocol: 'bel' })
          else if (ch === '\x9d') enter('osc')
          else if (ch === '\x90' || ch === '\x98' || ch === '\x9e' || ch === '\x9f') enter('dcs_str')
          break
        case 'esc':
          if (ch === ']') enter('osc')
          else if (isCtrlStrIntro(ch)) enter('dcs_str')
          else if (ch !== '\x1b') enter('ground')
          break
        case 'osc':
          if (ch === '\x07' || ch === '\x9c') { if (!this.#oscDiscarding) this.#emitOsc(this.#oscBuffer, events); enter('ground') }
          else if (ch === '\x1b') this.#mode = 'osc_esc'
          else if (ch === '\x18' || ch === '\x1a') enter('ground')
          else if (++this.#scanChars > MAX_CONTROL_STRING_SCAN_CHARS) enter('ground')
          else if (!this.#oscDiscarding) {
            if (this.#oscBuffer.length < MAX_OSC_BUFFER_CHARS) {
              this.#oscBuffer += ch
              const sep = this.#oscBuffer.indexOf(';')
              if ((sep === this.#oscBuffer.length - 1 && !isOscNotifPrefix(this.#oscBuffer)) || (sep === -1 && this.#oscBuffer.length >= 4)) {
                this.#oscDiscarding = true; this.#oscBuffer = ''
              }
            } else { this.#oscDiscarding = true; this.#oscBuffer = '' }
          }
          break
        case 'osc_esc':
          if (ch === '\\') { if (!this.#oscDiscarding) this.#emitOsc(this.#oscBuffer, events); enter('ground') }
          else if (ch === '\x1b') { /* tmux Ptmux doubled ESC */ }
          else if (ch === ']') enter('osc')
          else if (isCtrlStrIntro(ch)) enter('dcs_str')
          else enter('ground')
          break
        case 'dcs_str':
          if (ch === '\x1b') this.#mode = 'dcs_esc'
          else if (ch === '\x9c' || ch === '\x18' || ch === '\x1a' || ++this.#scanChars > MAX_CONTROL_STRING_SCAN_CHARS) enter('ground')
          break
        case 'dcs_esc':
          if (ch === '\\') enter('ground')
          else if (ch === '\x1b') { /* tmux Ptmux doubled ESC */ }
          else if (ch === ']') enter('osc')
          else if (isCtrlStrIntro(ch)) enter('dcs_str')
          else enter('ground')
          break
      }
    }
    return events
  }

  reset(): void {
    this.#decoder = new TextDecoder('utf-8', { fatal: false })
    this.#mode = 'ground'; this.#oscBuffer = ''; this.#oscDiscarding = false; this.#scanChars = 0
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

function findLine(lines: readonly string[], needle: string): string | undefined {
  const l = needle.toLowerCase()
  for (let i = lines.length - 1; i >= 0; i -= 1) if (lines[i]!.toLowerCase().includes(l)) return sanitizeSignalSummary(lines[i])
  return undefined
}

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

interface ScreenEvalContext {
  readonly recent: readonly string[]
  readonly lower: string
  readonly bottom15: readonly string[]
  readonly bottom12: readonly string[]
  readonly bottom8: readonly string[]
  readonly bottom6: readonly string[]
  readonly bottom3: readonly string[]
  readonly paneTitle: string
  readonly extraBlocked?: readonly string[]
  readonly extraWorking?: readonly string[]
}
type ScreenClassifierRule = (ctx: ScreenEvalContext) => AgentScreenClassification | undefined

const SKIP_OVERLAY: AgentScreenClassification = { kind: 'idle_hint', source: 'output_heuristic', confidence: 'low', skipUpdate: true }
const makeHit = (kind: AgentScreenClassification['kind'], summary: string | undefined, source: AgentScreenClassification['source'] = 'output_heuristic'): AgentScreenClassification =>
  ({ kind, source, confidence: 'medium', ...(summary ? { summary } : {}) })
const hasAny = (haystack: string, needles: readonly string[]) => needles.some((n) => haystack.includes(n))

function buildScreenContext(input: { screenLines: readonly string[]; paneTitle?: string; extraBlockedPatterns?: readonly string[]; extraWorkingPatterns?: readonly string[] }): ScreenEvalContext {
  const nonEmpty = input.screenLines.map((l) => stripAnsiAndControl(l, false)).filter((l) => l.trim().length > 0)
  const recent = nonEmpty.slice(-60)
  return {
    recent, lower: recent.join('\n').toLowerCase(),
    bottom15: nonEmpty.slice(-15), bottom12: nonEmpty.slice(-12), bottom8: nonEmpty.slice(-8), bottom6: nonEmpty.slice(-6), bottom3: nonEmpty.slice(-3),
    paneTitle: input.paneTitle ?? '', extraBlocked: input.extraBlockedPatterns, extraWorking: input.extraWorkingPatterns,
  }
}

const blockedTailRule: ScreenClassifierRule = (c) => { const h = matchBlockedTailHeuristic(c.bottom8, c.extraBlocked); return h !== undefined ? makeHit('needs_attention', h) : undefined }
const genericSpinnerRule: ScreenClassifierRule = (c) => { const l = c.recent.find((x) => GENERIC_SPINNER_WORKING_RE.test(x)); return l !== undefined ? makeHit('working', sanitizeSignalSummary(l)) : undefined }
const bgTasksRule: ScreenClassifierRule = (c) => { const s = findBackgroundTasksWorkingSummary(c.bottom15); return s !== undefined ? makeHit('working', s) : undefined }
const presetWorkingRule: ScreenClassifierRule = (c) => { const h = matchWorkingTailHeuristic(c.bottom6, c.extraWorking); return h !== undefined ? makeHit('working', h) : undefined }
const titleWorkingRule = (re: RegExp): ScreenClassifierRule => (c) => (re.test(c.paneTitle) ? makeHit('working', sanitizeSignalSummary(c.paneTitle), 'tmux_meta') : undefined)
const escInterruptRule = (slice: 'bottom6' | 'bottom8'): ScreenClassifierRule => (c) => {
  const h = findLine(c[slice], 'esc to interrupt')
  return h !== undefined ? makeHit('working', h) : undefined
}

const SCREEN_CLASSIFIER_RULES: Record<'generic' | DetectedAgentKind, readonly ScreenClassifierRule[]> = {
  generic: [blockedTailRule, titleWorkingRule(GENERIC_TITLE_WORKING_RE), genericSpinnerRule, bgTasksRule, presetWorkingRule, escInterruptRule('bottom6')],
  agy: [
    (c) => {
      if (c.lower.includes('requesting permission for:') && hasAny(c.lower, ['do you want to proceed?', 'tab amend', 'edit command'])) {
        return makeHit('needs_attention', findLine(c.recent, 'requesting permission for:') ?? findLine(c.recent, 'do you want to proceed?'))
      }
      if (c.lower.includes('do you trust the contents of this project?') && hasAny(c.lower, ['yes, i trust this folder', 'enter confirm'])) {
        return makeHit('needs_attention', 'Do you trust the contents of this project?')
      }
      return undefined
    },
    blockedTailRule, genericSpinnerRule, bgTasksRule, presetWorkingRule, escInterruptRule('bottom8'),
  ],
  claude: [
    (c) => {
      const b3 = c.bottom3.join('\n').toLowerCase()
      if (b3.includes('showing detailed transcript') && hasAny(b3, ['ctrl+o', 'ctrl+e', '↑↓ scroll', '? for shortcuts'])) return SKIP_OVERLAY
      if (c.lower.includes('select model') && c.lower.includes('enter to set as default') && c.lower.includes('esc to cancel') && !c.lower.includes('do you want to proceed?') && !c.lower.includes('enter to select')) return SKIP_OVERLAY
      return undefined
    },
    (c) => {
      const blockedForm = c.lower.includes('esc to cancel') && (hasAny(c.lower, ['enter to confirm', 'enter to select', 'run a dynamic workflow?']) || c.recent.some((l) => CLAUDE_MCP_ELICITATION_HEADER_RE.test(l)))
      const permWait = hasAny(c.lower, ['waiting for permission', 'do you want to allow this connection?']) ||
        (c.lower.includes('do you want to proceed?') && (hasAny(c.lower, ['esc to cancel', 'bash command', 'tab to amend', 'ctrl+e to explain']) || c.recent.some((l) => CLAUDE_YES_OPTION_RE.test(l))))
      if (!blockedForm && !permWait) return undefined
      return makeHit('needs_attention', findLine(c.recent, 'do you want to proceed?') ?? findLine(c.recent, 'waiting for permission') ?? findLine(c.recent, 'esc to cancel'))
    },
    blockedTailRule,
    titleWorkingRule(GENERIC_TITLE_WORKING_RE),
    (c) => {
      const line = c.bottom12.find((l) => /esc to interrupt/i.test(l)) ?? c.bottom12.find((l) => CLAUDE_BG_AGENTS_RE.test(l)) ?? c.bottom12.find((l) => CLAUDE_LIVE_TURN_SPINNER_RE.test(l))
      return (line !== undefined || CLAUDE_BG_MCP_RE.test(c.bottom12.join('\n'))) ? makeHit('working', sanitizeSignalSummary(line ?? c.bottom12[c.bottom12.length - 1])) : undefined
    },
    presetWorkingRule,
  ],
  codex: [
    (c) => (c.lower.includes('↑/↓ to scroll') && c.lower.includes('pgup/pgdn to') && c.lower.includes('q to quit') ? SKIP_OVERLAY : undefined),
    (c) => (c.paneTitle.includes('Action Required') ? makeHit('needs_attention', sanitizeSignalSummary(c.paneTitle), 'tmux_meta') : undefined),
    (c) => {
      if (!hasAny(c.lower, ['press enter to confirm or esc to cancel', 'allow command?', 'enter to submit answer', 'enter to submit all', 'do you trust the contents of this directory?'])) return undefined
      return makeHit('needs_attention', findLine(c.recent, 'allow command?') ?? findLine(c.recent, 'press enter to confirm or esc to cancel') ?? findLine(c.recent, 'do you trust the contents of this directory?') ?? findLine(c.recent, 'enter to submit'))
    },
    blockedTailRule,
    titleWorkingRule(CODEX_TITLE_SPINNER_RE),
    (c) => {
      if (c.lower.includes('■ conversation interrupted')) return undefined
      const line = c.bottom3.find((l) => CODEX_SCREEN_WORKING_RE.test(l.trim()))
      return line !== undefined ? makeHit('working', sanitizeSignalSummary(line)) : presetWorkingRule(c)
    },
  ],
}

function evaluateRules(rules: readonly ScreenClassifierRule[], ctx: ScreenEvalContext, idleSource: AgentScreenClassification['source'] = 'output_heuristic'): AgentScreenClassification {
  for (const rule of rules) { const hit = rule(ctx); if (hit !== undefined) return hit }
  return { kind: 'idle_hint', source: idleSource, confidence: 'medium' }
}

export function classifyGenericAgentScreen(input: { screenLines: readonly string[]; paneTitle?: string; extraBlockedPatterns?: readonly string[]; extraWorkingPatterns?: readonly string[] }): AgentScreenClassification {
  return evaluateRules(SCREEN_CLASSIFIER_RULES.generic, buildScreenContext(input))
}

export function classifyAgentScreen(agentKind: DetectedAgentKind, input: { screenLines: readonly string[]; paneTitle?: string; extraBlockedPatterns?: readonly string[]; extraWorkingPatterns?: readonly string[] }): AgentScreenClassification {
  const ctx = buildScreenContext(input)
  const idleSource: AgentScreenClassification['source'] =
    agentKind === 'claude' ? (CLAUDE_TITLE_IDLE_RE.test(ctx.paneTitle) ? 'tmux_meta' : 'output_heuristic')
      : agentKind === 'codex' ? (ctx.paneTitle.trim().length > 0 ? 'tmux_meta' : 'output_heuristic')
        : 'output_heuristic'
  return evaluateRules(SCREEN_CLASSIFIER_RULES[agentKind], ctx, idleSource)
}

export interface StateMachineTimers { now: () => number; setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (handle: unknown) => void }
const DEFAULT_TIMERS: StateMachineTimers = {
  now: () => Date.now(),
  setTimer: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t },
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

export interface TerminalStateSnapshot {
  processState: TerminalProcessState; agentSignal: TerminalAgentSignal; unreadAttention: boolean
  foregroundCommand?: string; activeProcess?: string; paneTitle?: string; exitCode?: number | null
  errorMessage?: string; lastActivityAt?: number
}
export interface TerminalPresetPolicy {
  statusStrategy?: TerminalStatusStrategy; blockedPatterns?: readonly string[]; workingPatterns?: readonly string[]
}
export interface TerminalStateMachineOptions {
  presetId?: string; presetCommand?: string; statusStrategy?: TerminalStatusStrategy
  blockedPatterns?: readonly string[]; workingPatterns?: readonly string[]
  debounceMs?: number; pendingIdleMs?: number; pendingIdleConfirmations?: number; pendingIdleCapMs?: number
  sendGraceMs?: number; oscProgressTtlMs?: number; belEchoSuppressMs?: number; silenceMs?: number
  timers?: Partial<StateMachineTimers>; getTailLines: (count: number) => string[]
  onChange?: (snapshot: TerminalStateSnapshot, discreteChanged: boolean) => void
  onPendingIdleChange?: (active: boolean) => void
}

const RESUMABLE_PROCESS_STATES: ReadonlySet<TerminalProcessState> = new Set(['starting', 'offline', 'error'])
type SmTimerSlot = 'debounce' | 'sendGrace' | 'oscProgress'

export class TerminalStateMachine {
  readonly #presetAgentKind: DetectedAgentKind | null
  readonly #lockedPresetProcess: string | null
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
  readonly #belEchoSuppressMs: number
  readonly #timers: StateMachineTimers
  readonly #timerHandles = new Map<SmTimerSlot, unknown>()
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
  #detectedRuntimeProcess: string | null = null
  #hasHookState = false
  #hasOscAttention = false
  #oscProgressActive = false
  #hadActiveWork = false
  #backgroundWorkActive = false
  #idleVerifyPending = false
  #deferredIdleCandidate: TerminalAgentSignal | undefined
  #pendingSignal: TerminalAgentSignal | undefined
  #pendingIdleCandidate: TerminalAgentSignal | undefined
  #pendingIdleStartedAt = 0
  #pendingIdleConfirmations = 0
  #pendingIdleRequireMinDuration = false
  #sendGraceUntil = 0
  #lastNonSubmitInputAt = -Infinity
  #disposed = false

  constructor(options: TerminalStateMachineOptions) {
    this.#presetAgentKind = detectAgentKindFromPreset(options.presetId, options.presetCommand)
    const rawId = normalizeCommandName(options.presetId)
    const rawCmd = normalizeCommandName(options.presetCommand)
    this.#lockedPresetProcess = rawId && rawId !== 'shell' && !isInteractiveShellCommand(rawId)
      ? (this.#presetAgentKind ?? (rawCmd && !isInteractiveShellCommand(rawCmd) ? rawCmd : rawId)) : null
    this.#statusStrategy = options.statusStrategy ?? 'shell'
    this.#blockedPatterns = options.blockedPatterns ? [...options.blockedPatterns] : []
    this.#workingPatterns = options.workingPatterns ? [...options.workingPatterns] : []
    this.#debounceMs = options.debounceMs ?? STATE_DEBOUNCE_MS
    this.#pendingIdleMs = options.pendingIdleMs ?? PENDING_IDLE_CONFIRM_MS
    this.#pendingIdleConfirmationsRequired = options.pendingIdleConfirmations ?? PENDING_IDLE_CONFIRMATIONS
    this.#pendingIdleCapMs = options.pendingIdleCapMs ?? Math.max(PENDING_IDLE_CAP_MS, this.#pendingIdleMs)
    this.#sendGraceMs = options.sendGraceMs ?? SEND_STARTUP_GRACE_MS
    this.#oscProgressTtlMs = options.oscProgressTtlMs ?? DEFAULT_OSC_PROGRESS_TTL_MS
    this.#belEchoSuppressMs = options.belEchoSuppressMs ?? DEFAULT_BEL_ECHO_SUPPRESS_MS
    this.#timers = {
      now: options.timers?.now ?? DEFAULT_TIMERS.now,
      setTimer: options.timers?.setTimer ?? DEFAULT_TIMERS.setTimer,
      clearTimer: options.timers?.clearTimer ?? DEFAULT_TIMERS.clearTimer,
    }
    this.#onChange = options.onChange
    this.#onPendingIdleChange = options.onPendingIdleChange
    this.#agentSignal = { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: this.#timers.now() }
  }

  get activeAgentKind(): DetectedAgentKind | null {
    return this.#presetAgentKind ?? detectAgentKindFromCommand(this.#foregroundCommand) ?? this.#detectedRuntimeAgent
  }

  get activeProcess(): string | undefined {
    if (this.#lockedPresetProcess !== null) return this.#lockedPresetProcess
    const fg = this.#foregroundCommand?.trim() ?? ''
    if (!fg || isInteractiveShellCommand(fg)) return 'shell'
    if (this.#detectedRuntimeProcess !== null) return this.#detectedRuntimeProcess
    return detectAgentKindFromCommand(fg) ?? (normalizeCommandName(fg) || undefined)
  }

  get effectiveStatusStrategy(): TerminalStatusStrategy { return this.#runtimePresetPolicy?.statusStrategy ?? this.#statusStrategy }
  isHeuristicAgentActive(): boolean {
    return this.activeAgentKind !== null || (this.effectiveStatusStrategy === 'agent-heuristic' && !isInteractiveShellCommand(this.#foregroundCommand))
  }

  updatePresetPolicy(policy: TerminalPresetPolicy): boolean {
    const nextStrategy = policy.statusStrategy ?? 'shell'
    const nextBlocked = policy.blockedPatterns ? [...policy.blockedPatterns] : []
    const nextWorking = policy.workingPatterns ? [...policy.workingPatterns] : []
    const changed = this.#statusStrategy !== nextStrategy || !arraysEqual(this.#blockedPatterns, nextBlocked) || !arraysEqual(this.#workingPatterns, nextWorking)
    this.#statusStrategy = nextStrategy; this.#blockedPatterns = nextBlocked; this.#workingPatterns = nextWorking
    return changed
  }

  setRuntimePresetPolicy(policy: TerminalPresetPolicy | null): boolean {
    const prev = this.#runtimePresetPolicy
    const next = policy === null ? null : {
      ...(policy.statusStrategy !== undefined ? { statusStrategy: policy.statusStrategy } : {}),
      ...(policy.blockedPatterns !== undefined ? { blockedPatterns: [...policy.blockedPatterns] } : {}),
      ...(policy.workingPatterns !== undefined ? { workingPatterns: [...policy.workingPatterns] } : {}),
    }
    const changed = (prev === null) !== (next === null) ||
      (prev !== null && next !== null && (prev.statusStrategy !== next.statusStrategy || !arraysEqual(prev.blockedPatterns ?? [], next.blockedPatterns ?? []) || !arraysEqual(prev.workingPatterns ?? [], next.workingPatterns ?? [])))
    this.#runtimePresetPolicy = next
    return changed
  }

  isOscProgressActive(): boolean { return this.#oscProgressActive }
  isPendingIdleActive(): boolean { return this.#pendingIdleCandidate !== undefined }
  isBackgroundWorkActive(): boolean { return this.#backgroundWorkActive }
  isInSendGrace(): boolean { return this.#sendGraceUntil > 0 && this.#timers.now() < this.#sendGraceUntil }

  get snapshot(): TerminalStateSnapshot {
    const activeProcess = this.activeProcess
    return {
      processState: this.#processState, agentSignal: { ...this.#agentSignal }, unreadAttention: this.#unreadAttention,
      ...(this.#foregroundCommand !== undefined ? { foregroundCommand: this.#foregroundCommand } : {}),
      ...(activeProcess !== undefined ? { activeProcess } : {}),
      ...(this.#paneTitle !== undefined ? { paneTitle: this.#paneTitle } : {}),
      ...(this.#exitCode !== undefined ? { exitCode: this.#exitCode } : {}),
      ...(this.#errorMessage !== undefined ? { errorMessage: this.#errorMessage } : {}),
      ...(this.#lastActivityAt !== undefined ? { lastActivityAt: this.#lastActivityAt } : {}),
    }
  }

  setFocusedClients(count: number): void {
    this.#focusedClients = Math.max(0, Math.floor(count))
    if (this.#focusedClients > 0 && this.#unreadAttention) { this.#unreadAttention = false; this.#emit(true) }
  }

  clearUnreadAttention(): boolean {
    if (this.#disposed || !this.#unreadAttention) return false
    this.#unreadAttention = false; this.#emit(true); return true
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
    if (deferred && !this.#backgroundWorkActive && !this.#hasHookState && this.#processState === 'running' && this.#agentSignal.kind === 'working') {
      this.#applySignal(deferred)
    }
  }

  setBackgroundWorkActive(active: boolean): void {
    if (this.#disposed || this.#processState !== 'running') { this.#backgroundWorkActive = false; this.#deferredIdleCandidate = undefined; return }
    if (this.#backgroundWorkActive === active) return
    this.#backgroundWorkActive = active
    const now = this.#timers.now()
    if (active) {
      this.#clearPendingIdle(); this.#deferredIdleCandidate = undefined
      if (this.#pendingSignal?.kind === 'idle_hint') this.#clearDebounce()
      if (!this.#hasHookState && this.#agentSignal.kind !== 'working' && this.#agentSignal.kind !== 'needs_attention') {
        this.#applySignal({ kind: 'working', source: 'tmux_meta', confidence: 'medium', updatedAt: now })
      } else if (this.#agentSignal.kind === 'working') this.#hadActiveWork = true
      return
    }
    if (!this.#hasHookState && this.#agentSignal.kind === 'working') {
      this.#handoffToIdle({ kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: now }, now, { requireMinDuration: true })
    }
  }

  setProcessState(nextState: TerminalProcessState, meta?: { exitCode?: number | null; errorMessage?: string }): void {
    const prevProcess = this.#processState, prevUnread = this.#unreadAttention, prevKind = this.#agentSignal.kind
    this.#processState = nextState
    if (meta?.exitCode !== undefined) this.#exitCode = meta.exitCode
    if (meta?.errorMessage !== undefined) this.#errorMessage = meta.errorMessage
    else if (nextState === 'running' || nextState === 'starting') this.#errorMessage = undefined
    if (nextState === 'exited' || nextState === 'offline' || nextState === 'error') {
      this.#clearDebounce(); this.#clearPendingIdle(); this.#clearSendGrace(); this.#clearOscProgress()
      this.#backgroundWorkActive = false; this.#idleVerifyPending = false; this.#deferredIdleCandidate = undefined
      if (nextState === 'exited' && prevProcess !== 'exited' && this.#focusedClients === 0) this.#unreadAttention = true
      if (prevProcess === 'running' && (nextState === 'exited' || nextState === 'error')) this.#lastActivityAt = this.#timers.now()
      if (nextState === 'exited' && this.#agentSignal.kind === 'working') {
        this.#agentSignal = { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: this.#timers.now() }
      }
    }
    this.#emit(prevProcess !== this.#processState || prevUnread !== this.#unreadAttention || prevKind !== this.#agentSignal.kind)
  }

  onOutputBytes(rawBytes: Uint8Array): void {
    if (this.#disposed || rawBytes.length === 0) return
    const now = this.#timers.now()
    if (this.#processState === 'starting') this.#processState = 'running'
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
          if (wasActive && !this.#backgroundWorkActive && this.#agentSignal.kind === 'working' && this.#agentSignal.source === 'osc_bell') {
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
    const now = this.#timers.now()
    this.#lastActivityAt = now
    this.#lastNonSubmitInputAt = options?.submitted === true ? -Infinity : now
    this.#hasOscAttention = false
    this.#clearOscProgress()
    let discreteChanged = false
    if (this.#unreadAttention) { this.#unreadAttention = false; discreteChanged = true }
    if (options?.submitted === true && this.#processState === 'running') this.#armSendGrace(now)
    if (this.#processState === 'running' && this.#agentSignal.kind === 'needs_attention' && !this.#hasHookState) {
      this.#clearDebounce(); this.#clearPendingIdle()
      this.#agentSignal = { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: now }
      discreteChanged = true
    }
    if (discreteChanged || options?.submitted === true) this.#emit(discreteChanged)
  }

  onTmuxMetadata(meta: { foregroundCommand?: string; paneTitle?: string; paneDead?: boolean; exitCode?: number | null; hookStateRaw?: string }): void {
    if (this.#disposed) return
    const now = this.#timers.now()
    let metaChanged = false
    if (meta.foregroundCommand !== undefined && meta.foregroundCommand !== this.#foregroundCommand) {
      if (this.#foregroundCommand !== undefined) this.#lastActivityAt = now
      this.#foregroundCommand = meta.foregroundCommand
      metaChanged = true
      this.#detectedRuntimeProcess = null
      if (isInteractiveShellCommand(meta.foregroundCommand)) {
        this.#detectedRuntimeAgent = null; this.#runtimePresetPolicy = null; this.#clearOscProgress()
      }
    }
    if (meta.paneTitle !== undefined && meta.paneTitle !== this.#paneTitle) { this.#paneTitle = meta.paneTitle; metaChanged = true }
    if (meta.paneDead === true) { this.setProcessState('exited', { exitCode: meta.exitCode ?? null }); return }
    if (meta.paneDead === false && RESUMABLE_PROCESS_STATES.has(this.#processState)) this.setProcessState('running', { exitCode: null })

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
    if (this.#hasHookState || this.#processState !== 'running') { if (metaChanged) this.#emit(false); return }

    const agent = this.activeAgentKind
    if (agent === null && !this.isHeuristicAgentActive()) {
      if (this.#hasOscAttention) { if (metaChanged) this.#emit(false); return }
      const fg = this.#foregroundCommand?.trim() ?? ''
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

    const title = this.#paneTitle ?? ''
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
    if (this.#disposed || this.#processState !== 'running' || this.#hasHookState) return
    const now = this.#timers.now()
    let agent = this.activeAgentKind
    if (agent === null && !isInteractiveShellCommand(this.#foregroundCommand)) {
      const detected = detectAgentKindFromScreen(screenLines, this.#paneTitle)
      if (detected) { this.#detectedRuntimeAgent = detected; agent = detected }
    }
    if (agent === null && !this.isHeuristicAgentActive()) return
    const input = {
      screenLines, paneTitle: this.#paneTitle,
      extraBlockedPatterns: this.#runtimePresetPolicy?.blockedPatterns ?? this.#blockedPatterns,
      extraWorkingPatterns: this.#runtimePresetPolicy?.workingPatterns ?? this.#workingPatterns,
    }
    const cls = agent !== null ? classifyAgentScreen(agent, input) : classifyGenericAgentScreen(input)
    if (cls.skipUpdate) return
    if (this.#hasOscAttention) {
      if (cls.kind === 'working') this.#hasOscAttention = false
      else if (cls.kind === 'idle_hint') return
    }
    const candidate: TerminalAgentSignal = { kind: cls.kind, source: cls.source, confidence: cls.confidence, ...(cls.summary !== undefined ? { summary: cls.summary } : {}), updatedAt: now }
    if (candidate.kind === 'working') {
      this.#hadActiveWork = true; this.#clearSendGrace(); this.#clearPendingIdle(); this.#deferredIdleCandidate = undefined
      this.#scheduleSignalCandidate(candidate)
      return
    }
    if (candidate.kind === 'needs_attention') {
      this.#clearOscProgress(); this.#clearPendingIdle(); this.#deferredIdleCandidate = undefined
      this.#scheduleSignalCandidate(candidate)
      return
    }
    if (this.#backgroundWorkActive || this.#oscProgressActive) return
    if (this.#agentSignal.kind === 'working') { this.#clearDebounce(); this.#confirmPendingIdleCapture(candidate, now); return }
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
    if (this.#belEchoSuppressMs <= 0 || this.#agentSignal.kind === 'working') return false
    const elapsed = now - this.#lastNonSubmitInputAt
    return elapsed >= 0 && elapsed <= this.#belEchoSuppressMs
  }

  #scheduleTimer(slot: SmTimerSlot, ms: number, fn: () => void): void {
    this.#clearTimer(slot)
    this.#timerHandles.set(slot, this.#timers.setTimer(() => { this.#timerHandles.delete(slot); fn() }, ms))
  }
  #clearTimer(slot: SmTimerSlot): void {
    const h = this.#timerHandles.get(slot)
    if (h !== undefined) { this.#timers.clearTimer(h); this.#timerHandles.delete(slot) }
  }

  #raiseOscAttention(summary: string | undefined, now: number): void {
    this.#clearOscProgress(); this.#hasOscAttention = true; this.#clearPendingIdle(); this.#deferredIdleCandidate = undefined
    this.#scheduleSignalCandidate({ kind: 'needs_attention', source: 'osc_bell', confidence: 'medium', ...(summary !== undefined ? { summary } : {}), updatedAt: now })
  }

  #handoffToIdle(idleCandidate: TerminalAgentSignal, now: number, options?: { requireMinDuration?: boolean }): void {
    if (this.isHeuristicAgentActive()) { this.#clearDebounce(); this.#confirmPendingIdleCapture(idleCandidate, now, options); return }
    const fg = this.#foregroundCommand?.trim() ?? ''
    if (!fg || isInteractiveShellCommand(fg)) this.#scheduleSignalCandidate(idleCandidate)
  }

  #armOscProgress(): void {
    this.#clearOscProgress(); this.#oscProgressActive = true
    if (this.#oscProgressTtlMs <= 0) return
    this.#scheduleTimer('oscProgress', this.#oscProgressTtlMs, () => {
      this.#oscProgressActive = false
      if (!this.#disposed && !this.#hasHookState && !this.#backgroundWorkActive && this.#agentSignal.kind === 'working' && this.#agentSignal.source === 'osc_bell') {
        const now = this.#timers.now()
        this.#handoffToIdle({ kind: 'idle_hint', source: 'osc_bell', confidence: 'low', updatedAt: now }, now)
      }
    })
  }
  #clearOscProgress(): void { this.#oscProgressActive = false; this.#clearTimer('oscProgress') }

  #armSendGrace(now: number): void {
    this.#clearSendGrace()
    if (this.#sendGraceMs <= 0) return
    this.#sendGraceUntil = now + this.#sendGraceMs
    this.#scheduleTimer('sendGrace', this.#sendGraceMs, () => { this.#sendGraceUntil = 0; if (!this.#disposed) this.#emit(false) })
  }
  #clearSendGrace(): void { this.#sendGraceUntil = 0; this.#clearTimer('sendGrace') }

  #confirmPendingIdleCapture(candidate: TerminalAgentSignal, now: number, options?: { requireMinDuration?: boolean }): void {
    if (this.#backgroundWorkActive) { this.#clearPendingIdle(); return }
    const commitOrDefer = (): void => {
      this.#clearPendingIdle()
      if (this.#idleVerifyPending) this.#deferredIdleCandidate = candidate
      else this.#applySignal(candidate)
    }
    if (this.#pendingIdleMs <= 0 || this.#pendingIdleConfirmationsRequired <= 1) { commitOrDefer(); return }
    if (this.#pendingIdleCandidate === undefined) {
      this.#pendingIdleCandidate = candidate; this.#pendingIdleStartedAt = now; this.#pendingIdleConfirmations = 1
      this.#pendingIdleRequireMinDuration = options?.requireMinDuration === true
      this.#onPendingIdleChange?.(true)
      return
    }
    this.#pendingIdleCandidate = candidate
    this.#pendingIdleConfirmations += 1
    const elapsed = now - this.#pendingIdleStartedAt
    const ready = this.#pendingIdleConfirmations >= this.#pendingIdleConfirmationsRequired && (!this.#pendingIdleRequireMinDuration || elapsed >= this.#pendingIdleMs)
    if (ready || elapsed >= this.#pendingIdleCapMs) commitOrDefer()
  }

  #clearPendingIdle(): void {
    const was = this.#pendingIdleCandidate !== undefined
    this.#pendingIdleCandidate = undefined; this.#pendingIdleStartedAt = 0; this.#pendingIdleConfirmations = 0; this.#pendingIdleRequireMinDuration = false
    if (was) this.#onPendingIdleChange?.(false)
  }

  #scheduleSignalCandidate(candidate: TerminalAgentSignal): void {
    if (this.#disposed) return
    if (this.#pendingSignal && SIGNAL_SOURCE_PRIORITY[candidate.source] < SIGNAL_SOURCE_PRIORITY[this.#pendingSignal.source]) return
    if (!this.#pendingSignal && this.#agentSignal.kind === candidate.kind && this.#agentSignal.source === candidate.source && this.#agentSignal.confidence === candidate.confidence && this.#agentSignal.summary === candidate.summary) return
    if (candidate.kind === 'working' || this.#debounceMs <= 0) { this.#clearDebounce(); this.#applySignal(candidate); return }
    this.#pendingSignal = candidate
    this.#scheduleTimer('debounce', this.#debounceMs, () => {
      const next = this.#pendingSignal; this.#pendingSignal = undefined
      if (next) this.#applySignal(next)
    })
  }

  #applySignal(next: TerminalAgentSignal): void {
    if (this.#disposed) return
    const prevKind = this.#agentSignal.kind, prevUnread = this.#unreadAttention
    this.#agentSignal = next
    if (next.kind === 'working') { this.#hadActiveWork = true; this.#clearSendGrace(); this.#unreadAttention = false }
    const enteredWorking = next.kind === 'working' && prevKind !== 'working'
    const enteredAttention = next.kind === 'needs_attention' && prevKind !== 'needs_attention'
    const completedWork = next.kind === 'idle_hint' && (prevKind === 'working' || (prevKind === 'unknown' && this.#hadActiveWork))
    if (enteredWorking || enteredAttention || completedWork) this.#lastActivityAt = next.updatedAt
    if (this.#focusedClients === 0 && (enteredAttention || completedWork)) this.#unreadAttention = true
    if (next.kind === 'idle_hint') this.#hadActiveWork = false
    this.#emit(prevKind !== this.#agentSignal.kind || prevUnread !== this.#unreadAttention)
  }

  #clearDebounce(): void { this.#pendingSignal = undefined; this.#clearTimer('debounce') }
  #emit(discreteChanged: boolean): void { this.#onChange?.(this.snapshot, discreteChanged) }
}

// Low-frequency global `summary` doc projector
export interface TerminalSummarySourceItem {
  id: string; title?: string; subtitle?: string; processState: TerminalProcessState
  signalKind: TerminalAgentSignalKind; unreadAttention: boolean; attachedClients: number; exitCode?: number | null
}

const SUMMARY_STATUS_LABELS: Record<string, LocalizedText> = {
  offline: { en: 'Node offline', 'zh-CN': '节点离线' },
  error: { en: 'Error', 'zh-CN': '错误' },
  exited: { en: 'Exited', 'zh-CN': '已退出' },
  starting: { en: 'Starting', 'zh-CN': '启动中' },
  blocked: { en: 'Needs Attention', 'zh-CN': '待确认' },
  working: { en: 'Working', 'zh-CN': '工作中' },
  done: { en: 'Done', 'zh-CN': '已完成' },
}

function resolveSummaryStatusLight(item: TerminalSummarySourceItem): { statusTone: WorkspaceTabStatusTone | null; statusLabel?: LocalizedText } {
  if (item.processState === 'offline') return { statusTone: 'idle', statusLabel: SUMMARY_STATUS_LABELS.offline }
  if (item.processState === 'error') return { statusTone: 'failed', statusLabel: SUMMARY_STATUS_LABELS.error }
  if (item.processState === 'exited') {
    if (!item.unreadAttention) return { statusTone: null }
    return { statusTone: item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0 ? 'failed' : 'done', statusLabel: SUMMARY_STATUS_LABELS.exited }
  }
  if (item.processState === 'starting') return { statusTone: 'working', statusLabel: SUMMARY_STATUS_LABELS.starting }
  if (item.signalKind === 'needs_attention') return { statusTone: 'blocked', statusLabel: SUMMARY_STATUS_LABELS.blocked }
  if (item.signalKind === 'working') return { statusTone: 'working', statusLabel: SUMMARY_STATUS_LABELS.working }
  if (item.unreadAttention) return { statusTone: 'done', statusLabel: SUMMARY_STATUS_LABELS.done }
  return { statusTone: null }
}

export function projectTerminalSummary(items: ReadonlyArray<TerminalSummarySourceItem>): TerminalSummaryDoc {
  let attentionCount = 0, hasError = false, hasNeedsAttention = false, hasWorking = false
  const terminals: TerminalSummaryEntry[] = items.map((item) => {
    const { statusTone, statusLabel } = resolveSummaryStatusLight(item)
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
      statusTone, ...(statusLabel ? { statusLabel } : {}),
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
