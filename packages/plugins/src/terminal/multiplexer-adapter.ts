/**
 * Stateless dual-backend multiplexer adapter (`tmux` on POSIX, `psmux` on native Windows).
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

export type TerminalBackendKind = 'tmux' | 'psmux'
export type TerminalBackendStatus = 'ready' | 'missing' | 'incompatible' | 'error'
export type TerminalArchitecture = 'x64' | 'arm64'

export interface NodeTerminalRuntimeContext {
  platform: NodeJS.Platform
  arch?: TerminalArchitecture
  backend: TerminalBackendKind
  binaryPath: string
  binDir?: string
  configPath?: string
  dataDir?: string
  defaultShell?: string
  osBuild?: number
  resolvedBinaries?: Readonly<Record<string, string>>
}

export type ParsedListSessionsResult = { kind: 'ok'; stdout: string } | { kind: 'empty' } | { kind: 'error'; message: string }
export type NewSessionParams = BuildNewSessionInput
export interface RespawnPaneParams { ownerId: string; target: string; cwd: string; env?: Record<string, string>; command?: string; args?: readonly string[] }
export interface ControlCapturePaneOptions { ansi?: boolean; startLine?: number | '-'; endLine?: number | '-' }
export interface ControlAttachOptions { pauseAfterSec?: number }
export interface ExecEnvSpec { env: Record<string, string>; unsetEnv: readonly string[] }

export interface MultiplexerAdapter {
  readonly kind: TerminalBackendKind
  readonly clearHistoryMode: 'control' | 'exec'
  buildExecEnv(ctx: NodeTerminalRuntimeContext, extraEnv?: Record<string, string>): ExecEnvSpec
  buildNewSessionArgs(ctx: NodeTerminalRuntimeContext, params: NewSessionParams): string[]
  buildSetOptionArgs(ctx: NodeTerminalRuntimeContext, ownerId: string, target: string, option: string, value: string, scope?: 'session' | 'window' | 'pane'): string[]
  buildRespawnPaneArgs(ctx: NodeTerminalRuntimeContext, params: RespawnPaneParams): string[]
  buildListSessionsArgs(ctx: NodeTerminalRuntimeContext, ownerId: string): string[]
  buildKillSessionArgs(ctx: NodeTerminalRuntimeContext, ownerId: string, sessionName: string): string[]
  buildClearHistoryArgs(ctx: NodeTerminalRuntimeContext, ownerId: string, sessionName: string): string[]
  buildControlAttachArgs(ctx: NodeTerminalRuntimeContext, ownerId: string, sessionName: string, options?: ControlAttachOptions): string[]
  buildControlResizeCommand(cols: number, rows: number): string
  buildControlCapturePaneCommand(target: string, opts?: ControlCapturePaneOptions): string
  buildControlHydrationQueryCommand(target: string): string
  buildControlSendLiteralCommands(target: string, input: Uint8Array | string, supportsHexUtf8: boolean, maxChunkBytes?: number): string[]
  buildControlSendNamedKeyCommand(target: string, key: string): string
  buildControlInterruptCommand(target: string): string
  buildControlClearHistoryCommand(target: string): string
  parseListSessionsResult(stdout: string, stderr: string, exitCode: number): ParsedListSessionsResult
}

export const WINDOWS_ABSOLUTE_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/])/
export const WINDOWS_NT_PREFIX_RE = /^\\\\[?.]/
export const PSMUX_DEFAULT_UNSET_ENV = ['PSMUX_*_DEBUG', 'PSMUX_LATENCY_LOG', 'TMUX', 'PSMUX', 'SHELL'] as const

const PSMUX_RESERVED_ENV_KEYS: ReadonlySet<string> = new Set(['PSMUX_DATA_DIR', 'PSMUX_NO_WARM'])
const PSMUX_UNSET_RES = PSMUX_DEFAULT_UNSET_ENV.map(
  (pat) => new RegExp(`^${pat.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*')}$`, 'i'),
)
const isPsmuxUnsetEnvKey = (key: string): boolean =>
  PSMUX_RESERVED_ENV_KEYS.has(key.toUpperCase()) || PSMUX_UNSET_RES.some((re) => re.test(key))

export type ResolvedWindowsCommand =
  | { kind: 'resolved'; command: string; args: readonly string[] }
  | { kind: 'unresolved'; reason: string }

const WINDOWS_SHIM_EXTENSIONS = ['.exe', '.cmd', '.bat', '.ps1'] as const
const isLaunchableWindowsPath = (value: string): boolean =>
  !WINDOWS_NT_PREFIX_RE.test(value) && WINDOWS_ABSOLUTE_PATH_RE.test(value) && WINDOWS_SHIM_EXTENSIONS.some((ext) => value.toLowerCase().endsWith(ext))

export function resolveWindowsCommand(command: string, args: readonly string[], ctx: NodeTerminalRuntimeContext): ResolvedWindowsCommand {
  const resolved = ctx.resolvedBinaries?.[command] ?? Object.entries(ctx.resolvedBinaries ?? {}).find(([k]) => k.toLowerCase() === command.toLowerCase())?.[1]
  const target = resolved && resolved.length > 0 ? resolved : command
  if (!isLaunchableWindowsPath(target)) {
    return {
      kind: 'unresolved',
      reason: resolved !== undefined
        ? `probe resolved '${command}' to '${resolved}', which is not an absolute .exe/.cmd/.bat/.ps1 path`
        : `'${command}' is not a known preset binary on this node and is not an absolute .exe/.cmd/.bat/.ps1 path; psmux never searches PATH (Windows npm shims need their absolute path)`,
    }
  }
  if (!/\.ps1$/i.test(target)) return { kind: 'resolved', command: target, args }
  return { kind: 'resolved', command: ctx.defaultShell ?? 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', target, ...args] }
}

function requireResolvedWindowsCommand(command: string | undefined, args: readonly string[], ctx: NodeTerminalRuntimeContext) {
  if (!command) return undefined
  const resolved = resolveWindowsCommand(command, args, ctx)
  if (resolved.kind === 'unresolved') {
    throw new HelmxError('validation_error', `Cannot launch preset command on Windows node: ${resolved.reason}`, 400, { command })
  }
  return resolved
}

const TMUX_EMPTY_LIST_RE = /no server running|no sessions|No such file or directory/i
const PSMUX_EMPTY_LIST_RE = /no server running on |no sessions/i

function classifyListSessions(stdout: string, stderr: string, exitCode: number, emptyRe: RegExp, bin: 'tmux' | 'psmux'): ParsedListSessionsResult {
  if (exitCode === 0) return { kind: 'ok', stdout }
  const text = `${stderr}\n${stdout}`.trim()
  return emptyRe.test(text) ? { kind: 'empty' } : { kind: 'error', message: text || `${bin} list-sessions exited with code ${exitCode}` }
}

const psmuxCliBaseArgs = (ownerId: string): string[] => ['-L', tmuxSocketName(ownerId), '-f', 'NUL']

const createSharedCli = (baseOf: (ownerId: string) => string[]) => ({
  buildSetOptionArgs(_ctx: NodeTerminalRuntimeContext, ownerId: string, target: string, option: string, value: string, scope: 'session' | 'window' | 'pane' = 'session'): string[] {
    const flag = scope === 'pane' ? ['-p'] : scope === 'window' ? ['-w'] : []
    return [...baseOf(ownerId), 'set-option', ...flag, '-t', assertValidPaneTarget(target), option, value]
  },
  buildListSessionsArgs: (_ctx: NodeTerminalRuntimeContext, ownerId: string): string[] => [...baseOf(ownerId), 'list-sessions', '-F', LIST_SESSIONS_FORMAT],
  buildKillSessionArgs: (_ctx: NodeTerminalRuntimeContext, ownerId: string, sessionName: string): string[] => [...baseOf(ownerId), 'kill-session', '-t', assertValidSessionName(sessionName)],
  buildClearHistoryArgs: (_ctx: NodeTerminalRuntimeContext, ownerId: string, sessionName: string): string[] => [...baseOf(ownerId), 'clear-history', '-t', assertValidSessionName(sessionName)],
})

function buildCliRespawn(base: readonly string[], params: Pick<RespawnPaneParams, 'target' | 'cwd' | 'env'>, command?: string, args?: readonly string[]): string[] {
  const argv = [...base, 'respawn-pane', '-k', '-t', assertValidPaneTarget(params.target), '-c', params.cwd]
  appendEnvArgs(argv, params.env)
  appendCommandArgs(argv, command, args)
  return argv
}

function requirePsmuxField(ctx: NodeTerminalRuntimeContext, key: 'configPath' | 'dataDir'): string {
  const value = ctx[key]
  if (!value) throw new HelmxError('terminal_psmux_unavailable', `psmux runtime context is missing '${key}'; run probe_node on node before using the terminal backend`, 500)
  return value
}

const SHARED_CONTROL = {
  buildControlCapturePaneCommand,
  buildControlHydrationQueryCommand: (target: string) => `display-message -p -t ${assertValidPaneTarget(target)} ${formatTmuxControlArg(HYDRATION_QUERY_FORMAT)}`,
  buildControlSendLiteralCommands,
  buildControlSendNamedKeyCommand,
  buildControlInterruptCommand: (target: string) => buildControlSendNamedKeyCommand(target, 'C-c'),
  buildControlClearHistoryCommand: (target: string) => `clear-history -t ${assertValidPaneTarget(target)}`,
}

export const TmuxAdapter: MultiplexerAdapter = {
  kind: 'tmux', clearHistoryMode: 'control', ...SHARED_CONTROL, ...createSharedCli(tmuxBaseArgs),
  buildExecEnv: (_ctx, extraEnv) => ({ env: { ...(extraEnv ?? {}) }, unsetEnv: [] }),
  buildNewSessionArgs: (_ctx, params) => buildTmuxNewSessionArgs(params),
  buildRespawnPaneArgs: (_ctx, params) => buildCliRespawn(tmuxBaseArgs(params.ownerId), params, params.command, params.args),
  buildControlAttachArgs(_ctx, ownerId, sessionName, options) {
    const argv = [...tmuxBaseArgs(ownerId), '-C', 'attach-session', '-t', assertValidSessionName(sessionName)]
    if (options?.pauseAfterSec !== undefined && options.pauseAfterSec > 0) argv.push('-f', `pause-after=${Math.floor(options.pauseAfterSec)}`)
    return argv
  },
  buildControlResizeCommand: (cols, rows) => `refresh-client -C ${clampCols(cols)}x${clampRows(rows)}`,
  parseListSessionsResult: (stdout, stderr, exitCode) => classifyListSessions(stdout, stderr, exitCode, TMUX_EMPTY_LIST_RE, 'tmux'),
}

export const PsmuxAdapter: MultiplexerAdapter = {
  kind: 'psmux', clearHistoryMode: 'exec', ...SHARED_CONTROL, ...createSharedCli(psmuxCliBaseArgs),
  buildExecEnv(ctx, extraEnv) {
    const dataDir = requirePsmuxField(ctx, 'dataDir')
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(extraEnv ?? {})) if (!isPsmuxUnsetEnvKey(k)) env[k] = v
    env['PSMUX_DATA_DIR'] = dataDir
    env['PSMUX_NO_WARM'] = '1'
    return { env, unsetEnv: PSMUX_DEFAULT_UNSET_ENV }
  },
  buildNewSessionArgs(ctx, params) {
    const configPath = requirePsmuxField(ctx, 'configPath')
    const resolved = requireResolvedWindowsCommand(params.command, params.args ?? [], ctx)
    const argv = ['-L', tmuxSocketName(params.ownerId), '-f', configPath, 'new-session', '-d', '-s', assertValidSessionName(params.sessionName), '-c', params.cwd, '-x', String(clampCols(params.cols)), '-y', String(clampRows(params.rows))]
    appendEnvArgs(argv, params.env)
    argv.push('-P', '-F', '#{pane_id}')
    appendCommandArgs(argv, resolved?.command, resolved?.args)
    return argv
  },
  buildRespawnPaneArgs(ctx, params) {
    const resolved = requireResolvedWindowsCommand(params.command, params.args ?? [], ctx)
    return buildCliRespawn(psmuxCliBaseArgs(params.ownerId), params, resolved?.command, resolved?.args)
  },
  buildControlAttachArgs: (_ctx, ownerId, sessionName) => [...psmuxCliBaseArgs(ownerId), '-C', 'attach-session', '-t', assertValidSessionName(sessionName)],
  buildControlResizeCommand: (cols, rows) => `refresh-client -C ${clampCols(cols)},${clampRows(rows)}`,
  parseListSessionsResult: (stdout, stderr, exitCode) => classifyListSessions(stdout, stderr, exitCode, PSMUX_EMPTY_LIST_RE, 'psmux'),
}

export const getAdapter = (platform: NodeJS.Platform): MultiplexerAdapter => (platform === 'win32' ? PsmuxAdapter : TmuxAdapter)
