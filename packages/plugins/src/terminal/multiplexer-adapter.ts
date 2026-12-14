/**
 * Stateless dual-backend multiplexer adapter for `builtin:terminal`.
 *
 * Everything in this module is a pure function of its inputs: no local or remote file system I/O, no
 * process spawning, no Hub state. The Hub passes an immutable `NodeTerminalRuntimeContext` (produced by
 * the Windows node `probe`, see `windows-probe.ts`) and receives argv, env and control-mode command
 * strings that are executed verbatim.
 *
 * `psmux` behaviour baked in here comes from the native-Windows Spike:
 * - Control mode uses `-C` (never `-CC`); stdin commands answer with `flags = 1`; `%extended-output` is
 *   never emitted, so pause-after / subscription flow control is deliberately unused.
 * - Only a few commands expand combined short flags: every short flag is emitted on its own and every
 *   command carries an explicit `-t <target>`.
 * - `clear-history` is rejected as an unknown command in control mode and must go through the CLI.
 * - `list-sessions` exits 1 with `no server running on <dir> (-L <ns>)` when nothing is running, which
 *   means "empty", not "query failed".
 * - Writing non-UTF-8 bytes to the control stdin disconnects the server, so literal input is hex-encoded
 *   and split without ever breaking a UTF-8 code point or a VT sequence.
 */
import { HelmxError } from '@helmx/protocol'
import {
  HYDRATION_QUERY_FORMAT,
  LIST_SESSIONS_FORMAT,
  appendCommandArgs,
  appendEnvArgs,
  assertValidPaneTarget,
  assertValidSessionName,
  buildControlCapturePaneCommand,
  buildControlSendLiteralCommands,
  buildControlSendNamedKeyCommand,
  buildNewSessionArgs as buildTmuxNewSessionArgs,
  clampCols,
  clampRows,
  formatTmuxControlArg,
  tmuxBaseArgs,
  tmuxSocketName,
  type BuildNewSessionInput,
} from './tmux-commands.js'

// ---------------------------------------------------------------------------
// Types & shared Windows constants
// ---------------------------------------------------------------------------

export type TerminalBackendKind = 'tmux' | 'psmux'

export type TerminalBackendStatus = 'ready' | 'missing' | 'incompatible' | 'error'

export type TerminalArchitecture = 'x64' | 'arm64'

/** Immutable per-node runtime facts cached in the Hub (never written to docs or DTOs). */
export interface NodeTerminalRuntimeContext {
  platform: NodeJS.Platform
  arch?: TerminalArchitecture
  backend: TerminalBackendKind
  /** POSIX: `'tmux'`. Windows: absolute `psmux.exe` path. */
  binaryPath: string
  binDir?: string
  configPath?: string
  dataDir?: string
  defaultShell?: string
  osBuild?: number
  /** Preset command name -> absolute path resolved by the Windows probe (`.exe` > `.cmd` > `.bat` > `.ps1`). */
  resolvedBinaries?: Readonly<Record<string, string>>
}

export type ParsedListSessionsResult =
  | { kind: 'ok'; stdout: string }
  | { kind: 'empty' }
  | { kind: 'error'; message: string }

export type NewSessionParams = BuildNewSessionInput

export interface RespawnPaneParams {
  ownerId: string
  target: string
  cwd: string
  env?: Record<string, string>
  command?: string
  args?: readonly string[]
}

export interface ControlCapturePaneOptions {
  ansi?: boolean
  startLine?: number | '-'
  endLine?: number | '-'
}

export interface ControlAttachOptions {
  pauseAfterSec?: number
}

export interface ExecEnvSpec {
  env: Record<string, string>
  unsetEnv: readonly string[]
}

/** Stateless command / env / control-command builder for one multiplexer backend. */
export interface MultiplexerAdapter {
  readonly kind: TerminalBackendKind
  /** `psmux` rejects `clear-history` in control mode, so it has to run through the CLI. */
  readonly clearHistoryMode: 'control' | 'exec'

  buildExecEnv(ctx: NodeTerminalRuntimeContext, extraEnv?: Record<string, string>): ExecEnvSpec
  buildNewSessionArgs(ctx: NodeTerminalRuntimeContext, params: NewSessionParams): string[]
  buildSetOptionArgs(
    ctx: NodeTerminalRuntimeContext,
    ownerId: string,
    target: string,
    option: string,
    value: string,
    scope?: 'session' | 'window' | 'pane',
  ): string[]
  buildRespawnPaneArgs(ctx: NodeTerminalRuntimeContext, params: RespawnPaneParams): string[]
  buildListSessionsArgs(ctx: NodeTerminalRuntimeContext, ownerId: string): string[]
  buildKillSessionArgs(ctx: NodeTerminalRuntimeContext, ownerId: string, sessionName: string): string[]
  /** CLI argv for `clear-history`; only consumed when `clearHistoryMode === 'exec'`. */
  buildClearHistoryArgs(ctx: NodeTerminalRuntimeContext, ownerId: string, sessionName: string): string[]
  buildControlAttachArgs(
    ctx: NodeTerminalRuntimeContext,
    ownerId: string,
    sessionName: string,
    options?: ControlAttachOptions,
  ): string[]
  buildControlResizeCommand(cols: number, rows: number): string
  buildControlCapturePaneCommand(target: string, opts?: ControlCapturePaneOptions): string
  buildControlHydrationQueryCommand(target: string): string
  buildControlSendLiteralCommands(
    target: string,
    input: Uint8Array | string,
    supportsHexUtf8: boolean,
    maxChunkBytes?: number,
  ): string[]
  buildControlSendNamedKeyCommand(target: string, key: string): string
  buildControlInterruptCommand(target: string): string
  buildControlClearHistoryCommand(target: string): string
  parseListSessionsResult(stdout: string, stderr: string, exitCode: number): ParsedListSessionsResult
}

/** Windows drive-absolute (`C:\...`) or UNC (`\\server\share\...`) path, either separator. */
export const WINDOWS_ABSOLUTE_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/])/
/** NT device / extended-length prefixes are never launchable commands (`\\?\`, `\\.\`). */
export const WINDOWS_NT_PREFIX_RE = /^\\\\[?.]/

/**
 * Environment variables removed before every `psmux.exe` run: stale debug switches would re-enable
 * plaintext logging, `TMUX` / `PSMUX` make the nested multiplexer refuse to start, and a Git Bash / MSYS2
 * `SHELL` hijacks the default shell.
 *
 * The pipe merges `inherited -> unsetEnv -> explicit env`, so an explicit env entry always wins over the
 * removal list. `buildExecEnv` therefore ALSO filters caller env against these same patterns; otherwise a
 * caller-supplied `PSMUX_CC_DEBUG=1` would re-enable the plaintext debug log that `unsetEnv` just removed.
 */
export const PSMUX_DEFAULT_UNSET_ENV = ['PSMUX_*_DEBUG', 'PSMUX_LATENCY_LOG', 'TMUX', 'PSMUX', 'SHELL'] as const

/** Environment keys the adapter owns; callers can never override them through `extraEnv`. */
const PSMUX_RESERVED_ENV_KEYS: ReadonlySet<string> = new Set(['PSMUX_DATA_DIR', 'PSMUX_NO_WARM'])

/** Case-insensitive matcher for the `PSMUX_DEFAULT_UNSET_ENV` patterns (`*` matches any run of characters). */
function envKeyMatchesUnsetPattern(key: string, pattern: string): boolean {
  const source = pattern
    .split('*')
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\s\\S]*')
  return new RegExp(`^${source}$`, 'i').test(key)
}

/** `true` when `key` matches any `PSMUX_DEFAULT_UNSET_ENV` pattern or is a psmux reserved env key. */
function isPsmuxUnsetEnvKey(key: string): boolean {
  if (PSMUX_RESERVED_ENV_KEYS.has(key.toUpperCase())) return true
  return PSMUX_DEFAULT_UNSET_ENV.some((pattern) => envKeyMatchesUnsetPattern(key, pattern))
}

// ---------------------------------------------------------------------------
// Windows preset command resolution
// ---------------------------------------------------------------------------

/** Outcome of resolving a preset command for a Windows node. */
export type ResolvedWindowsCommand =
  | { kind: 'resolved'; command: string; args: readonly string[] }
  | { kind: 'unresolved'; reason: string }

/** Launchable Windows shim extensions, in probe resolution priority order. */
const WINDOWS_SHIM_EXTENSIONS = ['.exe', '.cmd', '.bat', '.ps1'] as const

/** `true` when `value` is an absolute path to one of the launchable shim types (case-insensitive extension). */
function isLaunchableWindowsPath(value: string): boolean {
  if (WINDOWS_NT_PREFIX_RE.test(value)) return false
  if (!WINDOWS_ABSOLUTE_PATH_RE.test(value)) return false
  return WINDOWS_SHIM_EXTENSIONS.some((ext) => value.toLowerCase().endsWith(ext))
}

/**
 * Resolve a preset command for a Windows node.
 *
 * psmux never searches `PATH`: a bare name (`claude`) or a relative path cannot be started, and `.ps1`
 * additionally cannot be started by `CreateProcessW` at all (Spike #6). Resolution therefore FAILS CLOSED
 * — a command is only returned when it is a verified absolute `.exe` / `.cmd` / `.bat` / `.ps1` path,
 * either looked up in the probe's `resolvedBinaries` or already supplied as such by the caller. `.ps1`
 * is wrapped with `powershell -NoProfile -ExecutionPolicy Bypass -File`; every other shim starts directly.
 */
export function resolveWindowsCommand(
  command: string,
  args: readonly string[],
  ctx: NodeTerminalRuntimeContext,
): ResolvedWindowsCommand {
  const resolved = ctx.resolvedBinaries?.[command]
    ?? Object.entries(ctx.resolvedBinaries ?? {}).find(([key]) => key.toLowerCase() === command.toLowerCase())?.[1]
  const target = resolved !== undefined && resolved.length > 0 ? resolved : command
  if (!isLaunchableWindowsPath(target)) {
    return {
      kind: 'unresolved',
      reason: resolved !== undefined
        ? `probe resolved '${command}' to '${resolved}', which is not an absolute .exe/.cmd/.bat/.ps1 path`
        : `'${command}' is not a known preset binary on this node and is not an absolute .exe/.cmd/.bat/.ps1 path; psmux never searches PATH (Windows npm shims need their absolute path)`,
    }
  }
  if (!/\.ps1$/i.test(target)) return { kind: 'resolved', command: target, args }
  return {
    kind: 'resolved',
    command: ctx.defaultShell ?? 'powershell.exe',
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', target, ...args],
  }
}

/** Resolve a preset command or throw a `400 validation_error` carrying the diagnostic reason. */
function requireResolvedWindowsCommand(
  command: string | undefined,
  args: readonly string[],
  ctx: NodeTerminalRuntimeContext,
): Extract<ResolvedWindowsCommand, { kind: 'resolved' }> | undefined {
  if (command === undefined || command.length === 0) return undefined
  const resolved = resolveWindowsCommand(command, args, ctx)
  if (resolved.kind === 'unresolved') {
    throw new HelmxError(
      'validation_error',
      `Cannot launch preset command on Windows node: ${resolved.reason}`,
      400,
      { command },
    )
  }
  return resolved
}

// ---------------------------------------------------------------------------
// Shared CLI & control-mode command builders
// ---------------------------------------------------------------------------

const TMUX_EMPTY_LIST_SESSIONS_RE = /no server running|no sessions|No such file or directory/i
const PSMUX_EMPTY_LIST_SESSIONS_RE = /no server running on |no sessions/i

function classifyListSessionsResult(
  stdout: string,
  stderr: string,
  exitCode: number,
  emptyPattern: RegExp,
  binary: 'tmux' | 'psmux',
): ParsedListSessionsResult {
  if (exitCode === 0) return { kind: 'ok', stdout }
  const text = `${stderr}\n${stdout}`.trim()
  if (emptyPattern.test(text)) return { kind: 'empty' }
  return {
    kind: 'error',
    message: text.length > 0 ? text : `${binary} list-sessions exited with code ${exitCode}`,
  }
}

function psmuxCliBaseArgs(ownerId: string): string[] {
  // `-f NUL` never loads a user config; the running server was started with the managed one.
  return ['-L', tmuxSocketName(ownerId), '-f', 'NUL']
}

function createSharedCliCommands(baseArgsOf: (ownerId: string) => string[]) {
  return {
    buildSetOptionArgs(
      _ctx: NodeTerminalRuntimeContext,
      ownerId: string,
      target: string,
      option: string,
      value: string,
      scope: 'session' | 'window' | 'pane' = 'session',
    ): string[] {
      // Scope flags stay separate (`-w`, never `-gw`); session scope needs no flag on both tmux and psmux.
      const scopeFlag = scope === 'pane' ? ['-p'] : scope === 'window' ? ['-w'] : []
      return [...baseArgsOf(ownerId), 'set-option', ...scopeFlag, '-t', assertValidPaneTarget(target), option, value]
    },
    buildListSessionsArgs(_ctx: NodeTerminalRuntimeContext, ownerId: string): string[] {
      return [...baseArgsOf(ownerId), 'list-sessions', '-F', LIST_SESSIONS_FORMAT]
    },
    buildKillSessionArgs(_ctx: NodeTerminalRuntimeContext, ownerId: string, sessionName: string): string[] {
      return [...baseArgsOf(ownerId), 'kill-session', '-t', assertValidSessionName(sessionName)]
    },
    buildClearHistoryArgs(_ctx: NodeTerminalRuntimeContext, ownerId: string, sessionName: string): string[] {
      return [...baseArgsOf(ownerId), 'clear-history', '-t', assertValidSessionName(sessionName)]
    },
  }
}

function buildCliRespawnPaneArgs(
  baseArgs: readonly string[],
  params: Pick<RespawnPaneParams, 'target' | 'cwd' | 'env'>,
  command?: string,
  args?: readonly string[],
): string[] {
  const argv = [...baseArgs, 'respawn-pane', '-k', '-t', assertValidPaneTarget(params.target), '-c', params.cwd]
  appendEnvArgs(argv, params.env)
  appendCommandArgs(argv, command, args)
  return argv
}

function requirePsmuxField(ctx: NodeTerminalRuntimeContext, key: 'configPath' | 'dataDir'): string {
  const value = ctx[key]
  if (value === undefined || value.length === 0) {
    throw new HelmxError(
      'terminal_psmux_unavailable',
      `psmux runtime context is missing '${key}'; run probe_node on node before using the terminal backend`,
      500,
    )
  }
  return value
}

const SHARED_CONTROL_COMMANDS = {
  buildControlCapturePaneCommand,
  buildControlHydrationQueryCommand(target: string): string {
    return `display-message -p -t ${assertValidPaneTarget(target)} ${formatTmuxControlArg(HYDRATION_QUERY_FORMAT)}`
  },
  buildControlSendLiteralCommands,
  buildControlSendNamedKeyCommand,
  buildControlInterruptCommand(target: string): string {
    return buildControlSendNamedKeyCommand(target, 'C-c')
  },
  buildControlClearHistoryCommand(target: string): string {
    return `clear-history -t ${assertValidPaneTarget(target)}`
  },
} satisfies Pick<
  MultiplexerAdapter,
  | 'buildControlCapturePaneCommand'
  | 'buildControlHydrationQueryCommand'
  | 'buildControlSendLiteralCommands'
  | 'buildControlSendNamedKeyCommand'
  | 'buildControlInterruptCommand'
  | 'buildControlClearHistoryCommand'
>

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

export const TmuxAdapter: MultiplexerAdapter = {
  kind: 'tmux',
  clearHistoryMode: 'control',
  ...SHARED_CONTROL_COMMANDS,
  ...createSharedCliCommands(tmuxBaseArgs),

  buildExecEnv(_ctx, extraEnv) {
    return { env: { ...(extraEnv ?? {}) }, unsetEnv: [] }
  },

  buildNewSessionArgs(_ctx, params) {
    return buildTmuxNewSessionArgs(params)
  },

  buildRespawnPaneArgs(_ctx, params) {
    return buildCliRespawnPaneArgs(tmuxBaseArgs(params.ownerId), params, params.command, params.args)
  },

  buildControlAttachArgs(_ctx, ownerId, sessionName, options) {
    const argv = [...tmuxBaseArgs(ownerId), '-C', 'attach-session', '-t', assertValidSessionName(sessionName)]
    if (options?.pauseAfterSec !== undefined && options.pauseAfterSec > 0) {
      argv.push('-f', `pause-after=${Math.floor(options.pauseAfterSec)}`)
    }
    return argv
  },

  buildControlResizeCommand(cols, rows) {
    return `refresh-client -C ${clampCols(cols)}x${clampRows(rows)}`
  },

  parseListSessionsResult(stdout, stderr, exitCode) {
    return classifyListSessionsResult(stdout, stderr, exitCode, TMUX_EMPTY_LIST_SESSIONS_RE, 'tmux')
  },
}

export const PsmuxAdapter: MultiplexerAdapter = {
  kind: 'psmux',
  clearHistoryMode: 'exec',
  ...SHARED_CONTROL_COMMANDS,
  ...createSharedCliCommands(psmuxCliBaseArgs),

  buildExecEnv(ctx, extraEnv) {
    const dataDir = requirePsmuxField(ctx, 'dataDir')
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(extraEnv ?? {})) {
      // Managed keys and every PSMUX_DEFAULT_UNSET_ENV match are owned by the adapter: a caller env entry
      // would otherwise override the node-side `unsetEnv` removal (explicit env always wins).
      if (isPsmuxUnsetEnvKey(key)) continue
      env[key] = value
    }
    env['PSMUX_DATA_DIR'] = dataDir
    env['PSMUX_NO_WARM'] = '1'
    return { env, unsetEnv: PSMUX_DEFAULT_UNSET_ENV }
  },

  buildNewSessionArgs(ctx, params) {
    const configPath = requirePsmuxField(ctx, 'configPath')
    const resolved = requireResolvedWindowsCommand(params.command, params.args ?? [], ctx)
    const argv: string[] = [
      '-L', tmuxSocketName(params.ownerId), '-f', configPath,
      'new-session', '-d', '-s', assertValidSessionName(params.sessionName),
      '-c', params.cwd, '-x', String(clampCols(params.cols)), '-y', String(clampRows(params.rows)),
    ]
    appendEnvArgs(argv, params.env)
    argv.push('-P', '-F', '#{pane_id}')
    appendCommandArgs(argv, resolved?.command, resolved?.args)
    return argv
  },

  buildRespawnPaneArgs(ctx, params) {
    const resolved = requireResolvedWindowsCommand(params.command, params.args ?? [], ctx)
    return buildCliRespawnPaneArgs(psmuxCliBaseArgs(params.ownerId), params, resolved?.command, resolved?.args)
  },

  buildControlAttachArgs(_ctx, ownerId, sessionName) {
    // `-C` only: `-CC` wraps the stream in DCS 1000p framing without a trailing LF. pause-after is
    // deliberately ignored because psmux never emits %extended-output.
    return [...psmuxCliBaseArgs(ownerId), '-C', 'attach-session', '-t', assertValidSessionName(sessionName)]
  },

  buildControlResizeCommand(cols, rows) {
    return `refresh-client -C ${clampCols(cols)},${clampRows(rows)}`
  },

  parseListSessionsResult(stdout, stderr, exitCode) {
    return classifyListSessionsResult(stdout, stderr, exitCode, PSMUX_EMPTY_LIST_SESSIONS_RE, 'psmux')
  },
}

/** Select the adapter for a target node platform: `win32` -> psmux, every other platform -> tmux. */
export function getAdapter(platform: NodeJS.Platform): MultiplexerAdapter {
  return platform === 'win32' ? PsmuxAdapter : TmuxAdapter
}
