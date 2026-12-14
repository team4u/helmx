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

const OWNER_ID_MIN_LENGTH = 4
const OWNER_ID_MAX_LENGTH = 48
const SESSION_NAME_MAX_LENGTH = 64
const OWNER_ID_PATTERN = /^[A-Za-z0-9_-]{4,48}$/
const SESSION_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const PANE_TARGET_PATTERN = /^(%\d+|[a-zA-Z0-9_-]{1,64})$/
const PROBE_BINARY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

function assertPattern(value: string, pattern: RegExp, message: string, details: Record<string, unknown>): string {
  if (!pattern.test(value)) throw new HelmxError('validation_error', message, 400, details)
  return value
}

/**
 * Identifiers end up in `-L` namespaces and in psmux's `<namespace>__<session>.port` registry file, so
 * besides the charset they must never contain `__` nor any Windows-forbidden file name character.
 */
function assertFileSafeIdentifier(
  value: string,
  pattern: RegExp,
  label: 'ownerId' | 'sessionName',
  minLength: number,
  maxLength: number,
): string {
  if (
    typeof value !== 'string' ||
    value.length < minLength ||
    value.length > maxLength ||
    !pattern.test(value) ||
    value.includes('__')
  ) {
    throw new HelmxError(
      'validation_error',
      `Invalid terminal ${label} '${String(value)}': expected ${minLength}..${maxLength} characters of `
        + "[A-Za-z0-9_-] without '__' or Windows-forbidden file name characters (<>:\"/\\|?* and control characters)",
      400,
      { [label]: value },
    )
  }
  return value
}

export function assertValidOwnerId(ownerId: string): string {
  return assertFileSafeIdentifier(ownerId, OWNER_ID_PATTERN, 'ownerId', OWNER_ID_MIN_LENGTH, OWNER_ID_MAX_LENGTH)
}

export function assertValidSessionName(sessionName: string): string {
  return assertFileSafeIdentifier(sessionName, SESSION_NAME_PATTERN, 'sessionName', 1, SESSION_NAME_MAX_LENGTH)
}

export function assertValidPaneTarget(target: string): string {
  return assertPattern(target, PANE_TARGET_PATTERN, `Invalid tmux pane/session target '${target}'`, { target })
}

export function tmuxSocketName(ownerId: string): string {
  return `helmx-${assertValidOwnerId(ownerId)}`
}

export function tmuxBaseArgs(ownerId: string): string[] {
  return ['-L', tmuxSocketName(ownerId), '-f', '/dev/null']
}

function clampDim(value: number | undefined, min: number, max: number, fallback: number): number {
  const v = value ?? fallback
  return Number.isFinite(v) ? Math.max(min, Math.min(max, Math.floor(v))) : fallback
}

export function clampCols(cols: number | undefined): number {
  return clampDim(cols, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS, DEFAULT_TERMINAL_COLS)
}

export function clampRows(rows: number | undefined): number {
  return clampDim(rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS, DEFAULT_TERMINAL_ROWS)
}

function appendEnvArgs(argv: string[], env?: Record<string, string>): void {
  if (env === undefined) return
  for (const [key, value] of Object.entries(env)) argv.push('-e', `${key}=${value}`)
}

function appendCommandArgs(argv: string[], command?: string, args?: readonly string[]): void {
  if (command !== undefined && command.length > 0) {
    argv.push('--', command)
    if (args !== undefined && args.length > 0) argv.push(...args)
  }
}

export interface BuildNewSessionInput {
  ownerId: string
  sessionName: string
  cwd: string
  cols?: number
  rows?: number
  env?: Record<string, string>
  command?: string
  args?: readonly string[]
}

export function buildNewSessionArgs(input: BuildNewSessionInput): string[] {
  const sessionName = assertValidSessionName(input.sessionName)
  const argv: string[] = [
    ...tmuxBaseArgs(input.ownerId),
    'start-server', ';',
    'set-option', '-gw', 'remain-on-exit', 'on', ';',
    'set-option', '-g', 'history-limit', String(DEFAULT_TMUX_HISTORY_LIMIT), ';',
    'new-session', '-d', '-s', sessionName,
    '-c', input.cwd,
    '-x', String(clampCols(input.cols)),
    '-y', String(clampRows(input.rows)),
  ]
  appendEnvArgs(argv, input.env)
  argv.push('-P', '-F', '#{pane_id}')
  appendCommandArgs(argv, input.command, input.args)
  return argv
}

export interface BuildRespawnPaneInput {
  ownerId: string
  target: string
  cwd: string
  env?: Record<string, string>
  command?: string
  args?: readonly string[]
}

export function buildRespawnPaneArgs(input: BuildRespawnPaneInput): string[] {
  const argv: string[] = [
    ...tmuxBaseArgs(input.ownerId),
    'respawn-pane', '-k', '-t', assertValidPaneTarget(input.target), '-c', input.cwd,
  ]
  appendEnvArgs(argv, input.env)
  appendCommandArgs(argv, input.command, input.args)
  return argv
}

export function buildSetOptionArgs(
  ownerId: string,
  target: string,
  option: string,
  value: string,
  scope: 'session' | 'window' | 'pane' = 'session',
): string[] {
  const scopeFlag = scope === 'pane' ? ['-p'] : scope === 'window' ? ['-w'] : []
  return [...tmuxBaseArgs(ownerId), 'set-option', ...scopeFlag, '-t', assertValidPaneTarget(target), option, value]
}

export function buildAttachControlArgs(
  ownerId: string,
  sessionName: string,
  options?: { pauseAfterSec?: number },
): string[] {
  const argv = [...tmuxBaseArgs(ownerId), '-C', 'attach-session', '-t', assertValidSessionName(sessionName)]
  if (options?.pauseAfterSec !== undefined && options.pauseAfterSec > 0) {
    argv.push('-f', `pause-after=${Math.floor(options.pauseAfterSec)}`)
  }
  return argv
}

export function buildKillSessionArgs(ownerId: string, sessionName: string): string[] {
  return [...tmuxBaseArgs(ownerId), 'kill-session', '-t', assertValidSessionName(sessionName)]
}

export const LIST_SESSIONS_FORMAT =
  '#{session_name}\t#{pane_id}\t#{@helmx_owner}\t#{@helmx_term_id}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_current_command}\t#{pane_title}'

export function buildListSessionsArgs(ownerId: string): string[] {
  return [...tmuxBaseArgs(ownerId), 'list-sessions', '-F', LIST_SESSIONS_FORMAT]
}

export interface ListedTmuxSession {
  sessionName: string
  paneId: string
  ownerId: string
  terminalId: string
  paneDead: boolean
  exitCode: number | null
  foregroundCommand: string
  paneTitle: string
}

function parseExitCode(raw: string | undefined): number | null {
  if (!raw || raw.length === 0) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

export function parseListSessionsOutput(stdout: string): ListedTmuxSession[] {
  const items: ListedTmuxSession[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length === 0) continue
    const parts = rawLine.split('\t')
    if (parts.length < 8) continue
    items.push({
      sessionName: parts[0]!,
      paneId: parts[1]!,
      ownerId: parts[2]!,
      terminalId: parts[3]!,
      paneDead: parts[4] === '1',
      exitCode: parseExitCode(parts[5]),
      foregroundCommand: parts[6]!,
      paneTitle: parts.slice(7).join('\t'),
    })
  }
  return items
}

export function buildHookStateSetArgs(input: {
  socketName: string
  paneId?: string
  kind: 'working' | 'needs_attention' | 'idle_hint'
  summary?: string
}): string[] {
  if (!/^helmx-[a-zA-Z0-9_-]{4,48}$/.test(input.socketName)) {
    throw new HelmxError('validation_error', `Invalid tmux socket name '${input.socketName}'`, 400)
  }
  const cleanSummary =
    input.summary !== undefined
      ? input.summary.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 160)
      : ''
  const payload = cleanSummary.length > 0 ? `${input.kind}:${cleanSummary}` : input.kind
  const argv = ['-L', input.socketName, 'set-option', '-p']
  if (input.paneId !== undefined && input.paneId.length > 0) argv.push('-t', assertValidPaneTarget(input.paneId))
  argv.push('@helmx_state', payload)
  return argv
}

// ---------------------------------------------------------------------------
// Control-mode (stdin) command builders
// ---------------------------------------------------------------------------

export function formatTmuxControlArg(arg: string): string {
  if (arg.length === 0) return '""'
  if (/^[A-Za-z0-9_./:@%+-]+$/.test(arg)) return arg
  return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$')}"`
}

const BYTE_ESC = 0x1b
const BYTE_BEL = 0x07
const BYTE_BACKSLASH = 0x5c

interface ByteUnit {
  start: number
  length: number
  /** VT sequences and C0 / DEL control bytes are sent as hex; everything else is printable text. */
  control: boolean
}

function isContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80
}

/** Length of the VT sequence starting at a lone `ESC`, or 0 when the byte is not `ESC`. */
function vtSequenceLength(bytes: Uint8Array, index: number): number {
  const introducer = bytes[index + 1]
  if (introducer === undefined) return 1
  const from = index + 2
  switch (introducer) {
    // CSI: parameter / intermediate bytes 0x20..0x3f, final byte 0x40..0x7e.
    case 0x5b: {
      for (let i = from; i < bytes.length; i += 1) {
        const b = bytes[i]!
        if (b >= 0x40 && b <= 0x7e) return i - index + 1
      }
      return bytes.length - index
    }
    // SS3: `ESC O <ch>`.
    case 0x4f:
      return Math.min(3, bytes.length - index)
    // OSC / DCS / SOS / PM / APC: terminated by BEL or ST (`ESC \`).
    case 0x5d:
    case 0x50:
    case 0x58:
    case 0x5e:
    case 0x5f: {
      for (let i = from; i < bytes.length; i += 1) {
        if (bytes[i] === BYTE_BEL) return i - index + 1
        if (bytes[i] === BYTE_ESC && bytes[i + 1] === BYTE_BACKSLASH) return i - index + 2
      }
      return bytes.length - index
    }
    default:
      return Math.min(2, bytes.length - index)
  }
}

function utf8CodePointLength(bytes: Uint8Array, index: number): number {
  const lead = bytes[index]!
  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
  let length = 1
  while (length < expected && isContinuationByte(bytes[index + length])) length += 1
  return length
}

/** Split `bytes` into atomic units: UTF-8 code points, VT sequences, or single control bytes. */
function tokenizeUnits(bytes: Uint8Array): ByteUnit[] {
  const units: ByteUnit[] = []
  let index = 0
  while (index < bytes.length) {
    const first = bytes[index]!
    const length = first === BYTE_ESC ? vtSequenceLength(bytes, index) : utf8CodePointLength(bytes, index)
    units.push({ start: index, length, control: first === BYTE_ESC || first < 0x20 || first === 0x7f })
    index += length
  }
  return units
}

/**
 * Split `input` into chunks of at most `maxChunkBytes` without ever cutting a multi-byte UTF-8 code
 * point or a complete CSI / SS3 / OSC sequence in half. A single sequence longer than `maxChunkBytes`
 * is kept whole instead of being emitted as a broken fragment.
 */
export function splitLiteralChunks(input: Uint8Array | string, maxChunkBytes = LITERAL_CHUNK_MAX_BYTES): Uint8Array[] {
  const bytes = typeof input === 'string' ? utf8Encoder.encode(input) : input
  const limit = Math.max(16, Math.min(LITERAL_CHUNK_MAX_BYTES, Math.floor(maxChunkBytes)))
  const units = tokenizeUnits(bytes)
  const chunks: Uint8Array[] = []
  let start = -1
  let end = -1
  const flush = (): void => {
    if (start !== -1) chunks.push(bytes.subarray(start, end))
    start = -1
    end = -1
  }
  for (const unit of units) {
    if (start !== -1 && unit.start + unit.length - start <= limit) {
      end = unit.start + unit.length
      continue
    }
    flush()
    start = unit.start
    end = unit.start + unit.length
  }
  flush()
  return chunks
}

function bytesToHexArgs(bytes: Uint8Array): string {
  const parts = new Array<string>(bytes.length)
  for (let i = 0; i < bytes.length; i += 1) parts[i] = bytes[i]!.toString(16).padStart(2, '0')
  return parts.join(' ')
}

/**
 * Control-mode literal input. Chunks come from the UTF-8 / VT aware splitter. With `send-keys -H`
 * support every chunk is hex-encoded (the control stdin stays pure ASCII). Without it, printable runs
 * are sent with `-l --` as quoted text while VT sequences and control bytes still go through `-H`, so a
 * key sequence is never split into an `Esc` followed by stray characters.
 */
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
    return splitLiteralChunks(bytes, limit).map((chunk) => `send-keys -t ${target} -H ${bytesToHexArgs(chunk)}`)
  }

  const commands: string[] = []
  let runStart = -1
  let runEnd = -1
  let runControl = false
  const flush = (): void => {
    if (runStart === -1) return
    const run = bytes.subarray(runStart, runEnd)
    commands.push(
      runControl
        ? `send-keys -t ${target} -H ${bytesToHexArgs(run)}`
        : `send-keys -t ${target} -l -- ${formatTmuxControlArg(utf8Decoder.decode(run))}`,
    )
    runStart = -1
    runEnd = -1
  }
  for (const unit of tokenizeUnits(bytes)) {
    if (runStart !== -1 && unit.control === runControl && unit.start + unit.length - runStart <= limit) {
      runEnd = unit.start + unit.length
      continue
    }
    flush()
    runStart = unit.start
    runEnd = unit.start + unit.length
    runControl = unit.control
  }
  flush()
  return commands
}

export function buildControlSendNamedKeyCommand(paneTarget: string, key: string): string {
  const target = assertValidPaneTarget(paneTarget)
  if (!isAllowedNamedKey(key)) {
    throw new HelmxError('validation_error', `Key '${key}' is not in the allowed named-key allowlist`, 400, { key })
  }
  return `send-keys -t ${target} ${key}`
}

export function sanitizeBracketedPasteText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x9b]/g, '')
}

export function wrapBracketedPaste(text: string): string {
  return `\x1b[200~${sanitizeBracketedPasteText(text)}\x1b[201~`
}

export function buildControlCapturePaneCommand(
  paneTarget: string,
  options?: { ansi?: boolean; startLine?: number | '-'; endLine?: number | '-' },
): string {
  const target = assertValidPaneTarget(paneTarget)
  const parts = ['capture-pane', '-p']
  if (options?.ansi) parts.push('-e')
  if (options?.startLine !== undefined) {
    parts.push('-S', options.startLine === '-' ? '-' : String(Math.floor(options.startLine)))
  }
  if (options?.endLine !== undefined) {
    parts.push('-E', options.endLine === '-' ? '-' : String(Math.floor(options.endLine)))
  }
  parts.push('-t', target)
  return parts.join(' ')
}

export const HYDRATION_QUERY_FORMAT =
  '#{pane_id}\t#{alternate_on}\t#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{pane_width}\t#{pane_height}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_current_command}\t#{pane_title}\t#{@helmx_state}\t#{pane_pid}'

export function buildControlHydrationQueryCommand(paneTarget: string): string {
  return `display-message -p -t ${assertValidPaneTarget(paneTarget)} ${formatTmuxControlArg(HYDRATION_QUERY_FORMAT)}`
}

export interface PaneHydrationMetadata {
  paneId: string
  alternateOn: boolean
  cursorX: number
  cursorY: number
  cursorVisible: boolean
  cols: number
  rows: number
  paneDead: boolean
  exitCode: number | null
  foregroundCommand: string
  paneTitle: string
  hookStateRaw: string
  panePid?: number
}

export function parseHydrationQueryOutput(line: string): PaneHydrationMetadata | undefined {
  const parts = line.split('\t')
  if (parts.length < 12) return undefined
  const cols = Number(parts[5])
  const rows = Number(parts[6])
  const cursorX = Number(parts[2])
  const cursorY = Number(parts[3])

  let hookStateRaw: string
  let panePid: number | undefined
  if (parts.length >= 13 && /^\d+$/.test((parts[parts.length - 1] ?? '').trim())) {
    const parsedPid = Number(parts[parts.length - 1]!.trim())
    if (Number.isSafeInteger(parsedPid) && parsedPid > 0) panePid = parsedPid
    hookStateRaw = parts.slice(11, -1).join('\t')
  } else {
    hookStateRaw = parts.slice(11).join('\t')
  }

  return {
    paneId: parts[0] ?? '',
    alternateOn: parts[1] === '1',
    cursorX: Number.isFinite(cursorX) ? Math.max(0, Math.floor(cursorX)) : 0,
    cursorY: Number.isFinite(cursorY) ? Math.max(0, Math.floor(cursorY)) : 0,
    cursorVisible: parts[4] !== '0',
    cols: Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : DEFAULT_TERMINAL_COLS,
    rows: Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : DEFAULT_TERMINAL_ROWS,
    paneDead: parts[7] === '1',
    exitCode: parseExitCode(parts[8]),
    foregroundCommand: parts[9] ?? '',
    paneTitle: parts[10] ?? '',
    hookStateRaw,
    ...(panePid !== undefined ? { panePid } : {}),
  }
}

export function buildControlResizeCommand(cols: number, rows: number): string {
  return `refresh-client -C ${clampCols(cols)}x${clampRows(rows)}`
}

export const SUBSCRIPTION_METADATA_FORMAT =
  '#{pane_current_command}\t#{pane_title}\t#{pane_dead}\t#{pane_dead_status}\t#{@helmx_state}'

export function buildControlSubscriptionCommand(name: string, paneTarget: string): string {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name)) {
    throw new HelmxError('validation_error', `Invalid tmux subscription name '${name}'`, 400)
  }
  const target = assertValidPaneTarget(paneTarget)
  return `refresh-client -B ${formatTmuxControlArg(`${name}:${target}:${SUBSCRIPTION_METADATA_FORMAT}`)}`
}

export interface PaneSubscriptionMetadata {
  foregroundCommand: string
  paneTitle: string
  paneDead: boolean
  exitCode: number | null
  hookStateRaw: string
}

export function parseSubscriptionMetadata(value: string): PaneSubscriptionMetadata | undefined {
  const parts = value.split('\t')
  if (parts.length < 5) return undefined
  return {
    foregroundCommand: parts[0] ?? '',
    paneTitle: parts[1] ?? '',
    paneDead: parts[2] === '1',
    exitCode: parseExitCode(parts[3]),
    hookStateRaw: parts.slice(4).join('\t'),
  }
}

export function buildControlContinuePaneCommand(paneTarget: string): string {
  return `refresh-client -A ${assertValidPaneTarget(paneTarget)}:continue`
}

export function buildControlClearHistoryCommand(paneTarget: string): string {
  return `clear-history -t ${assertValidPaneTarget(paneTarget)}`
}

// ---------------------------------------------------------------------------
// Node tmux capability & binary probe
// ---------------------------------------------------------------------------

export interface ParsedTmuxVersion {
  major: number
  minor: number
  raw: string
}

export function parseTmuxVersion(rawOutput: string): ParsedTmuxVersion | undefined {
  const trimmed = rawOutput.trim()
  const match = trimmed.match(/tmux\s+(?:next-)?(\d+)\.(\d+)/i)
  if (!match) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  return Number.isSafeInteger(major) && Number.isSafeInteger(minor) ? { major, minor, raw: trimmed } : undefined
}

export function isTmuxVersionAtLeast(
  version: ParsedTmuxVersion | undefined,
  major: number,
  minor: number,
): boolean {
  return version !== undefined && (version.major > major || (version.major === major && version.minor >= minor))
}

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
  'else',
  '  echo "TMUX_FOUND=0"',
  'fi',
  'for bin in "$@"; do',
  '  if command -v "$bin" >/dev/null 2>&1; then',
  '    echo "BIN:$bin=1"',
  '  else',
  '    echo "BIN:$bin=0"',
  '  fi',
  'done',
].join('\n')

export function buildProbeCommandArgs(probeBinaries: readonly string[]): { command: string; args: string[] } {
  const safeBinaries: string[] = []
  const seen = new Set<string>()
  for (const bin of probeBinaries) {
    const trimmed = bin.trim()
    if (!PROBE_BINARY_PATTERN.test(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    safeBinaries.push(trimmed)
  }
  return { command: '/bin/sh', args: ['-c', POSIX_PROBE_SCRIPT, '--', ...safeBinaries] }
}

export function makeUnavailableCapabilities(params: {
  platform: string
  backend?: 'tmux' | 'psmux'
  status: 'missing' | 'incompatible' | 'error'
  supported: boolean
  installedBinaries: Record<string, boolean>
  probedAt: number
  errorCode: string
  errorMessage: string
  version?: string
  installHint?: string
}): NodeTmuxCapabilities {
  return {
    platform: params.platform,
    supported: params.supported,
    backend: params.backend ?? 'tmux',
    status: params.status,
    available: false,
    ...(params.version !== undefined ? { version: params.version } : {}),
    ...(params.installHint !== undefined ? { installHint: params.installHint } : {}),
    supportsControlMode: false,
    supportsExtendedKeys: false,
    supportsAllowPassthrough: false,
    supportsSubscription: false,
    supportsPauseAfter: false,
    supportsSendKeysHexUtf8: false,
    installedBinaries: params.installedBinaries,
    probedAt: params.probedAt,
    errorCode: params.errorCode,
    errorMessage: params.errorMessage,
  }
}

export function hasProbeOutputMarker(stdout: string): boolean {
  return stdout.split(/\r?\n/).some((line) => line === 'TMUX_FOUND=1' || line === 'TMUX_FOUND=0')
}

export function parseProbeOutput(stdout: string, platform: string, probedAt = Date.now()): NodeTmuxCapabilities {
  let tmuxFound = false
  let tmuxVersionRaw = ''
  let capSubscription = false
  let capPauseAfter = false
  let capSendKeysHex = false
  const installedBinaries: Record<string, boolean> = {}

  for (const line of stdout.split(/\r?\n/)) {
    if (line === 'TMUX_FOUND=1') tmuxFound = true
    else if (line.startsWith('TMUX_VERSION=')) tmuxVersionRaw = line.slice('TMUX_VERSION='.length).trim()
    else if (line === 'CAP_SUBSCRIPTION=1') capSubscription = true
    else if (line === 'CAP_PAUSE_AFTER=1') capPauseAfter = true
    else if (line === 'CAP_SEND_KEYS_HEX=1') capSendKeysHex = true
    else if (line.startsWith('BIN:')) {
      const rest = line.slice(4)
      const eqIdx = rest.lastIndexOf('=')
      if (eqIdx > 0) installedBinaries[rest.slice(0, eqIdx)] = rest.slice(eqIdx + 1) === '1'
    }
  }

  const parsedVersion = parseTmuxVersion(tmuxVersionRaw)
  if (!tmuxFound) {
    return makeUnavailableCapabilities({
      platform,
      backend: 'tmux',
      status: 'missing',
      supported: true,
      installedBinaries,
      probedAt,
      errorCode: 'terminal_tmux_unavailable',
      errorMessage:
        'tmux (>= 3.0) was not found on PATH. Install tmux (e.g. `apt install tmux` or `brew install tmux`) on the target node.',
    })
  }
  if (parsedVersion === undefined || !isTmuxVersionAtLeast(parsedVersion, 3, 0)) {
    return makeUnavailableCapabilities({
      platform,
      backend: 'tmux',
      status: 'incompatible',
      supported: true,
      installedBinaries,
      probedAt,
      errorCode: 'terminal_tmux_unavailable',
      errorMessage: `Detected '${tmuxVersionRaw || 'unknown'}', but builtin:terminal requires tmux >= 3.0.`,
      version: parsedVersion?.raw ?? (tmuxVersionRaw || undefined),
    })
  }

  return {
    platform,
    supported: true,
    backend: 'tmux',
    status: 'ready',
    available: true,
    version: parsedVersion.raw,
    supportsControlMode: true,
    supportsExtendedKeys: isTmuxVersionAtLeast(parsedVersion, 3, 2),
    supportsAllowPassthrough: isTmuxVersionAtLeast(parsedVersion, 3, 3),
    supportsSubscription: capSubscription && isTmuxVersionAtLeast(parsedVersion, 3, 2),
    supportsPauseAfter: capPauseAfter && isTmuxVersionAtLeast(parsedVersion, 3, 2),
    supportsSendKeysHexUtf8: capSendKeysHex && isTmuxVersionAtLeast(parsedVersion, 3, 2),
    installedBinaries,
    probedAt,
  }
}
