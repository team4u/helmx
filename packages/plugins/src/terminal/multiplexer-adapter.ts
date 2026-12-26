/**
 * Stateless dual-backend multiplexer adapter (`tmux` on POSIX, `psmux` on native Windows).
 */
import { HelmxError } from '@helmx/protocol'
import { DEFAULT_TMUX_HISTORY_LIMIT } from './contracts.js'
import {
  HYDRATION_QUERY_FORMAT,
  LIST_SESSIONS_FORMAT,
  type ListedTmuxSession,
  assertValidPaneTarget,
  assertValidSessionName,
  buildControlCapturePaneCommand,
  buildControlSendLiteralCommands,
  buildControlSendNamedKeyCommand,
  clampCols,
  clampRows,
  formatTmuxControlArg,
  tmuxSocketName,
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
interface LaunchParams {
  ownerId: string
  cwd: string
  env?: Record<string, string>
  command?: string
  args?: readonly string[]
}
type NewSessionParams = LaunchParams & { sessionName: string; cols?: number; rows?: number }
type RespawnPaneParams = LaunchParams & { target: string }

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

function requirePsmuxField(ctx: NodeTerminalRuntimeContext, key: 'configPath' | 'dataDir'): string {
  const value = ctx[key]
  if (!value) throw new HelmxError('terminal_psmux_unavailable', `psmux runtime context is missing '${key}'; run probe_node on node before using the terminal backend`, 500)
  return value
}

function createAdapter(kind: TerminalBackendKind) {
  const windows = kind === 'psmux'
  const emptyList = windows ? /no server running on |no sessions/i : /no server running|no sessions|No such file or directory/i
  const base = (ownerId: string, config = windows ? 'NUL' : '/dev/null') => ['-L', tmuxSocketName(ownerId), '-f', config]

  function launch(ctx: NodeTerminalRuntimeContext, params: NewSessionParams | RespawnPaneParams): string[] {
    const create = 'sessionName' in params
    const config = windows && create ? requirePsmuxField(ctx, 'configPath') : undefined
    let { command, args } = params
    if (windows && command) {
      const resolved = resolveWindowsCommand(command, args ?? [], ctx)
      if (resolved.kind === 'unresolved') {
        throw new HelmxError('validation_error', `Cannot launch preset command on Windows node: ${resolved.reason}`, 400, { command })
      }
      command = resolved.command
      args = resolved.args
    }
    const argv = base(params.ownerId, config)
    if (create) {
      if (!windows) argv.push(
        'start-server', ';',
        'set-option', '-gw', 'remain-on-exit', 'on', ';',
        'set-option', '-g', 'history-limit', String(DEFAULT_TMUX_HISTORY_LIMIT), ';',
      )
      argv.push('new-session', '-d', '-s', assertValidSessionName(params.sessionName),
        '-c', params.cwd, '-x', String(clampCols(params.cols)), '-y', String(clampRows(params.rows)))
    } else {
      argv.push('respawn-pane', '-k', '-t', assertValidPaneTarget(params.target), '-c', params.cwd)
    }
    for (const [key, value] of Object.entries(params.env ?? {})) argv.push('-e', `${key}=${value}`)
    if (create) argv.push('-P', '-F', '#{pane_id}')
    if (command) argv.push('--', command, ...(args ?? []))
    return argv
  }

  return {
    kind, clearHistoryMode: windows ? 'exec' : 'control',
    buildExecEnv(ctx: NodeTerminalRuntimeContext, extraEnv?: Record<string, string>) {
      if (!windows) return extraEnv && Object.keys(extraEnv).length ? { env: { ...extraEnv } } : {}
      const dataDir = requirePsmuxField(ctx, 'dataDir')
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(extraEnv ?? {})) if (!isPsmuxUnsetEnvKey(k)) env[k] = v
      env['PSMUX_DATA_DIR'] = dataDir
      env['PSMUX_NO_WARM'] = '1'
      return { env, unsetEnv: PSMUX_DEFAULT_UNSET_ENV }
    },
    launch,
    buildSetOptionArgs(ownerId: string, target: string, option: string, value: string, scope: 'session' | 'window' | 'pane' = 'session') {
      const flag = scope === 'pane' ? ['-p'] : scope === 'window' ? ['-w'] : []
      return [...base(ownerId), 'set-option', ...flag, '-t', assertValidPaneTarget(target), option, value]
    },
    buildListSessionsArgs: (ownerId: string) => [...base(ownerId), 'list-sessions', '-F', LIST_SESSIONS_FORMAT],
    buildKillSessionArgs(ownerId: string, session: string | ListedTmuxSession) {
      // A tmux session ID survives renames and cannot select a replacement by name or prefix.
      const args = [...base(ownerId), 'kill-session', '-t']
      if (typeof session === 'string') return [...args, assertValidSessionName(session)]
      if (windows) return [...args, assertValidSessionName(session.sessionName)]
      if (!/^\$\d+$/.test(session.sessionId)) throw new HelmxError('validation_error', 'Invalid tmux session ID', 400)
      return [...args, session.sessionId]
    },
    buildClearHistoryArgs: (ownerId: string, name: string) => [...base(ownerId), 'clear-history', '-t', assertValidSessionName(name)],
    buildControlAttachArgs(ownerId: string, name: string, pauseAfterSec?: number) {
      const argv = [...base(ownerId), '-C', 'attach-session', '-t', assertValidSessionName(name)]
      if (!windows && pauseAfterSec !== undefined && pauseAfterSec > 0) argv.push('-f', `pause-after=${Math.floor(pauseAfterSec)}`)
      return argv
    },
    buildControlResizeCommand: (cols: number, rows: number) => `refresh-client -C ${clampCols(cols)}${windows ? ',' : 'x'}${clampRows(rows)}`,
    parseListSessionsResult(stdout: string, stderr: string, exitCode: number): ParsedListSessionsResult {
      if (exitCode === 0) return { kind: 'ok', stdout }
      const text = `${stderr}\n${stdout}`.trim()
      return emptyList.test(text) ? { kind: 'empty' } : { kind: 'error', message: text || `${kind} list-sessions exited with code ${exitCode}` }
    },
    buildControlCapturePaneCommand,
    buildControlHydrationQueryCommand: (target: string) => `display-message -p -t ${assertValidPaneTarget(target)} ${formatTmuxControlArg(HYDRATION_QUERY_FORMAT)}`,
    buildControlSendLiteralCommands,
    buildControlSendNamedKeyCommand,
    buildControlInterruptCommand: (target: string) => buildControlSendNamedKeyCommand(target, 'C-c'),
    buildControlClearHistoryCommand: (target: string) => `clear-history -t ${assertValidPaneTarget(target)}`,
  } as const
}

export type MultiplexerAdapter = ReturnType<typeof createAdapter>
export const TmuxAdapter = createAdapter('tmux')
export const PsmuxAdapter = createAdapter('psmux')
export const getAdapter = (platform: NodeJS.Platform): MultiplexerAdapter => (platform === 'win32' ? PsmuxAdapter : TmuxAdapter)
