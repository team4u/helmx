/**
 * Pure-argv `tmux` command builders, control-mode input encoders, capability
 * probe script/parser, and Hook argv helper for `builtin:terminal`.
 */
import { HelmxError } from '@helmx/protocol'
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  DEFAULT_TMUX_HISTORY_LIMIT,
  LITERAL_CHUNK_MAX_BYTES,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  isAllowedNamedKey,
  type NodeTmuxCapabilities,
} from './contracts.js'

const OWNER_ID_PATTERN = /^[A-Za-z0-9_-]{4,48}$/
const SESSION_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const PANE_TARGET_PATTERN = /^(%\d+|[a-zA-Z0-9_-]{1,64})$/
const PROBE_BINARY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

function assertFileSafeIdentifier(value: string, pattern: RegExp, label: 'ownerId' | 'sessionName', min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || !pattern.test(value) || value.includes('__')) {
    throw new HelmxError(
      'validation_error',
      `Invalid terminal ${label} '${String(value)}': expected ${min}..${max} characters of [A-Za-z0-9_-] without '__' or Windows-forbidden file name characters (<>:"/\\|?* and control characters)`,
      400,
      { [label]: value },
    )
  }
  return value
}

export const assertValidOwnerId = (ownerId: string): string => assertFileSafeIdentifier(ownerId, OWNER_ID_PATTERN, 'ownerId', 4, 48)
export const assertValidSessionName = (sessionName: string): string => assertFileSafeIdentifier(sessionName, SESSION_NAME_PATTERN, 'sessionName', 1, 64)
export function assertValidPaneTarget(target: string): string {
  if (!PANE_TARGET_PATTERN.test(target)) throw new HelmxError('validation_error', `Invalid tmux pane/session target '${target}'`, 400, { target })
  return target
}

export const tmuxSocketName = (ownerId: string): string => `helmx-${assertValidOwnerId(ownerId)}`
export const tmuxBaseArgs = (ownerId: string): string[] => ['-L', tmuxSocketName(ownerId), '-f', '/dev/null']

const clampDim = (v: number | undefined, min: number, max: number, fb: number): number =>
  Number.isFinite(v ?? fb) ? Math.max(min, Math.min(max, Math.floor(v ?? fb))) : fb
export const clampCols = (cols: number | undefined): number => clampDim(cols, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS, DEFAULT_TERMINAL_COLS)
export const clampRows = (rows: number | undefined): number => clampDim(rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS, DEFAULT_TERMINAL_ROWS)

export function appendEnvArgs(argv: string[], env?: Record<string, string>): void {
  if (!env) return
  for (const [k, v] of Object.entries(env)) argv.push('-e', `${k}=${v}`)
}

export function appendCommandArgs(argv: string[], command?: string, args?: readonly string[]): void {
  if (command && command.length > 0) {
    argv.push('--', command)
    if (args?.length) argv.push(...args)
  }
}

export interface BuildNewSessionInput {
  ownerId: string; sessionName: string; cwd: string; cols?: number; rows?: number
  env?: Record<string, string>; command?: string; args?: readonly string[]
}

export function buildNewSessionArgs(input: BuildNewSessionInput): string[] {
  const argv: string[] = [
    ...tmuxBaseArgs(input.ownerId),
    'start-server', ';',
    'set-option', '-gw', 'remain-on-exit', 'on', ';',
    'set-option', '-g', 'history-limit', String(DEFAULT_TMUX_HISTORY_LIMIT), ';',
    'new-session', '-d', '-s', assertValidSessionName(input.sessionName),
    '-c', input.cwd, '-x', String(clampCols(input.cols)), '-y', String(clampRows(input.rows)),
  ]
  appendEnvArgs(argv, input.env)
  argv.push('-P', '-F', '#{pane_id}')
  appendCommandArgs(argv, input.command, input.args)
  return argv
}

export const LIST_SESSIONS_FORMAT =
  '#{session_name}\t#{pane_id}\t#{@helmx_owner}\t#{@helmx_term_id}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_current_command}\t#{pane_title}'

export interface ListedTmuxSession {
  sessionName: string; paneId: string; ownerId: string; terminalId: string
  paneDead: boolean; exitCode: number | null; foregroundCommand: string; paneTitle: string
}

const parseExitCode = (raw: string | undefined): number | null =>
  raw && raw.length > 0 && Number.isFinite(Number(raw)) ? Number(raw) : null

export function parseListSessionsOutput(stdout: string): ListedTmuxSession[] {
  const items: ListedTmuxSession[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    const p = rawLine.split('\t')
    if (p.length < 8) continue
    items.push({
      sessionName: p[0]!, paneId: p[1]!, ownerId: p[2]!, terminalId: p[3]!,
      paneDead: p[4] === '1', exitCode: parseExitCode(p[5]), foregroundCommand: p[6]!, paneTitle: p.slice(7).join('\t'),
    })
  }
  return items
}

export function buildHookStateSetArgs(input: {
  socketName: string; paneId?: string; kind: 'working' | 'needs_attention' | 'idle_hint'; summary?: string
}): string[] {
  if (!/^helmx-[a-zA-Z0-9_-]{4,48}$/.test(input.socketName)) {
    throw new HelmxError('validation_error', `Invalid tmux socket name '${input.socketName}'`, 400)
  }
  const cleanSummary = input.summary ? input.summary.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 160) : ''
  const argv = ['-L', input.socketName, 'set-option', '-p']
  if (input.paneId) argv.push('-t', assertValidPaneTarget(input.paneId))
  argv.push('@helmx_state', cleanSummary ? `${input.kind}:${cleanSummary}` : input.kind)
  return argv
}

// Control-mode (stdin) command builders
export function formatTmuxControlArg(arg: string): string {
  if (arg.length === 0) return '""'
  if (/^[A-Za-z0-9_./:@%+-]+$/.test(arg)) return arg
  return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$')}"`
}

interface ByteUnit { start: number; length: number; control: boolean }

function vtSequenceLength(bytes: Uint8Array, index: number): number {
  const intro = bytes[index + 1]
  if (intro === undefined) return 1
  const from = index + 2
  if (intro === 0x5b) {
    for (let i = from; i < bytes.length; i += 1) if (bytes[i]! >= 0x40 && bytes[i]! <= 0x7e) return i - index + 1
    return bytes.length - index
  }
  if (intro === 0x4f) return Math.min(3, bytes.length - index)
  if (intro === 0x5d || intro === 0x50 || intro === 0x58 || intro === 0x5e || intro === 0x5f) {
    for (let i = from; i < bytes.length; i += 1) {
      if (bytes[i] === 0x07) return i - index + 1
      if (bytes[i] === 0x1b && bytes[i + 1] === 0x5c) return i - index + 2
    }
    return bytes.length - index
  }
  return Math.min(2, bytes.length - index)
}

function tokenizeUnits(bytes: Uint8Array): ByteUnit[] {
  const units: ByteUnit[] = []
  for (let i = 0; i < bytes.length; ) {
    const first = bytes[i]!
    let length: number
    if (first === 0x1b) {
      length = vtSequenceLength(bytes, i)
    } else {
      const expected = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1
      length = 1
      while (length < expected && bytes[i + length] !== undefined && (bytes[i + length]! & 0xc0) === 0x80) length += 1
    }
    units.push({ start: i, length, control: first === 0x1b || first < 0x20 || first === 0x7f })
    i += length
  }
  return units
}

function groupUnits(bytes: Uint8Array, limit: number, splitOnControl: boolean): Array<{ slice: Uint8Array; control: boolean }> {
  const out: Array<{ slice: Uint8Array; control: boolean }> = []
  let start = -1
  let end = -1
  let ctrl = false
  const flush = () => { if (start !== -1) out.push({ slice: bytes.subarray(start, end), control: ctrl }); start = -1; end = -1 }
  for (const u of tokenizeUnits(bytes)) {
    if (start !== -1 && (!splitOnControl || u.control === ctrl) && u.start + u.length - start <= limit) {
      end = u.start + u.length
      continue
    }
    flush()
    start = u.start; end = u.start + u.length; ctrl = u.control
  }
  flush()
  return out
}

export function splitLiteralChunks(input: Uint8Array | string, maxChunkBytes = LITERAL_CHUNK_MAX_BYTES): Uint8Array[] {
  const bytes = typeof input === 'string' ? utf8Encoder.encode(input) : input
  const limit = Math.max(16, Math.min(LITERAL_CHUNK_MAX_BYTES, Math.floor(maxChunkBytes)))
  return groupUnits(bytes, limit, false).map((g) => g.slice)
}

const bytesToHexArgs = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ')

export function buildControlSendLiteralCommands(
  paneTarget: string,
  input: Uint8Array | string,
  supportsSendKeysHexUtf8: boolean,
  maxChunkBytes = LITERAL_CHUNK_MAX_BYTES,
): string[] {
  const target = assertValidPaneTarget(paneTarget)
  const bytes = typeof input === 'string' ? utf8Encoder.encode(input) : input
  if (bytes.length === 0) return []
  const limit = Math.max(16, Math.min(LITERAL_CHUNK_MAX_BYTES, Math.floor(maxChunkBytes)))
  if (supportsSendKeysHexUtf8) {
    return groupUnits(bytes, limit, false).map((g) => `send-keys -t ${target} -H ${bytesToHexArgs(g.slice)}`)
  }
  return groupUnits(bytes, limit, true).map((g) =>
    g.control
      ? `send-keys -t ${target} -H ${bytesToHexArgs(g.slice)}`
      : `send-keys -t ${target} -l -- ${formatTmuxControlArg(utf8Decoder.decode(g.slice))}`,
  )
}

export function buildControlSendNamedKeyCommand(paneTarget: string, key: string): string {
  const target = assertValidPaneTarget(paneTarget)
  if (!isAllowedNamedKey(key)) throw new HelmxError('validation_error', `Key '${key}' is not in the allowed named-key allowlist`, 400, { key })
  return `send-keys -t ${target} ${key}`
}

export function sanitizeBracketedPasteText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x9b]/g, '')
}
export const wrapBracketedPaste = (text: string): string => `\x1b[200~${sanitizeBracketedPasteText(text)}\x1b[201~`

export function buildControlCapturePaneCommand(paneTarget: string, options?: { ansi?: boolean; startLine?: number | '-'; endLine?: number | '-' }): string {
  const parts = ['capture-pane', '-p']
  if (options?.ansi) parts.push('-e')
  if (options?.startLine !== undefined) parts.push('-S', options.startLine === '-' ? '-' : String(Math.floor(options.startLine)))
  if (options?.endLine !== undefined) parts.push('-E', options.endLine === '-' ? '-' : String(Math.floor(options.endLine)))
  parts.push('-t', assertValidPaneTarget(paneTarget))
  return parts.join(' ')
}

export const HYDRATION_QUERY_FORMAT =
  '#{pane_id}\t#{alternate_on}\t#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{pane_width}\t#{pane_height}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_current_command}\t#{pane_title}\t#{@helmx_state}\t#{pane_pid}'

export interface PaneHydrationMetadata {
  paneId: string; alternateOn: boolean; cursorX: number; cursorY: number; cursorVisible: boolean
  cols: number; rows: number; paneDead: boolean; exitCode: number | null
  foregroundCommand: string; paneTitle: string; hookStateRaw: string; panePid?: number
}

export function parseHydrationQueryOutput(line: string): PaneHydrationMetadata | undefined {
  const p = line.split('\t')
  if (p.length < 12) return undefined
  const cols = Number(p[5])
  const rows = Number(p[6])
  const cx = Number(p[2])
  const cy = Number(p[3])
  let hookStateRaw: string
  let panePid: number | undefined
  if (p.length >= 13 && /^\d+$/.test((p[p.length - 1] ?? '').trim())) {
    const pid = Number(p[p.length - 1]!.trim())
    if (Number.isSafeInteger(pid) && pid > 0) panePid = pid
    hookStateRaw = p.slice(11, -1).join('\t')
  } else {
    hookStateRaw = p.slice(11).join('\t')
  }
  return {
    paneId: p[0] ?? '', alternateOn: p[1] === '1',
    cursorX: Number.isFinite(cx) ? Math.max(0, Math.floor(cx)) : 0,
    cursorY: Number.isFinite(cy) ? Math.max(0, Math.floor(cy)) : 0,
    cursorVisible: p[4] !== '0',
    cols: Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : DEFAULT_TERMINAL_COLS,
    rows: Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : DEFAULT_TERMINAL_ROWS,
    paneDead: p[7] === '1', exitCode: parseExitCode(p[8]),
    foregroundCommand: p[9] ?? '', paneTitle: p[10] ?? '', hookStateRaw,
    ...(panePid !== undefined ? { panePid } : {}),
  }
}

export const SUBSCRIPTION_METADATA_FORMAT = '#{pane_current_command}\t#{pane_title}\t#{pane_dead}\t#{pane_dead_status}\t#{@helmx_state}'

export function buildControlSubscriptionCommand(name: string, paneTarget: string): string {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name)) throw new HelmxError('validation_error', `Invalid tmux subscription name '${name}'`, 400)
  return `refresh-client -B ${formatTmuxControlArg(`${name}:${assertValidPaneTarget(paneTarget)}:${SUBSCRIPTION_METADATA_FORMAT}`)}`
}

export interface PaneSubscriptionMetadata {
  foregroundCommand: string; paneTitle: string; paneDead: boolean; exitCode: number | null; hookStateRaw: string
}

export function parseSubscriptionMetadata(value: string): PaneSubscriptionMetadata | undefined {
  const p = value.split('\t')
  if (p.length < 5) return undefined
  return { foregroundCommand: p[0] ?? '', paneTitle: p[1] ?? '', paneDead: p[2] === '1', exitCode: parseExitCode(p[3]), hookStateRaw: p.slice(4).join('\t') }
}

export const buildControlContinuePaneCommand = (paneTarget: string): string => `refresh-client -A ${assertValidPaneTarget(paneTarget)}:continue`

// Node tmux capability & binary probe
export interface ParsedTmuxVersion { major: number; minor: number; raw: string }

export function parseTmuxVersion(rawOutput: string): ParsedTmuxVersion | undefined {
  const trimmed = rawOutput.trim()
  const m = trimmed.match(/tmux\s+(?:next-)?(\d+)\.(\d+)/i)
  if (!m) return undefined
  const major = Number(m[1])
  const minor = Number(m[2])
  return Number.isSafeInteger(major) && Number.isSafeInteger(minor) ? { major, minor, raw: trimmed } : undefined
}

export const isTmuxVersionAtLeast = (v: ParsedTmuxVersion | undefined, major: number, minor: number): boolean =>
  v !== undefined && (v.major > major || (v.major === major && v.minor >= minor))

const POSIX_PROBE_SCRIPT = [
  'if command -v tmux >/dev/null 2>&1; then',
  '  echo "TMUX_FOUND=1"',
  '  TMUX_VER=$(tmux -V 2>/dev/null || true)',
  '  echo "TMUX_VERSION=$TMUX_VER"',
  '  PROBE_SOCK="helmx-probe-$$"',
  '  CMDS=$(tmux -L "$PROBE_SOCK" -f /dev/null list-commands 2>/dev/null || true)',
  '  tmux -L "$PROBE_SOCK" kill-server >/dev/null 2>&1 || true',
  '  rm -f "${TMUX_TMPDIR:-/tmp}/tmux-$(id -u)/$PROBE_SOCK" 2>/dev/null || true',
  '  case "$CMDS" in *refresh-client*-B*) echo "CAP_SUBSCRIPTION=1" ;; *) echo "CAP_SUBSCRIPTION=0" ;; esac',
  '  case "$CMDS" in *refresh-client*-A*) echo "CAP_PAUSE_AFTER=1" ;; *) echo "CAP_PAUSE_AFTER=0" ;; esac',
  '  case "$CMDS" in *send-keys*-H*) echo "CAP_SEND_KEYS_HEX=1" ;; *) echo "CAP_SEND_KEYS_HEX=0" ;; esac',
  'else echo "TMUX_FOUND=0"; fi',
  'for bin in "$@"; do if command -v "$bin" >/dev/null 2>&1; then echo "BIN:$bin=1"; else echo "BIN:$bin=0"; fi; done',
].join('\n')

export function buildProbeCommandArgs(probeBinaries: readonly string[]): { command: string; args: string[] } {
  const seen = new Set<string>()
  const safe: string[] = []
  for (const bin of probeBinaries) {
    const t = bin.trim()
    if (PROBE_BINARY_PATTERN.test(t) && !seen.has(t)) { seen.add(t); safe.push(t) }
  }
  return { command: '/bin/sh', args: ['-c', POSIX_PROBE_SCRIPT, '--', ...safe] }
}

export function makeUnavailableCapabilities(params: {
  platform: string; backend?: 'tmux' | 'psmux'; status: 'missing' | 'incompatible' | 'error'; supported: boolean
  installedBinaries: Record<string, boolean>; probedAt: number; errorCode: string; errorMessage: string
  version?: string; installHint?: string
}): NodeTmuxCapabilities {
  return {
    platform: params.platform, supported: params.supported, backend: params.backend ?? 'tmux', status: params.status,
    available: false,
    ...(params.version !== undefined ? { version: params.version } : {}),
    ...(params.installHint !== undefined ? { installHint: params.installHint } : {}),
    supportsControlMode: false, supportsExtendedKeys: false, supportsAllowPassthrough: false,
    supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: false,
    installedBinaries: params.installedBinaries, probedAt: params.probedAt,
    errorCode: params.errorCode, errorMessage: params.errorMessage,
  }
}

export const hasProbeOutputMarker = (stdout: string): boolean =>
  stdout.split(/\r?\n/).some((line) => line === 'TMUX_FOUND=1' || line === 'TMUX_FOUND=0')

export function parseProbeOutput(stdout: string, platform: string, probedAt = Date.now()): NodeTmuxCapabilities {
  let tmuxFound = false, tmuxVersionRaw = '', capSub = false, capPause = false, capHex = false
  const installedBinaries: Record<string, boolean> = {}
  for (const line of stdout.split(/\r?\n/)) {
    if (line === 'TMUX_FOUND=1') tmuxFound = true
    else if (line.startsWith('TMUX_VERSION=')) tmuxVersionRaw = line.slice(13).trim()
    else if (line === 'CAP_SUBSCRIPTION=1') capSub = true
    else if (line === 'CAP_PAUSE_AFTER=1') capPause = true
    else if (line === 'CAP_SEND_KEYS_HEX=1') capHex = true
    else if (line.startsWith('BIN:')) {
      const rest = line.slice(4)
      const eq = rest.lastIndexOf('=')
      if (eq > 0) installedBinaries[rest.slice(0, eq)] = rest.slice(eq + 1) === '1'
    }
  }
  const v = parseTmuxVersion(tmuxVersionRaw)
  if (!tmuxFound) {
    return makeUnavailableCapabilities({
      platform, backend: 'tmux', status: 'missing', supported: true, installedBinaries, probedAt,
      errorCode: 'terminal_tmux_unavailable',
      errorMessage: 'tmux (>= 3.0) was not found on PATH. Install tmux (e.g. `apt install tmux` or `brew install tmux`) on the target node.',
    })
  }
  if (!isTmuxVersionAtLeast(v, 3, 0)) {
    return makeUnavailableCapabilities({
      platform, backend: 'tmux', status: 'incompatible', supported: true, installedBinaries, probedAt,
      errorCode: 'terminal_tmux_unavailable',
      errorMessage: `Detected '${tmuxVersionRaw || 'unknown'}', but builtin:terminal requires tmux >= 3.0.`,
      version: v?.raw ?? (tmuxVersionRaw || undefined),
    })
  }
  return {
    platform, supported: true, backend: 'tmux', status: 'ready', available: true, version: v!.raw,
    supportsControlMode: true,
    supportsExtendedKeys: isTmuxVersionAtLeast(v, 3, 2),
    supportsAllowPassthrough: isTmuxVersionAtLeast(v, 3, 3),
    supportsSubscription: capSub && isTmuxVersionAtLeast(v, 3, 2),
    supportsPauseAfter: capPause && isTmuxVersionAtLeast(v, 3, 2),
    supportsSendKeysHexUtf8: capHex && isTmuxVersionAtLeast(v, 3, 2),
    installedBinaries, probedAt,
  }
}
