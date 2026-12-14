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
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'tcsh', 'csh', 'nu', 'nushell', 'elvish',
  'pwsh', 'powershell', 'cmd',
])

// Windows executable / script-shim suffixes (case-insensitive) that carry no identity of their own:
// `pwsh.EXE` is `pwsh`, and an npm global `claude.cmd` shim is still `claude`.
const WINDOWS_EXECUTABLE_SUFFIX_RE = /\.(?:exe|cmd|bat)$/i

const RUNTIME_WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  'node', 'nodejs', 'bun', 'deno', 'python', 'python3',
])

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

const GENERIC_SPINNER_WORKING_RE = /^\s*[\u2800-\u28FF]+\s+\S/
const GENERIC_BG_TASKS_WORKING_RE = /·\s*[1-9]\d*\s+(?:task|subagent)/i
const AGY_AGENT_DOCK_RE = /^\s*[●○◐◑◒◓]\s+Agent\(/
const HORIZONTAL_RULE_RE = /^\s*[─━]{8,}\s*$/
const COMPOSER_PROMPT_RE = /^>(?:\s.*)?$/
const GENERIC_TITLE_WORKING_RE = /^[\u2800-\u28FF\u25D0-\u25D3] /

const PENDING_IDLE_CONFIRMATIONS = 3
const PENDING_IDLE_CAP_MS = 1_800
const DEFAULT_OSC_PROGRESS_TTL_MS = 60_000
const DEFAULT_BEL_ECHO_SUPPRESS_MS = 400
const MAX_OSC_BUFFER_CHARS = 2_048
// Comfortably covers a 1 MiB OSC 52 clipboard payload (~1.4 MiB Base64) while bounding pathological unclosed streams.
const MAX_CONTROL_STRING_SCAN_CHARS = 2 * 1024 * 1024

const CLAUDE_TITLE_WORKING_RE = GENERIC_TITLE_WORKING_RE
const CLAUDE_TITLE_IDLE_RE = /^\u2733 /
const CLAUDE_LIVE_TURN_SPINNER_RE =
  /^\s*[\u002A\u00B7\u2722\u2736\u273B\u273D\u2800-\u28FF]\s+\S.*(?:…|\.\.\.)(?:\s+\(\d+[smh](?:\s|·)|\s*$)/
const CLAUDE_BG_AGENTS_RE = /Waiting for [1-9]\d* background agents?/i
const CLAUDE_BG_MCP_RE = /[1-9]\d*\s+MCP\s+tasks?\s+still\s+running/i
const CLAUDE_MCP_ELICITATION_HEADER_RE = /^\s*MCP server ["\u201C].+["\u201D] requests your input\s*$/i
const CLAUDE_YES_OPTION_RE = /^\s*❯?\s*(?:1\.\s*)?yes\b/i

const CODEX_TITLE_SPINNER_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/
const CODEX_SCREEN_WORKING_RE = /^[•◦]\s+Working \([^)]*esc to interrupt\)(?: · .*)?$/

/** Parse POSIX `ps -eo pid=,ppid=,stat=` output and return live non-zombie descendant PIDs of `rootPid`. */
export function parseDescendantProcessPids(psOutput: string, rootPid: number): Set<number> {
  const result = new Set<number>()
  if (!Number.isInteger(rootPid) || rootPid <= 0 || psOutput.trim().length === 0) return result
  const childrenByParent = new Map<number, number[]>()
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 3) continue
    const pid = Number(parts[0])
    const ppid = Number(parts[1])
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue
    if ((parts[2] ?? '').toUpperCase().startsWith('Z')) continue
    const list = childrenByParent.get(ppid)
    if (list) list.push(pid)
    else childrenByParent.set(ppid, [pid])
  }

  const queue: number[] = [rootPid]
  const visited = new Set<number>([rootPid])
  while (queue.length > 0) {
    for (const child of childrenByParent.get(queue.shift()!) ?? []) {
      if (visited.has(child)) continue
      visited.add(child)
      result.add(child)
      queue.push(child)
    }
  }
  return result
}

export function findEphemeralDescendantPids(
  currentDescendants: ReadonlySet<number>,
  baselineDescendants: ReadonlySet<number>,
): number[] {
  const ephemeral: number[] = []
  for (const pid of currentDescendants) {
    if (!baselineDescendants.has(pid)) ephemeral.push(pid)
  }
  return ephemeral.sort((a, b) => a - b)
}

export function normalizeCommandName(raw: string | undefined): string {
  if (raw === undefined) return ''
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  const withoutDash = trimmed.startsWith('-') ? trimmed.slice(1) : trimmed
  const slashIdx = Math.max(withoutDash.lastIndexOf('/'), withoutDash.lastIndexOf('\\'))
  const base = slashIdx >= 0 ? withoutDash.slice(slashIdx + 1) : withoutDash
  return base.replace(WINDOWS_EXECUTABLE_SUFFIX_RE, '').toLowerCase()
}

export function isInteractiveShellCommand(raw: string | undefined): boolean {
  const norm = normalizeCommandName(raw)
  return norm.length > 0 && INTERACTIVE_SHELL_COMMANDS.has(norm)
}

export function isRuntimeWrapperCommand(raw: string | undefined): boolean {
  const norm = normalizeCommandName(raw)
  return norm.length > 0 && (RUNTIME_WRAPPER_COMMANDS.has(norm) || /^python3(?:\.\d+)?$/.test(norm))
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
  return detectAgentKindFromCommand(presetId) ?? detectAgentKindFromCommand(presetCommand)
}

export interface DirectChildProcessInfo {
  readonly processName: string | null
  readonly detectedAgent: DetectedAgentKind | null
}

const VALID_EXTRACTED_PROCESS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const SCRIPT_WRAPPER_EXECUTABLES: ReadonlySet<string> = new Set([
  'env',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ash',
  'fish',
  'node',
  'nodejs',
  'bun',
  'deno',
  'python',
  'python3',
  'ruby',
  'perl',
  'tsx',
  'ts-node',
])

function extractProcessNameFromCommandLine(rawArgs: string): string | null {
  const agent = detectAgentKindFromProcessArgs(rawArgs)
  if (agent !== null) return agent

  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null

  const firstRaw = normalizeCommandName(tokens[0]).replace(/\.(?:m?c?js|ts|py|sh|exe)$/, '')
  if (firstRaw === '') return null

  const isWrapper = SCRIPT_WRAPPER_EXECUTABLES.has(firstRaw) || isRuntimeWrapperCommand(firstRaw)
  if (!isWrapper) {
    return VALID_EXTRACTED_PROCESS_PATTERN.test(firstRaw) ? firstRaw : null
  }

  for (let i = 1; i < Math.min(tokens.length, 8); i += 1) {
    const token = tokens[i]!
    if (token.startsWith('-') || token.includes('=')) continue
    const base = normalizeCommandName(token).replace(/\.(?:m?c?js|ts|py|sh|exe)$/, '')
    if (base === '' || SCRIPT_WRAPPER_EXECUTABLES.has(base) || isRuntimeWrapperCommand(base)) continue
    const knownAgent = detectAgentKindFromCommand(base)
    if (knownAgent !== null) return knownAgent
    if (base === 'cli' || base === 'index' || base === 'main' || base === 'run') {
      // Try parent directory name for entries like `.../node_modules/foo/cli.js`
      const parts = token.split(/[\\/]/).filter(Boolean)
      const parent = parts.length >= 2 ? normalizeCommandName(parts[parts.length - 2]) : ''
      if (parent !== '' && parent !== 'dist' && parent !== 'bin' && parent !== 'src' && VALID_EXTRACTED_PROCESS_PATTERN.test(parent)) {
        return detectAgentKindFromCommand(parent) ?? parent
      }
      continue
    }
    if (VALID_EXTRACTED_PROCESS_PATTERN.test(base)) return base
  }
  return VALID_EXTRACTED_PROCESS_PATTERN.test(firstRaw) ? firstRaw : null
}

/**
 * Parse POSIX `ps -eo pid=,ppid=,args=` output (portable across Linux & macOS)
 * and inspect only direct children (`ppid === shellPid`) so nested tool subprocesses
 * spawned by an interactive CLI agent never hijack the active process identity.
 */
export function extractDirectChildProcessInfo(
  psOutput: string,
  shellPid: number,
): DirectChildProcessInfo {
  if (!Number.isSafeInteger(shellPid) || shellPid <= 0 || psOutput.trim().length === 0) {
    return { processName: null, detectedAgent: null }
  }
  const directArgs: string[] = []
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(rawLine)
    if (match === null) continue
    const ppid = Number(match[2])
    if (ppid !== shellPid) continue
    const args = match[3]!
    if (args.length > 0) directArgs.push(args)
  }
  if (directArgs.length === 0) {
    return { processName: null, detectedAgent: null }
  }

  let detectedAgent: DetectedAgentKind | null = null
  let firstProcessName: string | null = null
  for (const line of directArgs) {
    const agent = detectAgentKindFromProcessArgs(line)
    if (agent !== null && detectedAgent === null) detectedAgent = agent
    const proc = extractProcessNameFromCommandLine(line)
    if (proc !== null && firstProcessName === null) firstProcessName = proc
  }
  return {
    processName: detectedAgent ?? firstProcessName,
    detectedAgent,
  }
}

export function detectAgentKindFromProcessArgs(rawArgs: string | undefined): DetectedAgentKind | null {
  if (rawArgs === undefined || rawArgs.trim().length === 0) return null
  for (const line of rawArgs.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const tokens = trimmed.split(/\s+/)
    const maxTokens = Math.min(tokens.length, 4)
    for (let i = 0; i < maxTokens; i += 1) {
      const token = tokens[i]!
      if (token.startsWith('-') && i > 0) continue
      const lower = token.toLowerCase()
      const base = normalizeCommandName(token).replace(/\.(?:m?c?js|py|sh|exe)$/, '')
      const direct = detectAgentKindFromCommand(base)
      if (direct !== null) return direct
      if (lower.includes('@anthropic-ai/claude-code') || /(?:^|[\\/])claude-code(?:[\\/]|$)/.test(lower)) {
        return 'claude'
      }
      if (lower.includes('@openai/codex') || /(?:^|[\\/])codex(?:[\\/]|$)/.test(lower)) return 'codex'
      if (/(?:^|[\\/])antigravity(?:-cli)?(?:[\\/]|$)/.test(lower) || /(?:^|[\\/])agy(?:[\\/]|$)/.test(lower)) {
        return 'agy'
      }
    }
  }
  return null
}

export function detectAgentKindFromScreen(
  screenLines: readonly string[],
  paneTitle?: string,
): DetectedAgentKind | null {
  const title = paneTitle ?? ''
  if (title.includes('Action Required') || CODEX_TITLE_SPINNER_RE.test(title)) return 'codex'
  if (CLAUDE_TITLE_IDLE_RE.test(title) || CLAUDE_TITLE_WORKING_RE.test(title)) return 'claude'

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

export function sanitizeSignalSummary(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const stripped = stripAnsiAndControl(raw, false).replace(/\s+/g, ' ').trim()
  if (stripped.length === 0) return undefined
  const chars = Array.from(stripped)
  return chars.length <= MAX_SUMMARY_LENGTH ? stripped : chars.slice(0, MAX_SUMMARY_LENGTH).join('')
}

export interface ParsedHookSignal {
  kind: 'working' | 'needs_attention' | 'idle_hint'
  summary?: string
}

export function parseHookStatePayload(raw: string | undefined): ParsedHookSignal | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const colonIdx = trimmed.indexOf(':')
  const kindRaw = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).trim()
  if (!HOOK_ALLOWED_KINDS.has(kindRaw)) return undefined
  const summary = sanitizeSignalSummary(colonIdx === -1 ? undefined : trimmed.slice(colonIdx + 1))
  return {
    kind: kindRaw as ParsedHookSignal['kind'],
    ...(summary !== undefined ? { summary } : {}),
  }
}

export interface OscBellNotification {
  protocol: 'osc9' | 'osc9_4' | 'osc777' | 'osc99' | 'bel'
  progressState?: 0 | 1 | 2 | 3 | 4
  progressPercent?: number
  summary?: string
}

type OscBellParserMode = 'ground' | 'esc' | 'osc' | 'osc_esc' | 'dcs_str' | 'dcs_esc'

function isControlStringIntroducer(ch: string): boolean {
  return ch === 'P' || ch === '_' || ch === '^' || ch === 'X'
}

function isSupportedOscNotificationPrefix(buf: string): boolean {
  return buf === '9;' || buf === '99;' || buf === '777;'
}

export class OscBellParser {
  #decoder = new TextDecoder('utf-8', { fatal: false })
  #mode: OscBellParserMode = 'ground'
  #oscBuffer = ''
  #oscDiscarding = false
  #scanChars = 0

  feed(chunk: Uint8Array | string): OscBellNotification[] {
    const text = typeof chunk === 'string' ? chunk : this.#decoder.decode(chunk, { stream: true })
    if (text.length === 0) return []

    const events: OscBellNotification[] = []
    const resetToGround = (): void => {
      this.#mode = 'ground'
      this.#oscBuffer = ''
      this.#oscDiscarding = false
      this.#scanChars = 0
    }
    const startOsc = (): void => {
      this.#mode = 'osc'
      this.#oscBuffer = ''
      this.#oscDiscarding = false
      this.#scanChars = 0
    }
    const startDcsStr = (): void => {
      this.#mode = 'dcs_str'
      this.#oscBuffer = ''
      this.#oscDiscarding = false
      this.#scanChars = 0
    }

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!
      switch (this.#mode) {
        case 'ground': {
          if (ch === '\x1b') {
            this.#mode = 'esc'
          } else if (ch === '\x07') {
            events.push({ protocol: 'bel' })
          } else if (ch === '\x9d') {
            startOsc()
          } else if (ch === '\x90' || ch === '\x98' || ch === '\x9e' || ch === '\x9f') {
            startDcsStr()
          }
          break
        }

        case 'esc': {
          if (ch === ']') {
            startOsc()
          } else if (isControlStringIntroducer(ch)) {
            startDcsStr()
          } else if (ch === '\x1b') {
            // Stay in `esc` so doubled ESC prefixes (e.g. tmux DCS passthrough) resolve cleanly.
          } else {
            resetToGround()
          }
          break
        }

        case 'osc': {
          if (ch === '\x07' || ch === '\x9c') {
            if (!this.#oscDiscarding) this.#emitOsc(this.#oscBuffer, events)
            resetToGround()
          } else if (ch === '\x1b') {
            this.#mode = 'osc_esc'
          } else if (ch === '\x18' || ch === '\x1a') {
            // ECMA-48 CAN / SUB aborts the control string immediately.
            resetToGround()
          } else {
            this.#scanChars += 1
            if (this.#scanChars > MAX_CONTROL_STRING_SCAN_CHARS) {
              resetToGround()
            } else if (!this.#oscDiscarding) {
              if (this.#oscBuffer.length < MAX_OSC_BUFFER_CHARS) {
                this.#oscBuffer += ch
                const firstSep = this.#oscBuffer.indexOf(';')
                if (
                  (firstSep === this.#oscBuffer.length - 1 && !isSupportedOscNotificationPrefix(this.#oscBuffer)) ||
                  (firstSep === -1 && this.#oscBuffer.length >= 4)
                ) {
                  // Unrecognized OSC command (e.g. OSC 52 clipboard): discard payload until terminator.
                  this.#oscDiscarding = true
                  this.#oscBuffer = ''
                }
              } else {
                this.#oscDiscarding = true
                this.#oscBuffer = ''
              }
            }
          }
          break
        }

        case 'osc_esc': {
          if (ch === '\\') {
            if (!this.#oscDiscarding) this.#emitOsc(this.#oscBuffer, events)
            resetToGround()
          } else if (ch === '\x1b') {
            // Preserve `osc_esc` across tmux `Ptmux;` doubled ESC (`\x1b\x1b\\`).
          } else if (ch === ']') {
            // Unclosed OSC interrupted by a new OSC sequence.
            startOsc()
          } else if (isControlStringIntroducer(ch)) {
            startDcsStr()
          } else {
            // VT500 rule: ESC + non-ST byte aborts the unclosed OSC (e.g. `\x1b[31m`).
            resetToGround()
          }
          break
        }

        case 'dcs_str': {
          if (ch === '\x1b') {
            this.#mode = 'dcs_esc'
          } else if (ch === '\x9c' || ch === '\x18' || ch === '\x1a') {
            resetToGround()
          } else {
            this.#scanChars += 1
            if (this.#scanChars > MAX_CONTROL_STRING_SCAN_CHARS) resetToGround()
          }
          break
        }

        case 'dcs_esc': {
          if (ch === '\\') {
            resetToGround()
          } else if (ch === '\x1b') {
            // Preserve `dcs_esc` across tmux `Ptmux;` doubled ESC (`\x1b\x1b]`).
          } else if (ch === ']') {
            // Allow nested OSC inside tmux DCS passthrough (`\x1bPtmux;\x1b\x1b]...`) to enter OSC state.
            startOsc()
          } else if (isControlStringIntroducer(ch)) {
            startDcsStr()
          } else {
            resetToGround()
          }
          break
        }
      }
    }
    return events
  }

  reset(): void {
    this.#decoder = new TextDecoder('utf-8', { fatal: false })
    this.#mode = 'ground'
    this.#oscBuffer = ''
    this.#oscDiscarding = false
    this.#scanChars = 0
  }

  #emitOsc(payload: string, out: OscBellNotification[]): void {
    if (payload.startsWith('9;')) {
      const body = payload.slice(2)
      if (body.startsWith('4;')) {
        const parts = body.slice(2).split(';')
        const stateNum = Number(parts[0])
        if (Number.isInteger(stateNum) && stateNum >= 0 && stateNum <= 4) {
          const progressState = stateNum as 0 | 1 | 2 | 3 | 4
          const rawPct = parts[1] !== undefined && parts[1].trim().length > 0 ? Number(parts[1]) : undefined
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
    if (payload.startsWith('99;')) {
      const rest = payload.slice(3)
      const sep = rest.indexOf(';')
      const summary = sanitizeSignalSummary(sep === -1 ? rest : rest.slice(sep + 1))
      out.push({ protocol: 'osc99', ...(summary !== undefined ? { summary } : {}) })
    }
  }
}

function matchTailSubstring(
  tailLines: readonly string[],
  limit: number,
  patterns: readonly string[],
  minPatternTrimLen: number,
): string | undefined {
  const bottom = tailLines.slice(-limit)
  for (let i = bottom.length - 1; i >= 0; i -= 1) {
    const line = bottom[i]!
    const lower = line.toLowerCase()
    for (const pattern of patterns) {
      if (minPatternTrimLen > 0 ? pattern.trim().length < minPatternTrimLen : pattern.length === 0) continue
      if (lower.includes(pattern.toLowerCase())) return sanitizeSignalSummary(line)
    }
  }
  return undefined
}

export function matchBlockedTailHeuristic(
  tailLines: readonly string[],
  extraPatterns?: readonly string[],
): string | undefined {
  const patterns =
    extraPatterns && extraPatterns.length > 0
      ? [...extraPatterns, ...DEFAULT_BLOCKED_PATTERNS]
      : DEFAULT_BLOCKED_PATTERNS
  return matchTailSubstring(tailLines, 8, patterns, 0)
}

export function matchWorkingTailHeuristic(
  tailLines: readonly string[],
  patterns?: readonly string[],
): string | undefined {
  if (!patterns || patterns.length === 0) return undefined
  return matchTailSubstring(tailLines, 6, patterns, 3)
}

export interface AgentScreenClassification {
  kind: 'needs_attention' | 'working' | 'idle_hint'
  source: 'tmux_meta' | 'output_heuristic'
  confidence: 'medium' | 'low'
  summary?: string
  skipUpdate?: boolean
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

function findMatchingLineSummary(lines: readonly string[], needle: string): string | undefined {
  const lowerNeedle = needle.toLowerCase()
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.toLowerCase().includes(lowerNeedle)) return sanitizeSignalSummary(lines[i])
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

interface ScreenEvalContext {
  readonly recent: readonly string[]
  readonly recentLower: string
  readonly bottom15: readonly string[]
  readonly bottom12: readonly string[]
  readonly bottom8: readonly string[]
  readonly bottom6: readonly string[]
  readonly bottom3: readonly string[]
  readonly paneTitle: string
  readonly extraBlockedPatterns?: readonly string[]
  readonly extraWorkingPatterns?: readonly string[]
}

type ScreenClassifierRule = (ctx: ScreenEvalContext) => AgentScreenClassification | undefined

const SKIP_OVERLAY: AgentScreenClassification = {
  kind: 'idle_hint',
  source: 'output_heuristic',
  confidence: 'low',
  skipUpdate: true,
}

function makeHit(
  kind: AgentScreenClassification['kind'],
  summary: string | undefined,
  source: AgentScreenClassification['source'] = 'output_heuristic',
): AgentScreenClassification {
  return {
    kind,
    source,
    confidence: 'medium',
    ...(summary !== undefined && summary.length > 0 ? { summary } : {}),
  }
}

function buildScreenContext(input: {
  screenLines: readonly string[]
  paneTitle?: string
  extraBlockedPatterns?: readonly string[]
  extraWorkingPatterns?: readonly string[]
}): ScreenEvalContext {
  const nonEmpty = input.screenLines
    .map((line) => stripAnsiAndControl(line, false))
    .filter((line) => line.trim().length > 0)
  const recent = nonEmpty.slice(-60)
  return {
    recent,
    recentLower: recent.join('\n').toLowerCase(),
    bottom15: nonEmpty.slice(-15),
    bottom12: nonEmpty.slice(-12),
    bottom8: nonEmpty.slice(-8),
    bottom6: nonEmpty.slice(-6),
    bottom3: nonEmpty.slice(-3),
    paneTitle: input.paneTitle ?? '',
    extraBlockedPatterns: input.extraBlockedPatterns,
    extraWorkingPatterns: input.extraWorkingPatterns,
  }
}

const blockedTailRule: ScreenClassifierRule = (ctx) => {
  const hit = matchBlockedTailHeuristic(ctx.bottom8, ctx.extraBlockedPatterns)
  return hit !== undefined ? makeHit('needs_attention', hit) : undefined
}

const genericSpinnerRule: ScreenClassifierRule = (ctx) => {
  const line = ctx.recent.find((l) => GENERIC_SPINNER_WORKING_RE.test(l))
  return line !== undefined ? makeHit('working', sanitizeSignalSummary(line)) : undefined
}

const bgTasksRule: ScreenClassifierRule = (ctx) => {
  const summary = findBackgroundTasksWorkingSummary(ctx.bottom15)
  return summary !== undefined ? makeHit('working', summary) : undefined
}

const presetWorkingRule: ScreenClassifierRule = (ctx) => {
  const hit = matchWorkingTailHeuristic(ctx.bottom6, ctx.extraWorkingPatterns)
  return hit !== undefined ? makeHit('working', hit) : undefined
}

const SCREEN_CLASSIFIER_RULES: Record<'generic' | DetectedAgentKind, readonly ScreenClassifierRule[]> = {
  generic: [
    blockedTailRule,
    (ctx) => (GENERIC_TITLE_WORKING_RE.test(ctx.paneTitle) ? makeHit('working', sanitizeSignalSummary(ctx.paneTitle), 'tmux_meta') : undefined),
    genericSpinnerRule,
    bgTasksRule,
    presetWorkingRule,
    (ctx) => {
      const hit = findMatchingLineSummary(ctx.bottom6, 'esc to interrupt')
      return hit !== undefined ? makeHit('working', hit) : undefined
    },
  ],
  agy: [
    (ctx) => {
      if (
        ctx.recentLower.includes('requesting permission for:') &&
        (ctx.recentLower.includes('do you want to proceed?') ||
          ctx.recentLower.includes('tab amend') ||
          ctx.recentLower.includes('edit command'))
      ) {
        return makeHit(
          'needs_attention',
          findMatchingLineSummary(ctx.recent, 'requesting permission for:') ??
            findMatchingLineSummary(ctx.recent, 'do you want to proceed?'),
        )
      }
      if (
        ctx.recentLower.includes('do you trust the contents of this project?') &&
        (ctx.recentLower.includes('yes, i trust this folder') || ctx.recentLower.includes('enter confirm'))
      ) {
        return makeHit('needs_attention', 'Do you trust the contents of this project?')
      }
      return undefined
    },
    blockedTailRule,
    genericSpinnerRule,
    bgTasksRule,
    presetWorkingRule,
    (ctx) => {
      const hit = findMatchingLineSummary(ctx.bottom8, 'esc to interrupt')
      return hit !== undefined ? makeHit('working', hit) : undefined
    },
  ],
  claude: [
    (ctx) => {
      const b3 = ctx.bottom3.join('\n').toLowerCase()
      if (
        b3.includes('showing detailed transcript') &&
        (b3.includes('ctrl+o') || b3.includes('ctrl+e') || b3.includes('↑↓ scroll') || b3.includes('? for shortcuts'))
      ) {
        return SKIP_OVERLAY
      }
      if (
        ctx.recentLower.includes('select model') &&
        ctx.recentLower.includes('enter to set as default') &&
        ctx.recentLower.includes('esc to cancel') &&
        !ctx.recentLower.includes('do you want to proceed?') &&
        !ctx.recentLower.includes('enter to select')
      ) {
        return SKIP_OVERLAY
      }
      return undefined
    },
    (ctx) => {
      const hasBlockedForm =
        ctx.recentLower.includes('esc to cancel') &&
        (ctx.recentLower.includes('enter to confirm') ||
          ctx.recentLower.includes('enter to select') ||
          ctx.recentLower.includes('run a dynamic workflow?') ||
          ctx.recent.some((l) => CLAUDE_MCP_ELICITATION_HEADER_RE.test(l)))
      const hasPermissionWait =
        ctx.recentLower.includes('waiting for permission') ||
        ctx.recentLower.includes('do you want to allow this connection?') ||
        (ctx.recentLower.includes('do you want to proceed?') &&
          (ctx.recentLower.includes('esc to cancel') ||
            ctx.recentLower.includes('bash command') ||
            ctx.recentLower.includes('tab to amend') ||
            ctx.recentLower.includes('ctrl+e to explain') ||
            ctx.recent.some((l) => CLAUDE_YES_OPTION_RE.test(l))))
      if (!hasBlockedForm && !hasPermissionWait) return undefined
      return makeHit(
        'needs_attention',
        findMatchingLineSummary(ctx.recent, 'do you want to proceed?') ??
          findMatchingLineSummary(ctx.recent, 'waiting for permission') ??
          findMatchingLineSummary(ctx.recent, 'esc to cancel'),
      )
    },
    blockedTailRule,
    (ctx) => (CLAUDE_TITLE_WORKING_RE.test(ctx.paneTitle) ? makeHit('working', sanitizeSignalSummary(ctx.paneTitle), 'tmux_meta') : undefined),
    (ctx) => {
      const workingLine =
        ctx.bottom12.find((l) => /esc to interrupt/i.test(l)) ??
        ctx.bottom12.find((l) => CLAUDE_BG_AGENTS_RE.test(l)) ??
        ctx.bottom12.find((l) => CLAUDE_LIVE_TURN_SPINNER_RE.test(l))
      if (workingLine !== undefined || CLAUDE_BG_MCP_RE.test(ctx.bottom12.join('\n'))) {
        return makeHit('working', sanitizeSignalSummary(workingLine ?? ctx.bottom12[ctx.bottom12.length - 1]))
      }
      return undefined
    },
    presetWorkingRule,
  ],
  codex: [
    (ctx) =>
      ctx.recentLower.includes('↑/↓ to scroll') &&
      ctx.recentLower.includes('pgup/pgdn to') &&
      ctx.recentLower.includes('q to quit')
        ? SKIP_OVERLAY
        : undefined,
    (ctx) => (ctx.paneTitle.includes('Action Required') ? makeHit('needs_attention', sanitizeSignalSummary(ctx.paneTitle), 'tmux_meta') : undefined),
    (ctx) => {
      if (
        ctx.recentLower.includes('press enter to confirm or esc to cancel') ||
        ctx.recentLower.includes('allow command?') ||
        ctx.recentLower.includes('enter to submit answer') ||
        ctx.recentLower.includes('enter to submit all') ||
        ctx.recentLower.includes('do you trust the contents of this directory?')
      ) {
        return makeHit(
          'needs_attention',
          findMatchingLineSummary(ctx.recent, 'allow command?') ??
            findMatchingLineSummary(ctx.recent, 'press enter to confirm or esc to cancel') ??
            findMatchingLineSummary(ctx.recent, 'do you trust the contents of this directory?') ??
            findMatchingLineSummary(ctx.recent, 'enter to submit'),
        )
      }
      return undefined
    },
    blockedTailRule,
    (ctx) => (CODEX_TITLE_SPINNER_RE.test(ctx.paneTitle) ? makeHit('working', sanitizeSignalSummary(ctx.paneTitle), 'tmux_meta') : undefined),
    (ctx) => {
      if (ctx.recentLower.includes('■ conversation interrupted')) return undefined
      const workingLine = ctx.bottom3.find((l) => CODEX_SCREEN_WORKING_RE.test(l.trim()))
      if (workingLine !== undefined) return makeHit('working', sanitizeSignalSummary(workingLine))
      return presetWorkingRule(ctx)
    },
  ],
}

function evaluateRules(
  rules: readonly ScreenClassifierRule[],
  ctx: ScreenEvalContext,
  idleSource: AgentScreenClassification['source'] = 'output_heuristic',
): AgentScreenClassification {
  for (const rule of rules) {
    const hit = rule(ctx)
    if (hit !== undefined) return hit
  }
  return { kind: 'idle_hint', source: idleSource, confidence: 'medium' }
}

export function classifyGenericAgentScreen(input: {
  screenLines: readonly string[]
  paneTitle?: string
  extraBlockedPatterns?: readonly string[]
  extraWorkingPatterns?: readonly string[]
}): AgentScreenClassification {
  return evaluateRules(SCREEN_CLASSIFIER_RULES.generic, buildScreenContext(input))
}

export function classifyAgentScreen(
  agentKind: DetectedAgentKind,
  input: {
    screenLines: readonly string[]
    paneTitle?: string
    extraBlockedPatterns?: readonly string[]
    extraWorkingPatterns?: readonly string[]
  },
): AgentScreenClassification {
  const ctx = buildScreenContext(input)
  const idleSource: AgentScreenClassification['source'] =
    agentKind === 'claude'
      ? CLAUDE_TITLE_IDLE_RE.test(ctx.paneTitle) ? 'tmux_meta' : 'output_heuristic'
      : agentKind === 'codex'
        ? ctx.paneTitle.trim().length > 0 ? 'tmux_meta' : 'output_heuristic'
        : 'output_heuristic'
  return evaluateRules(SCREEN_CLASSIFIER_RULES[agentKind], ctx, idleSource)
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
  activeProcess?: string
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
  belEchoSuppressMs?: number
  silenceMs?: number
  timers?: Partial<StateMachineTimers>
  getTailLines: (count: number) => string[]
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
    const rawPresetId = normalizeCommandName(options.presetId)
    const rawPresetCmd = normalizeCommandName(options.presetCommand)
    this.#lockedPresetProcess =
      rawPresetId !== '' && rawPresetId !== 'shell' && !isInteractiveShellCommand(rawPresetId)
        ? (this.#presetAgentKind ?? (rawPresetCmd !== '' && !isInteractiveShellCommand(rawPresetCmd) ? rawPresetCmd : rawPresetId))
        : null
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
    if (fg.length === 0 || isInteractiveShellCommand(fg)) return 'shell'
    if (this.#detectedRuntimeProcess !== null) return this.#detectedRuntimeProcess
    const knownAgent = detectAgentKindFromCommand(fg)
    if (knownAgent !== null) return knownAgent
    const norm = normalizeCommandName(fg)
    return norm.length > 0 ? norm : undefined
  }

  get effectiveStatusStrategy(): TerminalStatusStrategy {
    return this.#runtimePresetPolicy?.statusStrategy ?? this.#statusStrategy
  }

  isHeuristicAgentActive(): boolean {
    if (this.activeAgentKind !== null) return true
    return this.effectiveStatusStrategy === 'agent-heuristic' && !isInteractiveShellCommand(this.#foregroundCommand)
  }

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

  setRuntimePresetPolicy(policy: TerminalPresetPolicy | null): boolean {
    const prev = this.#runtimePresetPolicy
    const next =
      policy === null
        ? null
        : {
            ...(policy.statusStrategy !== undefined ? { statusStrategy: policy.statusStrategy } : {}),
            ...(policy.blockedPatterns !== undefined ? { blockedPatterns: [...policy.blockedPatterns] } : {}),
            ...(policy.workingPatterns !== undefined ? { workingPatterns: [...policy.workingPatterns] } : {}),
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

  isOscProgressActive(): boolean { return this.#oscProgressActive }
  isPendingIdleActive(): boolean { return this.#pendingIdleCandidate !== undefined }
  isBackgroundWorkActive(): boolean { return this.#backgroundWorkActive }
  isInSendGrace(): boolean { return this.#sendGraceUntil > 0 && this.#timers.now() < this.#sendGraceUntil }

  get snapshot(): TerminalStateSnapshot {
    const activeProcess = this.activeProcess
    return {
      processState: this.#processState,
      agentSignal: { ...this.#agentSignal },
      unreadAttention: this.#unreadAttention,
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
    if (this.#focusedClients > 0 && this.#unreadAttention) {
      this.#unreadAttention = false
      this.#emit(true)
    }
  }

  clearUnreadAttention(): boolean {
    if (this.#disposed || !this.#unreadAttention) return false
    this.#unreadAttention = false
    this.#emit(true)
    return true
  }

  setDetectedRuntimeAgent(kind: DetectedAgentKind | null): void {
    if (!this.#disposed && this.#detectedRuntimeAgent !== kind) this.#detectedRuntimeAgent = kind
  }

  setDetectedRuntimeProcess(name: string | null): void {
    if (this.#disposed) return
    const normalized = name !== null ? normalizeCommandName(name) : ''
    const next = normalized.length > 0 ? normalized : null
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
      this.#clearPendingIdle()
      this.#deferredIdleCandidate = undefined
      if (this.#pendingSignal?.kind === 'idle_hint') this.#clearDebounce()
      if (!this.#hasHookState && this.#agentSignal.kind !== 'working' && this.#agentSignal.kind !== 'needs_attention') {
        this.#applySignal({ kind: 'working', source: 'tmux_meta', confidence: 'medium', updatedAt: now })
      } else if (this.#agentSignal.kind === 'working') {
        this.#hadActiveWork = true
      }
      return
    }

    if (this.#hasHookState || this.#agentSignal.kind !== 'working') return
    this.#handoffToIdle(
      { kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: now },
      now,
      { requireMinDuration: true },
    )
  }

  setProcessState(
    nextState: TerminalProcessState,
    meta?: { exitCode?: number | null; errorMessage?: string },
  ): void {
    const prevProcess = this.#processState
    const prevUnread = this.#unreadAttention
    const prevSignalKind = this.#agentSignal.kind

    this.#processState = nextState
    if (meta?.exitCode !== undefined) this.#exitCode = meta.exitCode
    if (meta?.errorMessage !== undefined) this.#errorMessage = meta.errorMessage
    else if (nextState === 'running' || nextState === 'starting') this.#errorMessage = undefined

    if (nextState === 'exited' || nextState === 'offline' || nextState === 'error') {
      this.#clearDebounce()
      this.#clearPendingIdle()
      this.#clearSendGrace()
      this.#clearOscProgress()
      this.#backgroundWorkActive = false
      this.#idleVerifyPending = false
      this.#deferredIdleCandidate = undefined
      if (nextState === 'exited' && prevProcess !== 'exited' && this.#focusedClients === 0) {
        this.#unreadAttention = true
      }
      if (prevProcess === 'running' && (nextState === 'exited' || nextState === 'error')) {
        this.#lastActivityAt = this.#timers.now()
      }
      if (nextState === 'exited' && this.#agentSignal.kind === 'working') {
        this.#agentSignal = { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: this.#timers.now() }
      }
    }

    this.#emit(
      prevProcess !== this.#processState ||
        prevUnread !== this.#unreadAttention ||
        prevSignalKind !== this.#agentSignal.kind,
    )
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
          this.#armOscProgress()
          this.#hasOscAttention = false
          this.#clearPendingIdle()
          this.#deferredIdleCandidate = undefined
          this.#scheduleSignalCandidate({
            kind: 'working',
            source: 'osc_bell',
            confidence: 'medium',
            ...(ev.summary !== undefined ? { summary: ev.summary } : {}),
            updatedAt: now,
          })
        } else if (ev.progressState === 2) {
          this.#raiseOscAttention(ev.summary, now)
        } else if (ev.progressState === 0) {
          const wasActive = this.#oscProgressActive
          this.#clearOscProgress()
          if (
            wasActive &&
            !this.#backgroundWorkActive &&
            this.#agentSignal.kind === 'working' &&
            this.#agentSignal.source === 'osc_bell'
          ) {
            this.#handoffToIdle({ kind: 'idle_hint', source: 'osc_bell', confidence: 'medium', updatedAt: now }, now)
          }
        }
        continue
      }
      if (ev.protocol === 'bel' && this.#shouldSuppressBelEcho(now)) {
        continue
      }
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
    if (this.#unreadAttention) {
      this.#unreadAttention = false
      discreteChanged = true
    }
    if (options?.submitted === true && this.#processState === 'running') this.#armSendGrace(now)
    if (this.#processState === 'running' && this.#agentSignal.kind === 'needs_attention' && !this.#hasHookState) {
      this.#clearDebounce()
      this.#clearPendingIdle()
      this.#agentSignal = { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: now }
      discreteChanged = true
    }
    if (discreteChanged || options?.submitted === true) this.#emit(discreteChanged)
  }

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

    if (meta.foregroundCommand !== undefined && meta.foregroundCommand !== this.#foregroundCommand) {
      const prevForeground = this.#foregroundCommand
      this.#foregroundCommand = meta.foregroundCommand
      metaChanged = true
      // Only treat real post-hydration foreground transitions as activity; initial `undefined -> cmd`
      // discovery after boot/reconcile must not stamp idle terminals as recently active.
      if (prevForeground !== undefined) this.#lastActivityAt = now
      this.#detectedRuntimeProcess = null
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
      this.setProcessState('running', { exitCode: null })
    }

    if (meta.hookStateRaw !== undefined) {
      const trimmedHook = meta.hookStateRaw.trim()
      if (trimmedHook.length > 0) {
        const parsed = parseHookStatePayload(trimmedHook)
        if (parsed !== undefined) {
          this.#hasHookState = true
          this.#hasOscAttention = false
          this.#clearPendingIdle()
          if (parsed.kind === 'working') {
            this.#hadActiveWork = true
            this.#clearSendGrace()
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

    if (this.#hasHookState || this.#processState !== 'running') {
      if (metaChanged) this.#emit(false)
      return
    }

    const agent = this.activeAgentKind
    if (agent === null && !this.isHeuristicAgentActive()) {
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
        this.#clearPendingIdle()
        this.#scheduleSignalCandidate({ kind: 'idle_hint', source: 'tmux_meta', confidence: 'medium', updatedAt: now })
      } else {
        if (this.#oscProgressActive) {
          if (metaChanged) this.#emit(false)
          return
        }
        this.#hadActiveWork = true
        this.#clearSendGrace()
        this.#clearPendingIdle()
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

    const title = this.#paneTitle ?? ''
    if (agent === 'codex' && title.includes('Action Required')) {
      this.#clearPendingIdle()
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
    if (GENERIC_TITLE_WORKING_RE.test(title) || (agent === 'codex' && CODEX_TITLE_SPINNER_RE.test(title))) {
      this.#hasOscAttention = false
      this.#hadActiveWork = true
      this.#clearSendGrace()
      this.#clearPendingIdle()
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
    if (metaChanged) this.#emit(false)
  }

  onScreenCapture(screenLines: readonly string[]): void {
    if (this.#disposed || this.#processState !== 'running' || this.#hasHookState) return
    const now = this.#timers.now()
    let agent = this.activeAgentKind

    if (agent === null && !isInteractiveShellCommand(this.#foregroundCommand)) {
      const detected = detectAgentKindFromScreen(screenLines, this.#paneTitle)
      if (detected !== null) {
        this.#detectedRuntimeAgent = detected
        agent = detected
      }
    }
    if (agent === null && !this.isHeuristicAgentActive()) return

    const extraBlockedPatterns = this.#runtimePresetPolicy?.blockedPatterns ?? this.#blockedPatterns
    const extraWorkingPatterns = this.#runtimePresetPolicy?.workingPatterns ?? this.#workingPatterns
    const input = { screenLines, paneTitle: this.#paneTitle, extraBlockedPatterns, extraWorkingPatterns }
    const classification = agent !== null ? classifyAgentScreen(agent, input) : classifyGenericAgentScreen(input)
    if (classification.skipUpdate) return

    if (this.#hasOscAttention) {
      if (classification.kind === 'working') this.#hasOscAttention = false
      else if (classification.kind === 'idle_hint') return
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
      this.#clearSendGrace()
      this.#clearPendingIdle()
      this.#deferredIdleCandidate = undefined
      this.#scheduleSignalCandidate(candidate)
      return
    }
    if (candidate.kind === 'needs_attention') {
      this.#clearOscProgress()
      this.#clearPendingIdle()
      this.#deferredIdleCandidate = undefined
      this.#scheduleSignalCandidate(candidate)
      return
    }
    if (this.#backgroundWorkActive || this.#oscProgressActive) return

    if (this.#agentSignal.kind === 'working') {
      this.#clearDebounce()
      this.#confirmPendingIdleCapture(candidate, now)
      return
    }
    if (this.#pendingSignal?.kind === 'working') this.#clearDebounce()
    this.#clearPendingIdle()
    this.#scheduleSignalCandidate(candidate)
  }

  flushPendingTransition(): void {
    if (this.#pendingSignal !== undefined) {
      const candidate = this.#pendingSignal
      this.#clearDebounce()
      this.#applySignal(candidate)
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#backgroundWorkActive = false
    this.#idleVerifyPending = false
    this.#deferredIdleCandidate = undefined
    this.#clearOscProgress()
    this.#clearDebounce()
    this.#clearPendingIdle()
    this.#clearSendGrace()
    this.#lastNonSubmitInputAt = -Infinity
    this.#oscParser.reset()
  }

  #shouldSuppressBelEcho(now: number): boolean {
    if (this.#belEchoSuppressMs <= 0 || this.#agentSignal.kind === 'working') return false
    const elapsed = now - this.#lastNonSubmitInputAt
    return elapsed >= 0 && elapsed <= this.#belEchoSuppressMs
  }

  #scheduleTimer(slot: SmTimerSlot, ms: number, fn: () => void): void {
    this.#clearTimer(slot)
    this.#timerHandles.set(
      slot,
      this.#timers.setTimer(() => {
        this.#timerHandles.delete(slot)
        fn()
      }, ms),
    )
  }

  #clearTimer(slot: SmTimerSlot): void {
    const handle = this.#timerHandles.get(slot)
    if (handle !== undefined) {
      this.#timers.clearTimer(handle)
      this.#timerHandles.delete(slot)
    }
  }

  #raiseOscAttention(summary: string | undefined, now: number): void {
    this.#clearOscProgress()
    this.#hasOscAttention = true
    this.#clearPendingIdle()
    this.#deferredIdleCandidate = undefined
    this.#scheduleSignalCandidate({
      kind: 'needs_attention',
      source: 'osc_bell',
      confidence: 'medium',
      ...(summary !== undefined ? { summary } : {}),
      updatedAt: now,
    })
  }

  #handoffToIdle(
    idleCandidate: TerminalAgentSignal,
    now: number,
    options?: { requireMinDuration?: boolean },
  ): void {
    if (this.isHeuristicAgentActive()) {
      this.#clearDebounce()
      this.#confirmPendingIdleCapture(idleCandidate, now, options)
      return
    }
    const fg = this.#foregroundCommand?.trim() ?? ''
    if (fg.length === 0 || isInteractiveShellCommand(fg)) {
      this.#scheduleSignalCandidate(idleCandidate)
    }
  }

  #armOscProgress(): void {
    this.#clearOscProgress()
    this.#oscProgressActive = true
    if (this.#oscProgressTtlMs <= 0) return
    this.#scheduleTimer('oscProgress', this.#oscProgressTtlMs, () => {
      this.#oscProgressActive = false
      if (this.#disposed || this.#hasHookState || this.#backgroundWorkActive) return
      if (this.#agentSignal.kind === 'working' && this.#agentSignal.source === 'osc_bell') {
        const now = this.#timers.now()
        this.#handoffToIdle({ kind: 'idle_hint', source: 'osc_bell', confidence: 'low', updatedAt: now }, now)
      }
    })
  }

  #clearOscProgress(): void {
    this.#oscProgressActive = false
    this.#clearTimer('oscProgress')
  }

  #armSendGrace(now: number): void {
    this.#clearSendGrace()
    if (this.#sendGraceMs <= 0) return
    this.#sendGraceUntil = now + this.#sendGraceMs
    this.#scheduleTimer('sendGrace', this.#sendGraceMs, () => {
      this.#sendGraceUntil = 0
      if (!this.#disposed) this.#emit(false)
    })
  }

  #clearSendGrace(): void {
    this.#sendGraceUntil = 0
    this.#clearTimer('sendGrace')
  }

  #confirmPendingIdleCapture(
    candidate: TerminalAgentSignal,
    now: number,
    options?: { requireMinDuration?: boolean },
  ): void {
    if (this.#backgroundWorkActive) {
      this.#clearPendingIdle()
      return
    }
    const commitOrDefer = (): void => {
      this.#clearPendingIdle()
      if (this.#idleVerifyPending) this.#deferredIdleCandidate = candidate
      else this.#applySignal(candidate)
    }
    if (this.#pendingIdleMs <= 0 || this.#pendingIdleConfirmationsRequired <= 1) {
      commitOrDefer()
      return
    }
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
    if (confirmationsReady || elapsed >= this.#pendingIdleCapMs) commitOrDefer()
  }

  #clearPendingIdle(): void {
    const wasActive = this.#pendingIdleCandidate !== undefined
    this.#pendingIdleCandidate = undefined
    this.#pendingIdleStartedAt = 0
    this.#pendingIdleConfirmations = 0
    this.#pendingIdleRequireMinDuration = false
    if (wasActive) this.#onPendingIdleChange?.(false)
  }

  #scheduleSignalCandidate(candidate: TerminalAgentSignal): void {
    if (this.#disposed) return
    if (
      this.#pendingSignal !== undefined &&
      SIGNAL_SOURCE_PRIORITY[candidate.source] < SIGNAL_SOURCE_PRIORITY[this.#pendingSignal.source]
    ) {
      return
    }
    if (
      this.#pendingSignal === undefined &&
      this.#agentSignal.kind === candidate.kind &&
      this.#agentSignal.source === candidate.source &&
      this.#agentSignal.confidence === candidate.confidence &&
      this.#agentSignal.summary === candidate.summary
    ) {
      return
    }
    if (candidate.kind === 'working' || this.#debounceMs <= 0) {
      this.#clearDebounce()
      this.#applySignal(candidate)
      return
    }
    this.#pendingSignal = candidate
    this.#scheduleTimer('debounce', this.#debounceMs, () => {
      const next = this.#pendingSignal
      this.#pendingSignal = undefined
      if (next !== undefined) this.#applySignal(next)
    })
  }

  #applySignal(next: TerminalAgentSignal): void {
    if (this.#disposed) return
    const prevKind = this.#agentSignal.kind
    const prevUnread = this.#unreadAttention
    this.#agentSignal = next

    if (next.kind === 'working') {
      this.#hadActiveWork = true
      this.#clearSendGrace()
      this.#unreadAttention = false
    }
    const enteredWorking = next.kind === 'working' && prevKind !== 'working'
    const enteredNeedsAttention = next.kind === 'needs_attention' && prevKind !== 'needs_attention'
    const completedRealWorkToIdle =
      next.kind === 'idle_hint' && (prevKind === 'working' || (prevKind === 'unknown' && this.#hadActiveWork))
    if (enteredWorking || enteredNeedsAttention || completedRealWorkToIdle) {
      this.#lastActivityAt = next.updatedAt
    }
    if (this.#focusedClients === 0) {
      if (enteredNeedsAttention || completedRealWorkToIdle) this.#unreadAttention = true
    }
    if (next.kind === 'idle_hint') this.#hadActiveWork = false

    this.#emit(prevKind !== this.#agentSignal.kind || prevUnread !== this.#unreadAttention)
  }

  #clearDebounce(): void {
    this.#pendingSignal = undefined
    this.#clearTimer('debounce')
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
  title?: string
  subtitle?: string
  processState: TerminalProcessState
  signalKind: TerminalAgentSignalKind
  unreadAttention: boolean
  attachedClients: number
  exitCode?: number | null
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

function resolveSummaryStatusLight(item: TerminalSummarySourceItem): {
  statusTone: WorkspaceTabStatusTone | null
  statusLabel?: LocalizedText
} {
  if (item.processState === 'offline') return { statusTone: 'idle', statusLabel: SUMMARY_STATUS_LABELS.offline }
  if (item.processState === 'error') return { statusTone: 'failed', statusLabel: SUMMARY_STATUS_LABELS.error }
  if (item.processState === 'exited') {
    if (!item.unreadAttention) return { statusTone: null }
    const isErrorExit = item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0
    return { statusTone: isErrorExit ? 'failed' : 'done', statusLabel: SUMMARY_STATUS_LABELS.exited }
  }
  if (item.processState === 'starting') return { statusTone: 'working', statusLabel: SUMMARY_STATUS_LABELS.starting }
  if (item.signalKind === 'needs_attention') return { statusTone: 'blocked', statusLabel: SUMMARY_STATUS_LABELS.blocked }
  if (item.signalKind === 'working') return { statusTone: 'working', statusLabel: SUMMARY_STATUS_LABELS.working }
  if (item.unreadAttention) return { statusTone: 'done', statusLabel: SUMMARY_STATUS_LABELS.done }
  return { statusTone: null }
}

export function projectTerminalSummary(
  items: ReadonlyArray<TerminalSummarySourceItem>,
): TerminalSummaryDoc {
  let attentionCount = 0
  let hasError = false
  let hasNeedsAttention = false
  let hasWorking = false

  const terminals: TerminalSummaryEntry[] = items.map((item) => {
    const { statusTone, statusLabel } = resolveSummaryStatusLight(item)
    if (statusTone === 'failed') { hasError = true; attentionCount += 1 }
    else if (statusTone === 'blocked') { hasNeedsAttention = true; attentionCount += 1 }
    else if (statusTone === 'done') { attentionCount += 1 }
    else if (statusTone === 'working') { hasWorking = true }
    const trimmedTitle = item.title?.trim()
    const trimmedSubtitle = item.subtitle?.trim()
    return {
      id: item.id,
      ...(trimmedTitle !== undefined && trimmedTitle !== '' ? { title: trimmedTitle } : {}),
      ...(trimmedSubtitle !== undefined && trimmedSubtitle !== '' ? { subtitle: trimmedSubtitle } : {}),
      processState: item.processState,
      signalKind: item.signalKind,
      unreadAttention: item.unreadAttention,
      attachedClients: item.attachedClients,
      statusTone,
      ...(statusLabel !== undefined ? { statusLabel } : {}),
    }
  })

  const attentionTone: TerminalAttentionTone = hasError
    ? 'error'
    : hasNeedsAttention
      ? 'warn'
      : attentionCount > 0
        ? 'ok'
        : hasWorking
          ? 'accent'
          : 'neutral'

  return { attentionCount, attentionTone, hasWorking, terminals }
}

export function areTerminalSummariesEqual(a: TerminalSummaryDoc, b: TerminalSummaryDoc): boolean {
  if (
    a.attentionCount !== b.attentionCount ||
    a.attentionTone !== b.attentionTone ||
    a.hasWorking !== b.hasWorking ||
    a.terminals.length !== b.terminals.length
  ) {
    return false
  }
  return a.terminals.every((x, i) => {
    const y = b.terminals[i]!
    return (
      x.id === y.id &&
      x.title === y.title &&
      x.subtitle === y.subtitle &&
      x.processState === y.processState &&
      x.signalKind === y.signalKind &&
      x.unreadAttention === y.unreadAttention &&
      x.attachedClients === y.attachedClients &&
      x.statusTone === y.statusTone
    )
  })
}
