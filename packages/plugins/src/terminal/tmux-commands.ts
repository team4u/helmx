/**
 * Pure-argv `tmux` command builders, control-mode input encoders, capability
 * probe script/parser, and Hook argv helper for `builtin:terminal`.
 *
 * Security invariants:
 * - Every `tmux` server interaction uses `-L helmx-<ownerId> -f /dev/null`
 *   with strict argv arrays (zero `sh -c` command-string interpolation).
 * - Literal input is chunked (`<= 256` bytes/chunk) using `send-keys -H` when
 *   supported, or escaped `send-keys -l --` preserving bracketed paste markers.
 * - Named keys are strictly validated against `ALLOWED_NAMED_KEYS`.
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

const OWNER_ID_PATTERN = /^[a-zA-Z0-9_-]{4,48}$/
const SESSION_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
const PANE_TARGET_PATTERN = /^(%\d+|[a-zA-Z0-9_-]{1,64})$/
const PROBE_BINARY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

export function assertValidOwnerId(ownerId: string): string {
  if (!OWNER_ID_PATTERN.test(ownerId)) {
    throw new HelmxError(
      'validation_error',
      `Invalid terminal ownerId '${ownerId}'`,
      400,
      { ownerId },
    )
  }
  return ownerId
}

export function assertValidSessionName(sessionName: string): string {
  if (!SESSION_NAME_PATTERN.test(sessionName)) {
    throw new HelmxError(
      'validation_error',
      `Invalid tmux session name '${sessionName}'`,
      400,
      { sessionName },
    )
  }
  return sessionName
}

export function assertValidPaneTarget(target: string): string {
  if (!PANE_TARGET_PATTERN.test(target)) {
    throw new HelmxError(
      'validation_error',
      `Invalid tmux pane/session target '${target}'`,
      400,
      { target },
    )
  }
  return target
}

/** Isolated tmux socket name bound to a single Hub instance `<dataDir>`. */
export function tmuxSocketName(ownerId: string): string {
  return `helmx-${assertValidOwnerId(ownerId)}`
}

/** Shared argv prefix enforcing Hub socket isolation and clean `/dev/null` config. */
export function tmuxBaseArgs(ownerId: string): string[] {
  return ['-L', tmuxSocketName(ownerId), '-f', '/dev/null']
}

export function clampCols(cols: number | undefined): number {
  const value = cols ?? DEFAULT_TERMINAL_COLS
  if (!Number.isFinite(value)) return DEFAULT_TERMINAL_COLS
  return Math.max(MIN_TERMINAL_COLS, Math.min(MAX_TERMINAL_COLS, Math.floor(value)))
}

export function clampRows(rows: number | undefined): number {
  const value = rows ?? DEFAULT_TERMINAL_ROWS
  if (!Number.isFinite(value)) return DEFAULT_TERMINAL_ROWS
  return Math.max(MIN_TERMINAL_ROWS, Math.min(MAX_TERMINAL_ROWS, Math.floor(rows ?? DEFAULT_TERMINAL_ROWS)))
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

/**
 * Pure-argv `tmux new-session` command builder.
 * Passes `command` and `args` directly after `--` without shell interpolation.
 */
export function buildNewSessionArgs(input: BuildNewSessionInput): string[] {
  const sessionName = assertValidSessionName(input.sessionName)
  const cols = clampCols(input.cols)
  const rows = clampRows(input.rows)
  const argv: string[] = [
    ...tmuxBaseArgs(input.ownerId),
    // Ensure remain-on-exit and 10k scrollback history-limit are active BEFORE the pane
    // process spawns so fast-exiting commands persist and normal buffers keep deep history.
    'start-server',
    ';',
    'set-option',
    '-gw',
    'remain-on-exit',
    'on',
    ';',
    'set-option',
    '-g',
    'history-limit',
    String(DEFAULT_TMUX_HISTORY_LIMIT),
    ';',
    'new-session',
    '-d',
    '-s',
    sessionName,
    '-c',
    input.cwd,
    '-x',
    String(cols),
    '-y',
    String(rows),
  ]

  if (input.env !== undefined) {
    for (const [key, value] of Object.entries(input.env)) {
      argv.push('-e', `${key}=${value}`)
    }
  }

  argv.push('-P', '-F', '#{pane_id}')

  if (input.command !== undefined && input.command.length > 0) {
    argv.push('--', input.command)
    if (input.args !== undefined && input.args.length > 0) {
      argv.push(...input.args)
    }
  }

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

/** Pure-argv `tmux respawn-pane -k` command builder for restarting an exited terminal. */
export function buildRespawnPaneArgs(input: BuildRespawnPaneInput): string[] {
  const target = assertValidPaneTarget(input.target)
  const argv: string[] = [
    ...tmuxBaseArgs(input.ownerId),
    'respawn-pane',
    '-k',
    '-t',
    target,
    '-c',
    input.cwd,
  ]
  if (input.env !== undefined) {
    for (const [key, value] of Object.entries(input.env)) {
      argv.push('-e', `${key}=${value}`)
    }
  }
  if (input.command !== undefined && input.command.length > 0) {
    argv.push('--', input.command)
    if (input.args !== undefined && input.args.length > 0) {
      argv.push(...input.args)
    }
  }
  return argv
}

/** Pure-argv `tmux set-option` builder for session/window/pane options. */
export function buildSetOptionArgs(
  ownerId: string,
  target: string,
  option: string,
  value: string,
  scope: 'session' | 'window' | 'pane' = 'session',
): string[] {
  const validTarget = assertValidPaneTarget(target)
  const scopeFlag = scope === 'pane' ? ['-p'] : scope === 'window' ? ['-w'] : []
  return [
    ...tmuxBaseArgs(ownerId),
    'set-option',
    ...scopeFlag,
    '-t',
    validTarget,
    option,
    value,
  ]
}

/** Pure-argv `tmux -C attach-session` command builder. */
export function buildAttachControlArgs(
  ownerId: string,
  sessionName: string,
  options?: { pauseAfterSec?: number },
): string[] {
  const validSession = assertValidSessionName(sessionName)
  const argv = [...tmuxBaseArgs(ownerId), '-C', 'attach-session', '-t', validSession]
  if (options?.pauseAfterSec !== undefined && options.pauseAfterSec > 0) {
    argv.push('-f', `pause-after=${Math.floor(options.pauseAfterSec)}`)
  }
  return argv
}

/** Pure-argv `tmux kill-session` builder (only targets one named session, never kill-server). */
export function buildKillSessionArgs(ownerId: string, sessionName: string): string[] {
  return [...tmuxBaseArgs(ownerId), 'kill-session', '-t', assertValidSessionName(sessionName)]
}

export const LIST_SESSIONS_FORMAT =
  '#{session_name}\t#{pane_id}\t#{@helmx_owner}\t#{@helmx_term_id}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_current_command}\t#{pane_title}'

/** Pure-argv `tmux list-sessions` builder for owner-verified reconcile. */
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

export function parseListSessionsOutput(stdout: string): ListedTmuxSession[] {
  const items: ListedTmuxSession[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length === 0) continue
    const parts = rawLine.split('\t')
    if (parts.length < 8) continue
    const deadStatusRaw = parts[5] ?? ''
    const parsedExit = deadStatusRaw.length > 0 ? Number(deadStatusRaw) : null
    items.push({
      sessionName: parts[0]!,
      paneId: parts[1]!,
      ownerId: parts[2]!,
      terminalId: parts[3]!,
      paneDead: parts[4] === '1',
      exitCode: parsedExit !== null && Number.isFinite(parsedExit) ? parsedExit : null,
      foregroundCommand: parts[6]!,
      paneTitle: parts.slice(7).join('\t'),
    })
  }
  return items
}

/**
 * Pure-argv helper for local CLI Hooks to report `@helmx_state` without shell
 * interpolation: `tmux -L <socketName> set-option -p [-t <paneId>] @helmx_state <payload>`.
 */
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
  if (input.paneId !== undefined && input.paneId.length > 0) {
    argv.push('-t', assertValidPaneTarget(input.paneId))
  }
  argv.push('@helmx_state', payload)
  return argv
}

// ---------------------------------------------------------------------------
// Control-mode (stdin) command builders
// ---------------------------------------------------------------------------

/**
 * Quote a single argument for tmux's control-mode stdin parser using single
 * quotes when safe or double-quote escaping (`\\`, `\"`, `\$`).
 */
export function formatTmuxControlArg(arg: string): string {
  if (arg.length === 0) return '""'
  if (/^[A-Za-z0-9_./:@%+-]+$/.test(arg)) return arg
  const escaped = arg
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
  return `"${escaped}"`
}

function bytesToHexArgs(bytes: Uint8Array): string {
  const parts = new Array<string>(bytes.length)
  for (let i = 0; i < bytes.length; i += 1) {
    parts[i] = bytes[i]!.toString(16).padStart(2, '0')
  }
  return parts.join(' ')
}

function isPrintableByteForLiteral(byte: number): boolean {
  // Printable ASCII (0x20..0x7E) or UTF-8 multi-byte (>= 0x80)
  return (byte >= 0x20 && byte <= 0x7e) || byte >= 0x80
}

/**
 * Slice a UTF-8 byte sequence so chunks never exceed `maxBytes` and never cut
 * inside a multi-byte UTF-8 character.
 */
function sliceUtf8Chunks(bytes: Uint8Array, maxBytes: number): Uint8Array[] {
  const chunks: Uint8Array[] = []
  let offset = 0
  while (offset < bytes.length) {
    let end = Math.min(offset + maxBytes, bytes.length)
    if (end < bytes.length) {
      // Back up past UTF-8 continuation bytes (10xxxxxx) to keep codepoints intact.
      while (end > offset && (bytes[end]! & 0xc0) === 0x80) {
        end -= 1
      }
      if (end === offset) {
        // Fallback if malformed bytes have no leading byte within window.
        end = Math.min(offset + maxBytes, bytes.length)
      }
    }
    chunks.push(bytes.subarray(offset, end))
    offset = end
  }
  return chunks
}

/**
 * Encode raw input bytes into chunked tmux control-mode `send-keys` commands
 * (`<= 256` bytes per command).
 *
 * - When `supportsSendKeysHexUtf8 === true`: uses `send-keys -t <pane> -H <hex...>`
 *   directly on raw byte slices, preserving multi-byte UTF-8 and bracketed paste
 *   escape sequences identically.
 * - When `supportsSendKeysHexUtf8 === false`: emits printable UTF-8 spans via
 *   escaped `send-keys -t <pane> -l -- <chunk>` (codepoint-aligned `<= 256` B)
 *   and preserves control bytes / bracketed paste markers (`\x1b[200~`, `\x1b[201~`)
 *   via ASCII `send-keys -t <pane> -H <hex...>`.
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

  const chunkLimit = Math.max(16, Math.min(LITERAL_CHUNK_MAX_BYTES, Math.floor(maxChunkBytes)))
  const commands: string[] = []

  if (supportsSendKeysHexUtf8) {
    for (let offset = 0; offset < bytes.length; offset += chunkLimit) {
      const slice = bytes.subarray(offset, Math.min(offset + chunkLimit, bytes.length))
      commands.push(`send-keys -t ${target} -H ${bytesToHexArgs(slice)}`)
    }
    return commands
  }

  // Fallback path (`supportsSendKeysHexUtf8 === false`):
  // Segment contiguous printable UTF-8 runs vs control/ESC sequences (including
  // bracketed paste markers `\x1b[200~` and `\x1b[201~`) so both UTF-8 and
  // bracketed paste boundaries survive cleanly.
  let i = 0
  while (i < bytes.length) {
    // Detect bracketed paste start `\x1b[200~` or end `\x1b[201~` (6 bytes).
    if (
      bytes[i] === 0x1b &&
      i + 5 < bytes.length &&
      bytes[i + 1] === 0x5b && // '['
      bytes[i + 2] === 0x32 && // '2'
      bytes[i + 3] === 0x30 && // '0'
      (bytes[i + 4] === 0x30 || bytes[i + 4] === 0x31) && // '0' or '1'
      bytes[i + 5] === 0x7e // '~'
    ) {
      const marker = bytes.subarray(i, i + 6)
      commands.push(`send-keys -t ${target} -H ${bytesToHexArgs(marker)}`)
      i += 6
      continue
    }

    if (!isPrintableByteForLiteral(bytes[i]!)) {
      const start = i
      while (
        i < bytes.length &&
        !isPrintableByteForLiteral(bytes[i]!) &&
        i - start < chunkLimit
      ) {
        // Stop before a bracketed paste marker if encountered inside control run.
        if (i > start && bytes[i] === 0x1b) break
        i += 1
      }
      commands.push(`send-keys -t ${target} -H ${bytesToHexArgs(bytes.subarray(start, i))}`)
      continue
    }

    const start = i
    while (i < bytes.length && isPrintableByteForLiteral(bytes[i]!)) {
      i += 1
    }
    const printableRun = bytes.subarray(start, i)
    for (const chunk of sliceUtf8Chunks(printableRun, chunkLimit)) {
      const text = utf8Decoder.decode(chunk)
      commands.push(`send-keys -t ${target} -l -- ${formatTmuxControlArg(text)}`)
    }
  }

  return commands
}

/**
 * Build a control-mode `send-keys` command for a single strictly allowlisted
 * named key (e.g. `Enter`, `Escape`, `C-c`, `Up`, `F1`).
 */
export function buildControlSendNamedKeyCommand(paneTarget: string, key: string): string {
  const target = assertValidPaneTarget(paneTarget)
  if (!isAllowedNamedKey(key)) {
    throw new HelmxError(
      'validation_error',
      `Key '${key}' is not in the allowed named-key allowlist`,
      400,
      { key },
    )
  }
  return `send-keys -t ${target} ${key}`
}

/**
 * Strip ESC (`\x1b`), 8-bit CSI (`\x9b`), DEL (`\x7f`), and C0 control chars
 * except `\t` and `\n` (normalizing `\r\n`/`\r` to `\n`) so pasted text can
 * never break out of a `\x1b[200~...\x1b[201~` bracketed paste envelope.
 */
export function sanitizeBracketedPasteText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x9b]/g, '')
}

/** Sanitize and wrap `text` in a bracketed paste envelope (`\x1b[200~...\x1b[201~`). */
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
  const target = assertValidPaneTarget(paneTarget)
  return `display-message -p -t ${target} ${formatTmuxControlArg(HYDRATION_QUERY_FORMAT)}`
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
  const deadStatusRaw = parts[8] ?? ''
  const exitParsed = deadStatusRaw.length > 0 ? Number(deadStatusRaw) : null
  const cols = Number(parts[5])
  const rows = Number(parts[6])
  const cursorX = Number(parts[2])
  const cursorY = Number(parts[3])

  let hookStateRaw: string
  let panePid: number | undefined
  if (parts.length >= 13 && /^\d+$/.test((parts[parts.length - 1] ?? '').trim())) {
    const parsedPid = Number(parts[parts.length - 1]!.trim())
    if (Number.isSafeInteger(parsedPid) && parsedPid > 0) {
      panePid = parsedPid
    }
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
    exitCode: exitParsed !== null && Number.isFinite(exitParsed) ? exitParsed : null,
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
  const deadStatusRaw = parts[3] ?? ''
  const exitParsed = deadStatusRaw.length > 0 ? Number(deadStatusRaw) : null
  return {
    foregroundCommand: parts[0] ?? '',
    paneTitle: parts[1] ?? '',
    paneDead: parts[2] === '1',
    exitCode: exitParsed !== null && Number.isFinite(exitParsed) ? exitParsed : null,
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
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return undefined
  return { major, minor, raw: trimmed }
}

export function isTmuxVersionAtLeast(
  version: ParsedTmuxVersion | undefined,
  major: number,
  minor: number,
): boolean {
  if (version === undefined) return false
  return version.major > major || (version.major === major && version.minor >= minor)
}

/**
 * Static POSIX probe script executed with preset binary names passed safely as
 * positional parameters (`"$@"`), never string-interpolated.
 */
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

export function buildProbeCommandArgs(probeBinaries: readonly string[]): {
  command: string
  args: string[]
} {
  const safeBinaries: string[] = []
  const seen = new Set<string>()
  for (const bin of probeBinaries) {
    const trimmed = bin.trim()
    if (!PROBE_BINARY_PATTERN.test(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    safeBinaries.push(trimmed)
  }
  return {
    command: '/bin/sh',
    args: ['-c', POSIX_PROBE_SCRIPT, '--', ...safeBinaries],
  }
}

export function createUnsupportedWin32Capabilities(probedAt = Date.now()): NodeTmuxCapabilities {
  return {
    platform: 'win32',
    supported: false,
    tmuxAvailable: false,
    supportsControlMode: false,
    supportsExtendedKeys: false,
    supportsAllowPassthrough: false,
    supportsSubscription: false,
    supportsPauseAfter: false,
    supportsSendKeysHexUtf8: false,
    installedBinaries: {},
    probedAt,
    errorCode: 'terminal_platform_unsupported',
    errorMessage:
      'Persistent terminals require tmux on a POSIX node (Linux, macOS, or WSL2). Native win32 nodes are not supported.',
  }
}

export function hasProbeOutputMarker(stdout: string): boolean {
  for (const line of stdout.split(/\r?\n/)) {
    if (line === 'TMUX_FOUND=1' || line === 'TMUX_FOUND=0') {
      return true
    }
  }
  return false
}

export function parseProbeOutput(
  stdout: string,
  platform: string,
  probedAt = Date.now(),
): NodeTmuxCapabilities {
  if (platform === 'win32') {
    return createUnsupportedWin32Capabilities(probedAt)
  }

  let tmuxFound = false
  let tmuxVersionRaw = ''
  let capSubscription = false
  let capPauseAfter = false
  let capSendKeysHex = false
  const installedBinaries: Record<string, boolean> = {}

  for (const line of stdout.split(/\r?\n/)) {
    if (line === 'TMUX_FOUND=1') {
      tmuxFound = true
    } else if (line.startsWith('TMUX_VERSION=')) {
      tmuxVersionRaw = line.slice('TMUX_VERSION='.length).trim()
    } else if (line === 'CAP_SUBSCRIPTION=1') {
      capSubscription = true
    } else if (line === 'CAP_PAUSE_AFTER=1') {
      capPauseAfter = true
    } else if (line === 'CAP_SEND_KEYS_HEX=1') {
      capSendKeysHex = true
    } else if (line.startsWith('BIN:')) {
      const rest = line.slice(4)
      const eqIdx = rest.lastIndexOf('=')
      if (eqIdx > 0) {
        const bin = rest.slice(0, eqIdx)
        installedBinaries[bin] = rest.slice(eqIdx + 1) === '1'
      }
    }
  }

  const parsedVersion = parseTmuxVersion(tmuxVersionRaw)
  const versionOk = tmuxFound && isTmuxVersionAtLeast(parsedVersion, 3, 0)

  if (!tmuxFound) {
    return {
      platform,
      supported: true,
      tmuxAvailable: false,
      supportsControlMode: false,
      supportsExtendedKeys: false,
      supportsAllowPassthrough: false,
      supportsSubscription: false,
      supportsPauseAfter: false,
      supportsSendKeysHexUtf8: false,
      installedBinaries,
      probedAt,
      errorCode: 'terminal_tmux_unavailable',
      errorMessage:
        'tmux (>= 3.0) was not found on PATH. Install tmux (e.g. `apt install tmux` or `brew install tmux`) on the target node.',
    }
  }

  if (parsedVersion === undefined || !versionOk) {
    return {
      platform,
      supported: true,
      tmuxAvailable: false,
      tmuxVersion: parsedVersion?.raw ?? (tmuxVersionRaw || undefined),
      supportsControlMode: false,
      supportsExtendedKeys: false,
      supportsAllowPassthrough: false,
      supportsSubscription: false,
      supportsPauseAfter: false,
      supportsSendKeysHexUtf8: false,
      installedBinaries,
      probedAt,
      errorCode: 'terminal_tmux_unavailable',
      errorMessage: `Detected '${tmuxVersionRaw || 'unknown'}', but builtin:terminal requires tmux >= 3.0.`,
    }
  }

  return {
    platform,
    supported: true,
    tmuxAvailable: true,
    tmuxVersion: parsedVersion.raw,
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
