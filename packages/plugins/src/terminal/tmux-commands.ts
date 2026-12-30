/**
 * Pure-argv `tmux` command builders, control-mode input encoders, capability
 * probe script/parser, and Hook argv helper for `builtin:terminal`.
 */
import { HelmxError } from '@helmx/protocol'
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  LITERAL_CHUNK_MAX_BYTES,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  isAllowedNamedKey,
  type NodeTmuxCapabilities,
} from './contracts.js'
import { probeBinaryNames } from './terminal-values.js'
export { sanitizeBracketedPasteText, wrapBracketedPaste } from './terminal-input.js'

const OWNER_ID_PATTERN = /^[A-Za-z0-9_-]{4,48}$/
const SESSION_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const PANE_TARGET_PATTERN = /^(%\d+|[a-zA-Z0-9_-]{1,64})$/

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


const clampDim = (v: number | undefined, min: number, max: number, fb: number): number =>
  Number.isFinite(v ?? fb) ? Math.max(min, Math.min(max, Math.floor(v ?? fb))) : fb
export const clampCols = (cols: number | undefined): number => clampDim(cols, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS, DEFAULT_TERMINAL_COLS)
export const clampRows = (rows: number | undefined): number => clampDim(rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS, DEFAULT_TERMINAL_ROWS)

// psmux trims trailing tabs. Keep empty status fields inside the record and reject truncated rows.
const LIST_END = 'END'
export const LIST_SESSIONS_FORMAT =
  `#{session_name}\t#{session_id}\t#{@helmx_owner}\t#{@helmx_term_id}\t#{pane_dead}\t#{pane_dead_status}\t${LIST_END}`

export interface ListedTmuxSession {
  sessionName: string; sessionId: string; ownerId: string; terminalId: string
  paneDead: boolean; exitCode: number | null
}

const parseExitCode = (raw: string | undefined): number | null =>
  raw && raw.length > 0 && Number.isFinite(Number(raw)) ? Number(raw) : null

export function parseListSessionsOutput(stdout: string): Map<string, ListedTmuxSession> | undefined {
  const byName = new Map<string, ListedTmuxSession>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    const fields = rawLine.split('\t')
    const [sessionName, sessionId, ownerId, terminalId, dead, status, end] = fields
    if (fields.length !== 7 || end !== LIST_END || !sessionName || byName.has(sessionName)) return
    byName.set(sessionName, {
      sessionName, sessionId: sessionId!, ownerId: ownerId!, terminalId: terminalId!, paneDead: dead === '1', exitCode: parseExitCode(status),
    })
  }
  return byName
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

// Scan complete VT sequences and UTF-8 code points once, without a per-byte token array.
function mapLiteralChunks<T>(
  input: Uint8Array | string, maxChunkBytes: number, splitOnControl: boolean,
  emit: (chunk: Uint8Array, control: boolean) => T,
): T[] {
  const bytes = typeof input === 'string' ? utf8Encoder.encode(input) : input
  const limit = Number.isNaN(maxChunkBytes) ? 0 : Math.max(16, Math.min(LITERAL_CHUNK_MAX_BYTES, Math.floor(maxChunkBytes)))
  const out: T[] = []
  let start = 0
  let control = false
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
    const nextControl = first === 0x1b || first < 0x20 || first === 0x7f
    if (i > start && (i + length - start > limit || (splitOnControl && nextControl !== control))) {
      out.push(emit(bytes.subarray(start, i), control))
      start = i
    }
    control = nextControl
    i += length
  }
  if (start < bytes.length) out.push(emit(bytes.subarray(start), control))
  return out
}

export function splitLiteralChunks(input: Uint8Array | string, maxChunkBytes = LITERAL_CHUNK_MAX_BYTES): Uint8Array[] {
  return mapLiteralChunks(input, maxChunkBytes, false, (chunk) => chunk)
}

const hex = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'))

export function buildControlSendLiteralCommands(
  paneTarget: string,
  input: Uint8Array | string,
  supportsSendKeysHexUtf8: boolean,
  maxChunkBytes = LITERAL_CHUNK_MAX_BYTES,
): string[] {
  const target = assertValidPaneTarget(paneTarget)
  return mapLiteralChunks(input, maxChunkBytes, !supportsSendKeysHexUtf8, (chunk, control) =>
    supportsSendKeysHexUtf8 || control
      ? `send-keys -t ${target} -H ${Array.from(chunk, (b) => hex[b]).join(' ')}`
      : `send-keys -t ${target} -l -- ${formatTmuxControlArg(utf8Decoder.decode(chunk))}`,
  )
}

export function buildControlSendNamedKeyCommand(paneTarget: string, key: string): string {
  const target = assertValidPaneTarget(paneTarget)
  if (!isAllowedNamedKey(key)) throw new HelmxError('validation_error', `Key '${key}' is not in the allowed named-key allowlist`, 400, { key })
  return `send-keys -t ${target} ${key}`
}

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
  // list-commands exits without a session. Only unlink the socket in our private directory.
  '  PROBE_DIR=$(mktemp -d "${TMUX_TMPDIR:-${TMPDIR:-/tmp}}/hx.XXXXXXXX") || exit 1',
  '  trap \'rm -f "$PROBE_DIR/socket"; rmdir "$PROBE_DIR"\' EXIT',
  '  CMDS=$(tmux -S "$PROBE_DIR/socket" -f /dev/null list-commands 2>/dev/null || true)',
  '  case "$CMDS" in *refresh-client*-B*) echo "CAP_SUBSCRIPTION=1" ;; *) echo "CAP_SUBSCRIPTION=0" ;; esac',
  '  case "$CMDS" in *refresh-client*-A*) echo "CAP_PAUSE_AFTER=1" ;; *) echo "CAP_PAUSE_AFTER=0" ;; esac',
  '  case "$CMDS" in *send-keys*-H*) echo "CAP_SEND_KEYS_HEX=1" ;; *) echo "CAP_SEND_KEYS_HEX=0" ;; esac',
  'else echo "TMUX_FOUND=0"; fi',
  'for bin in "$@"; do if command -v "$bin" >/dev/null 2>&1; then echo "BIN:$bin=1"; else echo "BIN:$bin=0"; fi; done',
].join('\n')

export function buildProbeCommandArgs(probeBinaries: readonly string[]): { command: string; args: string[] } {
  const safe = probeBinaryNames(probeBinaries)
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
