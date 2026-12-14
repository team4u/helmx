/**
 * Stateless dual-backend multiplexer adapter for `builtin:terminal`.
 *
 * Everything in this module is a pure function of its inputs: no local or remote file system I/O, no
 * process spawning, no Hub state. The Hub passes an immutable `NodeTerminalRuntimeContext` (produced by
 * the Windows node `probe`, see `buildWindowsProbeScript` / `parseWindowsProbeJson`) and receives argv,
 * env and control-mode command strings that are executed verbatim.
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
 * - The managed binary must keep the image name `psmux.exe` (psmux finds its own server by image name).
 */
import { Buffer } from 'node:buffer'
import { HelmxError } from '@helmx/protocol'
import { isAllowedNamedKey, LITERAL_CHUNK_MAX_BYTES } from './contracts.js'
import {
  LIST_SESSIONS_FORMAT,
  assertValidPaneTarget,
  buildAttachControlArgs,
  buildControlCapturePaneCommand,
  buildControlClearHistoryCommand,
  buildControlHydrationQueryCommand,
  buildControlResizeCommand,
  buildControlSendNamedKeyCommand,
  buildKillSessionArgs as tmuxKillSessionArgs,
  buildListSessionsArgs as tmuxListSessionsArgs,
  buildNewSessionArgs as tmuxNewSessionArgs,
  buildRespawnPaneArgs as tmuxRespawnPaneArgs,
  buildSetOptionArgs as tmuxSetOptionArgs,
  clampCols,
  clampRows,
  formatTmuxControlArg,
  tmuxBaseArgs,
} from './tmux-commands.js'

// ---------------------------------------------------------------------------
// Types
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

export interface NewSessionParams {
  ownerId: string
  sessionName: string
  cwd: string
  cols?: number
  rows?: number
  env?: Record<string, string>
  command?: string
  args?: readonly string[]
}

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

// ---------------------------------------------------------------------------
// Identifier validation
// ---------------------------------------------------------------------------

const OWNER_ID_MIN_LENGTH = 4
const OWNER_ID_MAX_LENGTH = 48
const SESSION_NAME_MAX_LENGTH = 64
const OWNER_ID_PATTERN = /^[A-Za-z0-9_-]{4,48}$/
const SESSION_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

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

export { assertValidPaneTarget }

/** `-L` namespace shared by both backends: `helmx-<ownerId>`. */
export function namespaceSocketName(ownerId: string): string {
  return `helmx-${assertValidOwnerId(ownerId)}`
}

// ---------------------------------------------------------------------------
// psmux version whitelist gate & candidate selection
// ---------------------------------------------------------------------------

/**
 * The only `3.4.0` builds allowed to run: upstream `marlocarlo/psmux` master `bfa1503cda`, which contains
 * every control-mode and safety fix the adapter relies on (`642db5e` no plaintext debug log, `5f397605`
 * `send-keys -H` no longer times out, `7da61c5d` `capture-pane` / `cursor_flag`, `014ad925`/`a1dd1a9a`
 * `C-c` + `respawn-pane -k`, `17345de0` Win10 conhost keys). The official `v3.4.0` (`20aa1d7`) has none.
 */
export const APPROVED_3_4_0_COMMITS: readonly string[] = ['bfa1503cda5f10b87d168af7f51c2f7564447c07']

/** Short spelling of the approved commit, used for the managed directory name and install hints. */
export const APPROVED_3_4_0_SHORT_COMMIT = APPROVED_3_4_0_COMMITS[0]!.slice(0, 7)

export const PSMUX_EXECUTABLE_NAME = 'psmux.exe'

/** Windows drive-absolute (`C:\...`) or UNC (`\\server\share\...`) path, either separator. */
export const WINDOWS_ABSOLUTE_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/])/
/** NT device / extended-length prefixes are never launchable commands (`\\?\`, `\\.\`). */
export const WINDOWS_NT_PREFIX_RE = /^\\\\[?.]/

/**
 * The image name must stay exactly `psmux.exe`: psmux looks its own server up by image name, so a renamed
 * binary (`psmux-custom.exe`) starts a server it can never find again. Applies to `HELMX_PSMUX_PATH` too.
 */
function hasPsmuxExecutableBasename(path: string): boolean {
  // Split on both separators without a platform-dependent `path` module (Hub may be POSIX while the node is win32).
  const basename = path.slice(Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1)
  return basename.toLowerCase() === PSMUX_EXECUTABLE_NAME
}

/**
 * `HELMX_PSMUX_PATH` acceptance rule, shared by the node script's documented contract and the Hub parser:
 * the value must be an absolute drive / UNC path whose image name is exactly `psmux.exe`.
 *
 * A relative or drive-relative override is refused because later `psmux` commands run with the terminal
 * session's `cwd`: the probe would validate one file while the session launches another (or fails).
 * NT device / extended-length prefixes are refused as well.
 */
export function isValidPsmuxOverridePath(path: string): boolean {
  if (WINDOWS_NT_PREFIX_RE.test(path)) return false
  if (!WINDOWS_ABSOLUTE_PATH_RE.test(path)) return false
  return hasPsmuxExecutableBasename(path)
}

/**
 * Managed binary layout: `<binDir>\psmux-<commitOrVer>-<arch>\psmux.exe`. The image name must stay
 * `psmux.exe` — psmux looks its server up by image name, so a renamed `psmux-<commit>-x64.exe` starts a
 * server it can never find again.
 */
export const PSMUX_MANAGED_BIN_SUBDIR_PATTERN = 'psmux-<commitOrVer>-<arch>'

/**
 * Recognised managed layout: `psmux-<commitOrVer>-<arch>` where `<commitOrVer>` is a prefix (>= 7 hex
 * chars) of an approved commit — the on-device Spike installed `psmux-bfa1503c-x64`, so a longer prefix
 * than `APPROVED_3_4_0_SHORT_COMMIT` must be recognised too — or a release version, and `<arch>` is the
 * node architecture. Any other directory name is outside the managed layout and is never touched.
 */
const MANAGED_DIR_NAME_PATTERN = /^psmux-((?:[0-9a-f]{7,40})|v?\d+\.\d+\.\d+)-(x64|arm64)$/

/** Exported so tests can lock the recognised layout against the same source the probe script uses. */
export const PSMUX_MANAGED_DIR_NAME_PATTERN_SOURCE = MANAGED_DIR_NAME_PATTERN.source

export const WINDOWS_FALLBACK_SHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

/** An approved commit is accepted as a prefix of at least 7 lowercase hex characters. */
const HEX_COMMIT_PREFIX_RE = /^[0-9a-f]{7,40}$/

export interface ParsedPsmuxVersion {
  /** The `psmux ...` version line (the `tmux ...` line printed above it is dropped). */
  raw: string
  semver: string
  major: number
  minor: number
  patch: number
  commit?: string
  buildDate?: string
}

/**
 * Parse `psmux -V`. The Windows build prints two lines (`tmux 3.4.0` then `psmux 3.4.0 (<commit> <date>)`);
 * only the `psmux` line is authoritative because the `tmux.exe` alias hides the commit.
 */
export function parsePsmuxVersionOutput(raw: string): ParsedPsmuxVersion | undefined {
  const psmuxLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^psmux\s+\d/i.test(line))
  if (psmuxLine === undefined) return undefined
  const match = psmuxLine.match(/^psmux\s+(\d+)\.(\d+)\.(\d+)(?:\s*\(([^)]*)\))?\s*$/i)
  if (!match) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (![major, minor, patch].every((n) => Number.isSafeInteger(n))) return undefined
  const [commit = '', buildDate = ''] = (match[4] ?? '').trim().split(/\s+/)
  return {
    raw: psmuxLine,
    semver: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    ...(commit.length > 0 ? { commit } : {}),
    ...(buildDate.length > 0 ? { buildDate } : {}),
  }
}

/**
 * Whitelist gate. `>= 3.4.1` is a verified upstream release; `3.4.0` only passes with an approved commit
 * prefix. Everything else — `3.4.0` without a commit, an unknown commit, an older version — is
 * `incompatible`. There is deliberately no blacklist and no date-based acceptance.
 */
export function evaluatePsmuxVersion(parsed: ParsedPsmuxVersion | undefined): TerminalBackendStatus {
  if (parsed === undefined) return 'incompatible'
  if (parsed.major > 3 || (parsed.major === 3 && (parsed.minor > 4 || (parsed.minor === 4 && parsed.patch >= 1)))) {
    return 'ready'
  }
  if (parsed.major === 3 && parsed.minor === 4 && parsed.patch === 0) {
    const commit = (parsed.commit ?? '').toLowerCase()
    if (HEX_COMMIT_PREFIX_RE.test(commit) && APPROVED_3_4_0_COMMITS.some((approved) => approved.startsWith(commit))) {
      return 'ready'
    }
  }
  return 'incompatible'
}

export interface PsmuxCandidate {
  path: string
  /** `path`: found on `PATH`; `managed`: under `<binDir>\psmux-*\psmux.exe`; `override`: `HELMX_PSMUX_PATH`. */
  source: 'path' | 'managed' | 'override'
  exists: boolean
  versionOutput?: string
  exitCode?: number
  error?: string
}

export type PsmuxCandidateSelection =
  | { kind: 'selected'; candidate: PsmuxCandidate; version: ParsedPsmuxVersion }
  | { kind: 'missing' }
  | { kind: 'incompatible'; candidate?: PsmuxCandidate; version?: ParsedPsmuxVersion }

interface RankedCandidate {
  candidate: PsmuxCandidate
  version: ParsedPsmuxVersion
}

function semverRank(version: ParsedPsmuxVersion): number {
  return version.major * 1_000_000 + version.minor * 1_000 + version.patch
}

function compareRanked(a: RankedCandidate, b: RankedCandidate): number {
  const semverDiff = semverRank(b.version) - semverRank(a.version)
  if (semverDiff !== 0) return semverDiff
  const sourceDiff = Number(b.candidate.source === 'path') - Number(a.candidate.source === 'path')
  if (sourceDiff !== 0) return sourceDiff
  return (Date.parse(b.version.buildDate ?? '') || 0) - (Date.parse(a.version.buildDate ?? '') || 0)
}

const UNKNOWN_VERSION: ParsedPsmuxVersion = { raw: '', semver: '0.0.0', major: 0, minor: 0, patch: 0 }

/**
 * Pick the `psmux.exe` to use.
 *
 * A candidate only reaches the version gate when `psmux -V` provably succeeded (`exitCode === 0`): a
 * build that prints a whitelisted version but exits non-zero, or whose exit code could not be determined,
 * is treated as unverified and never `ready`.
 *
 * With `envOverridePath` the selection is fail-closed: only that exact candidate is considered and a
 * missing or unapproved build is reported as such — it is never replaced by another candidate.
 *
 * Otherwise the approved candidate with the highest version wins; ties prefer `source === 'path'` over
 * `'managed'`, then the newer `buildDate`. Unapproved candidates never win; if nothing is approved but
 * some candidate exists, the best failed one is reported for diagnostics.
 */
export function selectBestPsmuxCandidate(
  candidates: readonly PsmuxCandidate[],
  envOverridePath?: string,
): PsmuxCandidateSelection {
  const override = envOverridePath?.trim() ?? ''
  if (override.length > 0) {
    const candidate = candidates.find((c) => c.path.toLowerCase() === override.toLowerCase())
    if (candidate === undefined || !candidate.exists) return { kind: 'missing' }
    const version = parsePsmuxVersionOutput(candidate.versionOutput ?? '')
    return candidate.exitCode === 0 && evaluatePsmuxVersion(version) === 'ready'
      ? { kind: 'selected', candidate, version: version! }
      : { kind: 'incompatible', candidate, ...(version !== undefined ? { version } : {}) }
  }

  const approved: RankedCandidate[] = []
  const failed: RankedCandidate[] = []
  for (const candidate of candidates) {
    if (!candidate.exists) continue
    const version = parsePsmuxVersionOutput(candidate.versionOutput ?? '')
    const ranked: RankedCandidate = { candidate, version: version ?? UNKNOWN_VERSION }
    if (candidate.exitCode === 0 && version !== undefined && evaluatePsmuxVersion(version) === 'ready') {
      approved.push(ranked)
    } else {
      failed.push(ranked)
    }
  }
  if (approved.length > 0) {
    approved.sort(compareRanked)
    return { kind: 'selected', candidate: approved[0]!.candidate, version: approved[0]!.version }
  }
  if (failed.length > 0) {
    failed.sort(compareRanked)
    const best = failed[0]!
    return {
      kind: 'incompatible',
      candidate: best.candidate,
      ...(best.version !== UNKNOWN_VERSION ? { version: best.version } : {}),
    }
  }
  return { kind: 'missing' }
}

// ---------------------------------------------------------------------------
// Managed psmux config
// ---------------------------------------------------------------------------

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

/** Environment keys the adapter owns; callers can never override them through `extraEnv`. */
const PSMUX_RESERVED_ENV_KEYS: ReadonlySet<string> = new Set(['PSMUX_DATA_DIR', 'PSMUX_NO_WARM'])

function escapeConfigValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * Managed `psmux.conf` loaded with `-f` on `new-session`. Every option is written as `set -g <opt> <val>`:
 * psmux silently ignores bare `option value` lines, which would leave `remain-on-exit` at its default and
 * drop the session as soon as the shell exits.
 */
export function buildManagedPsmuxConfig(defaultShell: string): string {
  const shell = defaultShell.trim()
  if (shell.length === 0 || /[\r\n]/.test(shell)) {
    throw new HelmxError('validation_error', 'defaultShell must be a non-empty single-line shell path', 400)
  }
  return [
    '# Generated by helmx builtin:terminal - do not edit, the node probe rewrites it.',
    '# Every option must be `set -g <opt> <val>`: psmux silently ignores bare option lines.',
    'set -g warm off',
    `set -g default-shell "${escapeConfigValue(shell)}"`,
    'set -g default-terminal "xterm-256color"',
    'set -g escape-time 10',
    'set -g history-limit 10000',
    'set -g status off',
    'set -g remain-on-exit on',
    'set -g focus-events on',
    'set -g mouse off',
    'set -g allow-passthrough off',
    'set -g claude-code-fix-tty off',
    'set -g conpty-host auto',
    '',
  ].join('\n')
}

/** Recommended install location for the approved build: `<binDir>\psmux-bfa1503-<arch>\psmux.exe`. */
export function recommendedManagedPsmuxPath(binDir: string | undefined, arch: TerminalArchitecture): string {
  const root = binDir ?? '<nodeDataDir>\\terminal\\bin'
  return `${root}\\psmux-${APPROVED_3_4_0_SHORT_COMMIT}-${arch}\\${PSMUX_EXECUTABLE_NAME}`
}

// ---------------------------------------------------------------------------
// Windows node probe script & result parser
// ---------------------------------------------------------------------------

const PROBE_BINARY_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/

function psSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

export interface WindowsProbeScript {
  /** argv for `powershell.exe`: the script travels as a UTF-16LE base64 `-EncodedCommand` (no `cmd.exe` quoting). */
  args: string[]
  script: string
}

/**
 * PowerShell script run once on the Windows node by `probe`. It prints a single-line JSON object with the
 * runtime directories, the real machine architecture, every `psmux.exe` candidate together with its `-V`
 * output, the default shell and the resolved absolute paths of the preset binaries. When any candidate
 * exists it also (best-effort) creates the managed `psmux-data` directory and atomically rewrites
 * `psmux.conf` when its content changed.
 */
export function buildWindowsProbeScript(probeBinaries: readonly string[]): WindowsProbeScript {
  const safeBinaries: string[] = []
  for (const bin of probeBinaries) {
    const trimmed = bin.trim()
    if (PROBE_BINARY_NAME_RE.test(trimmed) && !safeBinaries.includes(trimmed)) safeBinaries.push(trimmed)
  }
  const configTemplate = buildManagedPsmuxConfig('__HELMX_DEFAULT_SHELL__')
  const script = [
    '$ErrorActionPreference = "Continue"',
    '$ProgressPreference = "SilentlyContinue"',
    `$fallbackShell = ${psSingleQuoted(WINDOWS_FALLBACK_SHELL)}`,
    `$approvedDirPattern = ${psSingleQuoted(MANAGED_DIR_NAME_PATTERN.source)}`,
    `$approvedCommitPrefixes = @(${[APPROVED_3_4_0_COMMITS[0]!.slice(0, 7)].map(psSingleQuoted).join(', ')})`,
    `$psmuxExeName = ${psSingleQuoted(PSMUX_EXECUTABLE_NAME)}`,
    '$overrideRejected = $false',
    '$overrideRejectedPath = $null',
    '$candidates = New-Object System.Collections.ArrayList',
    'function Add-Candidate([string] $path, [string] $source) {',
    '  if ([string]::IsNullOrWhiteSpace($path)) { return }',
    '  $exists = $false',
    '  try { $exists = Test-Path -LiteralPath $path -PathType Leaf -ErrorAction SilentlyContinue } catch { $exists = $false }',
    "  $versionOutput = ''",
    '  $exitCode = $null',
    '  $probeError = $null',
    '  if ($exists) {',
    '    try {',
    '      $lines = @(& $path -V 2>&1 | ForEach-Object { "$_" })',
    '      $exitCode = $LASTEXITCODE',
    '      $versionOutput = ($lines -join "`n").Trim()',
    '    } catch { $probeError = "$_" }',
    '  }',
    '  $candidates.Add([pscustomobject]@{ path = $path; source = $source; exists = $exists; versionOutput = $versionOutput; exitCode = $exitCode; error = $probeError }) | Out-Null',
    '}',
    '# A managed directory is deleted only when it provably holds NO working psmux.exe: a directory that',
    '# matches the layout but is empty, or whose binary fails `-V`, is stale. Directories outside the',
    '# layout are never touched, and a working binary is kept even when another build wins selection.',
    'function Test-ManagedLayout($subdir) {',
    '  if ($subdir.Name -notmatch $approvedDirPattern) { return $false }',
    '  $token = $Matches[1]',
    "  if ($token -match '^v?\\d+\\.\\d+\\.\\d+$') { return $true }",
    '  foreach ($prefix in $approvedCommitPrefixes) { if ($token.StartsWith($prefix)) { return $true } }',
    '  return $false',
    '}',
    'function Test-StaleManagedDir($subdir) {',
    '  if (-not (Test-ManagedLayout $subdir)) { return $false }',
    "  $managedExe = Join-Path $subdir.FullName 'psmux.exe'",
    '  if (-not (Test-Path -LiteralPath $managedExe -PathType Leaf)) { return $true }',
    '  foreach ($c in $candidates) {',
    "    if ($c.path -eq $managedExe) { return -not ($c.exitCode -eq 0 -and $c.versionOutput -match 'psmux\\s+\\d') }",
    '  }',
    '  return $false',
    '}',
    '',
    '$nodeDataDir = $env:HELMX_DATA_DIR',
    "if ([string]::IsNullOrWhiteSpace($nodeDataDir)) { $nodeDataDir = Join-Path $env:USERPROFILE '.helmx' }",
    "$terminalDir = Join-Path $nodeDataDir 'terminal'",
    "$binDir = Join-Path $terminalDir 'bin'",
    "$dataDir = Join-Path $terminalDir 'psmux-data'",
    "$configPath = Join-Path $terminalDir 'psmux.conf'",
    '',
    '$rawArch = $env:PROCESSOR_ARCHITEW6432',
    'if ([string]::IsNullOrWhiteSpace($rawArch)) { $rawArch = $env:PROCESSOR_ARCHITECTURE }',
    '# Only the two supported architectures are mapped; anything else stays empty so the Hub refuses it',
    '# instead of silently pretending an unknown / unsupported machine is x64.',
    '$arch = ""',
    "if ($rawArch -eq 'AMD64') { $arch = 'x64' }",
    "if ($rawArch -eq 'ARM64') { $arch = 'arm64' }",
    '$osBuild = [System.Environment]::OSVersion.Version.Build',
    '',
    '# PowerShell 7 is preferred; Windows PowerShell 5.1 (always present) is the fallback.',
    '$defaultShell = $null',
    "$pwsh = Get-Command pwsh.exe -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source } | Select-Object -First 1",
    'if ($null -ne $pwsh) { $defaultShell = $pwsh.Source }',
    'if ([string]::IsNullOrWhiteSpace($defaultShell) -and (Test-Path -LiteralPath $fallbackShell -PathType Leaf)) { $defaultShell = $fallbackShell }',
    '',
    '# Same inherited-variable hygiene as the Hub-side exec pipe, so `-V` never revives plaintext debug logs.',
    `$unsetNames = @(${PSMUX_DEFAULT_UNSET_ENV.map(psSingleQuoted).join(', ')})`,
    'Get-ChildItem Env: | ForEach-Object {',
    '  $envName = $_.Name',
    '  foreach ($pattern in $unsetNames) {',
    '    if ($pattern.Contains("*")) { if ($envName -like $pattern) { Remove-Item "Env:$envName" -ErrorAction SilentlyContinue } }',
    '    elseif ($envName -eq $pattern) { Remove-Item "Env:$envName" -ErrorAction SilentlyContinue }',
    '  }',
    '}',
    '',
    '# HELMX_PSMUX_PATH is fail-closed: when set, nothing else is probed.',
    '$envOverridePath = $env:HELMX_PSMUX_PATH',
    'if ($null -ne $envOverridePath) { $envOverridePath = $envOverridePath.Trim() }',
    'if (-not [string]::IsNullOrWhiteSpace($envOverridePath)) {',
    '  # The override must be an absolute drive / UNC path: a relative value would resolve against the',
    '  # terminal session cwd later, so the probe could validate one file and the session launch another.',
    '  $overrideIsAbsolute = $false',
    '  if ($envOverridePath -match \'^[a-zA-Z]:[\\\\/]\' -or $envOverridePath -match \'^\\\\\\\\[^\\\\/]+[\\\\/]\') { $overrideIsAbsolute = $true }',
    '  if ($envOverridePath -match \'^\\\\\\\\[?.]\') { $overrideIsAbsolute = $false }',
    '  # The image name must also stay psmux.exe: a renamed binary starts a server it can never find again.',
    '  $overrideName = Split-Path -Leaf $envOverridePath',
    '  if ((-not $overrideIsAbsolute) -or ($overrideName -ne $psmuxExeName)) {',
    '    $envOverridePath = $null',
    "    $overrideRejected = $true",
    '    $overrideRejectedPath = $env:HELMX_PSMUX_PATH',
    '  } else {',
    "    Add-Candidate $envOverridePath 'override'",
    '  }',
    '} else {',
    '  $envOverridePath = $null',
    '  # Only psmux.exe is probed; the tmux.exe alias hides the commit and can never pass the gate.',
    "  $onPath = Get-Command psmux.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1",
    "  if ($null -ne $onPath -and $onPath.Source) { Add-Candidate $onPath.Source 'path' }",
    '  if (Test-Path -LiteralPath $binDir -PathType Container) {',
    "    $subdirs = @(Get-ChildItem -LiteralPath $binDir -Directory -Filter 'psmux-*' -ErrorAction SilentlyContinue | Sort-Object -Name -Descending)",
    '    foreach ($subdir in $subdirs) {',
    "      $managedExe = Join-Path $subdir.FullName 'psmux.exe'",
    "      if (Test-Path -LiteralPath $managedExe -PathType Leaf) { Add-Candidate $managedExe 'managed' }",
    '    }',
    '    # Best-effort cleanup: only managed-layout directories that hold no working psmux.exe (empty or',
    '    # broken) are removed. A working binary is never deleted, whatever other build is selected, and a',
    '    # binary that is in use stays locked on Windows and silently survives.',
    '    foreach ($subdir in $subdirs) {',
    '      if (Test-StaleManagedDir $subdir) {',
    '        try { Remove-Item -LiteralPath $subdir.FullName -Recurse -Force -ErrorAction Stop } catch { }',
    '      }',
    '    }',
    '  }',
    '}',
    '',
    '$installedBinaries = @{}',
    '$resolvedBinaries = @{}',
    `$probeNames = @(${safeBinaries.map(psSingleQuoted).join(', ')})`,
    'foreach ($name in $probeNames) {',
    '  $found = @(Get-Command $name -All -ErrorAction SilentlyContinue | ForEach-Object {',
    '    $candidatePath = $_.Path',
    '    if ([string]::IsNullOrWhiteSpace($candidatePath)) { $candidatePath = $_.Source }',
    '    if (-not [string]::IsNullOrWhiteSpace($candidatePath)) { $candidatePath }',
    '  } | Select-Object -Unique)',
    '  $installedBinaries[$name] = ($found.Count -gt 0)',
    '  $resolved = $null',
    "  foreach ($ext in @('.exe', '.cmd', '.bat', '.ps1')) {",
    '    $hit = $found | Where-Object { $_.EndsWith($ext, [System.StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1',
    '    if ($null -ne $hit) { $resolved = $hit; break }',
    '  }',
    '  if ($null -ne $resolved) { $resolvedBinaries[$name] = $resolved }',
    '}',
    '',
    '$configError = $null',
    'if (@($candidates | Where-Object { $_.exists }).Count -gt 0) {',
    '  try {',
    '    [System.IO.Directory]::CreateDirectory($dataDir) | Out-Null',
    '    $shellForConfig = $defaultShell',
    '    if ([string]::IsNullOrWhiteSpace($shellForConfig)) { $shellForConfig = $fallbackShell }',
    "    $configTemplate = @'",
    ...configTemplate.split('\n'),
    "'@",
    '    $configTemplate = $configTemplate -replace "`r`n", "`n"',
    '    $bs = [string][char]92',
    '    $dq = [string][char]34',
    '    $escapedShell = $shellForConfig.Replace($bs, $bs + $bs).Replace($dq, $bs + $dq)',
    "    $configText = $configTemplate.Replace('__HELMX_DEFAULT_SHELL__', $escapedShell)",
    '    $expected = [System.Text.Encoding]::UTF8.GetBytes($configText)',
    '    $sha = [System.Security.Cryptography.SHA256]::Create()',
    '    try {',
    '      $unchanged = $false',
    "      $expectedHash = ([System.BitConverter]::ToString($sha.ComputeHash($expected))).Replace('-', '').ToLowerInvariant()",
    '      if ([System.IO.File]::Exists($configPath)) {',
    '        try {',
    '          $currentBytes = [System.IO.File]::ReadAllBytes($configPath)',
    "          $currentHash = ([System.BitConverter]::ToString($sha.ComputeHash($currentBytes))).Replace('-', '').ToLowerInvariant()",
    '          $unchanged = ($currentHash -eq $expectedHash)',
    '        } catch { $unchanged = $false }',
    '      }',
    '    } finally { $sha.Dispose() }',
    '    if (-not $unchanged) {',
    '      $tempPath = "$configPath.$PID.tmp"',
    '      [System.IO.File]::WriteAllBytes($tempPath, $expected)',
    '      Move-Item -LiteralPath $tempPath -Destination $configPath -Force',
    '    }',
    '  } catch { $configError = "$_" }',
    '}',
    '',
    '$result = [ordered]@{',
    '  arch = $arch',
    '  osBuild = $osBuild',
    '  binDir = $binDir',
    '  dataDir = $dataDir',
    '  configPath = $configPath',
    '  defaultShell = $defaultShell',
    '  envOverridePath = $envOverridePath',
    '  overrideRejected = $overrideRejected',
    '  overrideRejectedPath = $overrideRejectedPath',
    '  candidates = @($candidates)',
    '  installedBinaries = $installedBinaries',
    '  resolvedBinaries = $resolvedBinaries',
    '  configError = $configError',
    '}',
    '$result | ConvertTo-Json -Depth 6 -Compress',
    '',
  ].join('\n')

  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return { args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], script }
}

/** Structured Windows probe result for `probe_node` and the manager's runtime context. */
export interface WindowsProbeResult {
  status: TerminalBackendStatus
  available: boolean
  /** Absent when the node reported an unsupported / unknown architecture. */
  arch?: TerminalArchitecture
  /** Windows OS build number (ConPTY capability diagnostics). */
  osBuild?: number
  version?: string
  buildCommit?: string
  buildDate?: string
  defaultShell?: string
  managedBinDir?: string
  installHint?: string
  errorCode?: string
  errorMessage?: string
  installedBinaries: Record<string, boolean>
  probedAt: number
  /** Present only when `status === 'ready'`. */
  runtimeContext?: NodeTerminalRuntimeContext
}

interface RawProbeJson {
  arch?: unknown
  osBuild?: unknown
  binDir?: unknown
  dataDir?: unknown
  configPath?: unknown
  defaultShell?: unknown
  envOverridePath?: unknown
  candidates?: unknown
  installedBinaries?: unknown
  resolvedBinaries?: unknown
  configError?: unknown
  overrideRejected?: unknown
  overrideRejectedPath?: unknown
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asStringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val === 'string' && val.length > 0) out[key] = val
  }
  return out
}

function asBooleanRecord(value: unknown): Record<string, boolean> {
  if (typeof value !== 'object' || value === null) return {}
  const out: Record<string, boolean> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val === 'boolean') out[key] = val
  }
  return out
}

function parseRawCandidate(item: unknown): PsmuxCandidate | undefined {
  if (typeof item !== 'object' || item === null) return undefined
  const raw = item as Record<string, unknown>
  const path = asString(raw['path'])
  if (path === undefined) return undefined
  const source = raw['source'] === 'path' || raw['source'] === 'managed' || raw['source'] === 'override' ? raw['source'] : 'managed'
  const versionOutput = asString(raw['versionOutput'])
  const error = asString(raw['error'])
  return {
    path,
    source,
    exists: raw['exists'] === true,
    ...(versionOutput !== undefined ? { versionOutput } : {}),
    ...(typeof raw['exitCode'] === 'number' ? { exitCode: raw['exitCode'] } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

function probeError(
  partial: Pick<WindowsProbeResult, 'arch' | 'installedBinaries' | 'managedBinDir' | 'defaultShell' | 'probedAt'>,
  errorCode: string,
  errorMessage: string,
): WindowsProbeResult {
  return { ...partial, status: 'error', available: false, errorCode, errorMessage }
}

/**
 * Map the node's `PROCESSOR_ARCHITEW6432` / `PROCESSOR_ARCHITECTURE` value onto a supported architecture.
 * Only `AMD64` and `ARM64` are supported; anything else (including `x86`, an empty value or a corrupted
 * field) returns `undefined` so the caller fails closed instead of pretending the machine is x64.
 */
function parseProbeArchitecture(raw: unknown): TerminalArchitecture | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toUpperCase()
  if (normalized === 'X64' || normalized === 'AMD64') return 'x64'
  if (normalized === 'ARM64') return 'arm64'
  return undefined
}

/**
 * Parse the single-line JSON printed by `buildWindowsProbeScript` and run the whitelist gate. The
 * `runtimeContext` is produced only for `status === 'ready'`.
 */
export function parseWindowsProbeJson(stdout: string, probedAt = Date.now()): WindowsProbeResult {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith('{') && l.endsWith('}'))
  const unprobed = { installedBinaries: {}, probedAt }
  if (line === undefined) {
    return probeError(unprobed, 'terminal_probe_failed', 'Windows terminal probe returned no JSON result.')
  }

  let parsed: RawProbeJson
  try {
    parsed = JSON.parse(line) as RawProbeJson
  } catch (err) {
    return probeError(
      unprobed,
      'terminal_probe_failed',
      `Windows terminal probe returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const arch = parseProbeArchitecture(parsed.arch)
  const osBuild = typeof parsed.osBuild === 'number' && Number.isFinite(parsed.osBuild) ? parsed.osBuild : undefined
  const binDir = asString(parsed.binDir)
  const dataDir = asString(parsed.dataDir)
  const configPath = asString(parsed.configPath)
  const defaultShell = asString(parsed.defaultShell)
  const envOverridePath = asString(parsed.envOverridePath)
  const configError = asString(parsed.configError)
  const installedBinaries = asBooleanRecord(parsed.installedBinaries)
  const resolvedBinaries = asStringRecord(parsed.resolvedBinaries)
  const candidates: PsmuxCandidate[] = Array.isArray(parsed.candidates)
    ? parsed.candidates.flatMap((item) => {
        const candidate = parseRawCandidate(item)
        return candidate === undefined ? [] : [candidate]
      })
    : []
  const common = {
    ...(arch !== undefined ? { arch } : {}),
    ...(osBuild !== undefined ? { osBuild } : {}),
    ...(defaultShell !== undefined ? { defaultShell } : {}),
    ...(binDir !== undefined ? { managedBinDir: binDir } : {}),
    installedBinaries,
    probedAt,
  }

  // An unknown / unsupported architecture is refused before any install hint or runtime context is
  // produced: it would otherwise advertise an x64 binary for a machine that cannot run it.
  if (arch === undefined) {
    return probeError(
      common,
      'terminal_platform_unsupported',
      `Unsupported or unknown Windows architecture '${typeof parsed.arch === 'string' ? parsed.arch : ''}': `
        + 'builtin:terminal only supports AMD64 (x64) and ARM64 (arm64) nodes.',
    )
  }

  // `HELMX_PSMUX_PATH` must be an absolute drive / UNC path whose image name is exactly `psmux.exe`: a
  // renamed binary starts a server psmux can never find again (Spike red line #1), and a relative or
  // drive-relative path would resolve against the terminal session's cwd instead of the probe's.
  // Enforced on both sides (node script + this parser) so a stale / hand-crafted payload cannot slip through.
  const overrideRejectedPath = asString(parsed.overrideRejectedPath)
  if (parsed.overrideRejected === true || (envOverridePath !== undefined && !isValidPsmuxOverridePath(envOverridePath))) {
    const rejectedPath = overrideRejectedPath ?? envOverridePath ?? ''
    const ntPrefixed = WINDOWS_NT_PREFIX_RE.test(rejectedPath)
    const notAbsolute = !ntPrefixed && !WINDOWS_ABSOLUTE_PATH_RE.test(rejectedPath)
    return {
      ...common,
      status: 'incompatible',
      available: false,
      errorCode: 'terminal_psmux_incompatible',
      errorMessage: ntPrefixed
        ? `HELMX_PSMUX_PATH must not use an NT device / extended-length prefix, but it is '${rejectedPath}' `
          + '(use a plain drive path such as \'C:\\tools\\psmux.exe\'). No other location was probed.'
        : notAbsolute
          ? `HELMX_PSMUX_PATH must be an absolute Windows path (drive 'C:\\...' or UNC '\\\\server\\share\\...'), `
            + `but it is '${rejectedPath}'. A relative path would resolve against the terminal session's working `
            + 'directory instead of the probe, so the probe could validate one file while the session launches another. '
            + 'No other location was probed.'
          : `HELMX_PSMUX_PATH must point at a binary named exactly '${PSMUX_EXECUTABLE_NAME}', but it points at `
            + `'${rejectedPath}'. psmux locates its own server by image name, so a renamed binary can never be used. `
            + 'No other location was probed.',
    }
  }

  const selection = selectBestPsmuxCandidate(candidates, envOverridePath)
  if (selection.kind === 'missing') {
    return {
      ...common,
      status: 'missing',
      available: false,
      errorCode: 'terminal_psmux_unavailable',
      errorMessage:
        envOverridePath !== undefined
          ? `HELMX_PSMUX_PATH is set but its psmux.exe does not exist: '${envOverridePath}'. No other location was probed.`
          : 'psmux was not found on PATH or in the managed directory. builtin:terminal needs psmux >= 3.4.1 or 3.4.0 built from an approved commit.',
      installHint:
        `Place an approved psmux.exe at ${recommendedManagedPsmuxPath(binDir, arch)} `
        + '(the file name must stay psmux.exe; version and arch go in the parent directory), then re-run the probe.',
    }
  }
  if (selection.kind === 'incompatible') {
    const shownPath = selection.candidate?.path ?? envOverridePath ?? ''
    const shownVersion = selection.version?.raw ?? selection.candidate?.versionOutput?.trim() ?? 'unknown'
    return {
      ...common,
      status: 'incompatible',
      available: false,
      ...(selection.version?.commit !== undefined ? { buildCommit: selection.version.commit } : {}),
      ...(selection.version?.buildDate !== undefined ? { buildDate: selection.version.buildDate } : {}),
      errorCode: 'terminal_psmux_incompatible',
      errorMessage:
        `Detected '${shownVersion}' at '${shownPath}', but builtin:terminal requires psmux >= 3.4.1 or 3.4.0 `
        + `built from an approved commit (${APPROVED_3_4_0_COMMITS.map((c) => c.slice(0, 7)).join(', ')}).`
        + (envOverridePath !== undefined ? ' HELMX_PSMUX_PATH is fail-closed: no other location was probed.' : ''),
      installHint:
        `Replace it with an approved build at ${recommendedManagedPsmuxPath(binDir, arch)} `
        + '(the file name must stay psmux.exe), then re-run the probe.',
    }
  }

  const { candidate, version } = selection
  if (dataDir === undefined || configPath === undefined || defaultShell === undefined) {
    return probeError(
      common,
      'terminal_probe_failed',
      `Windows terminal probe found psmux at '${candidate.path}' but did not report dataDir, configPath and a default PowerShell.`,
    )
  }
  if (configError !== undefined) {
    return probeError(
      common,
      'terminal_psmux_config_failed',
      `Failed to prepare the managed psmux data directory or config on the node: ${configError}`,
    )
  }
  return {
    ...common,
    status: 'ready',
    available: true,
    arch,
    version: version.raw,
    ...(version.commit !== undefined ? { buildCommit: version.commit } : {}),
    ...(version.buildDate !== undefined ? { buildDate: version.buildDate } : {}),
    runtimeContext: {
      platform: 'win32',
      arch,
      backend: 'psmux',
      binaryPath: candidate.path,
      ...(binDir !== undefined ? { binDir } : {}),
      configPath,
      dataDir,
      defaultShell,
      ...(osBuild !== undefined ? { osBuild } : {}),
      ...(Object.keys(resolvedBinaries).length > 0 ? { resolvedBinaries } : {}),
    },
  }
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
): ResolvedWindowsCommand | undefined {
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
// UTF-8 code point & ANSI/VT sequence aware literal chunker
// ---------------------------------------------------------------------------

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
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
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

function assertAllowedNamedKey(target: string, key: string): string {
  const validated = assertValidPaneTarget(target)
  if (!isAllowedNamedKey(key)) {
    throw new HelmxError('validation_error', `Key '${key}' is not in the allowed named-key allowlist`, 400, { key })
  }
  return `send-keys -t ${validated} ${key}`
}

/**
 * Control-mode literal input. Chunks come from the UTF-8 / VT aware splitter. With `send-keys -H`
 * support every chunk is hex-encoded (the control stdin stays pure ASCII). Without it, printable runs
 * are sent with `-l --` as quoted text while VT sequences and control bytes still go through `-H`, so a
 * key sequence is never split into an `Esc` followed by stray characters.
 */
export function buildControlSendLiteralCommands(
  target: string,
  input: Uint8Array | string,
  supportsHexUtf8: boolean,
  maxChunkBytes?: number,
): string[] {
  const validated = assertValidPaneTarget(target)
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  if (bytes.length === 0) return []
  const limit = maxChunkBytes === undefined
    ? LITERAL_CHUNK_MAX_BYTES
    : Math.max(16, Math.min(LITERAL_CHUNK_MAX_BYTES, Math.floor(maxChunkBytes)))

  if (supportsHexUtf8) {
    return splitLiteralChunks(bytes, limit).map((chunk) => `send-keys -t ${validated} -H ${bytesToHexArgs(chunk)}`)
  }

  const decoder = new TextDecoder('utf-8', { fatal: false })
  const commands: string[] = []
  let runStart = -1
  let runEnd = -1
  let runControl = false
  const flush = (): void => {
    if (runStart === -1) return
    const run = bytes.subarray(runStart, runEnd)
    commands.push(
      runControl
        ? `send-keys -t ${validated} -H ${bytesToHexArgs(run)}`
        : `send-keys -t ${validated} -l -- ${formatTmuxControlArg(decoder.decode(run))}`,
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

// ---------------------------------------------------------------------------
// list-sessions result classification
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

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

function appendEnvArgs(argv: string[], env?: Record<string, string>): void {
  if (env === undefined) return
  for (const [key, value] of Object.entries(env)) argv.push('-e', `${key}=${value}`)
}

function psmuxCliBaseArgs(ownerId: string): string[] {
  // `-f NUL` never loads a user config; the running server was started with the managed one.
  return ['-L', namespaceSocketName(ownerId), '-f', 'NUL']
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

export const TmuxAdapter: MultiplexerAdapter = {
  kind: 'tmux',
  clearHistoryMode: 'control',

  buildExecEnv(_ctx, extraEnv) {
    return { env: { ...(extraEnv ?? {}) }, unsetEnv: [] }
  },

  buildNewSessionArgs(_ctx, params) {
    return tmuxNewSessionArgs(params)
  },

  buildSetOptionArgs(_ctx, ownerId, target, option, value, scope = 'session') {
    return tmuxSetOptionArgs(ownerId, target, option, value, scope)
  },

  buildRespawnPaneArgs(_ctx, params) {
    return tmuxRespawnPaneArgs(params)
  },

  buildListSessionsArgs(_ctx, ownerId) {
    return tmuxListSessionsArgs(ownerId)
  },

  buildKillSessionArgs(_ctx, ownerId, sessionName) {
    return tmuxKillSessionArgs(ownerId, sessionName)
  },

  buildClearHistoryArgs(_ctx, ownerId, sessionName) {
    return [...tmuxBaseArgs(ownerId), 'clear-history', '-t', assertValidSessionName(sessionName)]
  },

  buildControlAttachArgs(_ctx, ownerId, sessionName, options) {
    return buildAttachControlArgs(ownerId, sessionName, options)
  },

  buildControlResizeCommand: buildControlResizeCommand,
  buildControlCapturePaneCommand: buildControlCapturePaneCommand,
  buildControlHydrationQueryCommand: buildControlHydrationQueryCommand,
  buildControlSendLiteralCommands,

  buildControlSendNamedKeyCommand(target, key) {
    return buildControlSendNamedKeyCommand(target, key)
  },

  buildControlInterruptCommand(target) {
    return assertAllowedNamedKey(target, 'C-c')
  },

  buildControlClearHistoryCommand: buildControlClearHistoryCommand,

  parseListSessionsResult(stdout, stderr, exitCode) {
    return classifyListSessionsResult(stdout, stderr, exitCode, TMUX_EMPTY_LIST_SESSIONS_RE, 'tmux')
  },
}

export const PsmuxAdapter: MultiplexerAdapter = {
  kind: 'psmux',
  clearHistoryMode: 'exec',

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
      '-L',
      namespaceSocketName(params.ownerId),
      '-f',
      configPath,
      'new-session',
      '-d',
      '-s',
      assertValidSessionName(params.sessionName),
      '-c',
      params.cwd,
      '-x',
      String(clampCols(params.cols)),
      '-y',
      String(clampRows(params.rows)),
    ]
    appendEnvArgs(argv, params.env)
    argv.push('-P', '-F', '#{pane_id}')
    if (resolved !== undefined && resolved.kind === 'resolved' && resolved.command.length > 0) {
      argv.push('--', resolved.command, ...resolved.args)
    }
    return argv
  },

  buildSetOptionArgs(_ctx, ownerId, target, option, value, scope = 'session') {
    // Scope flags stay separate (`-w`, never `-gw`); session scope needs no flag, exactly like tmux.
    const scopeFlag = scope === 'pane' ? ['-p'] : scope === 'window' ? ['-w'] : []
    return [...psmuxCliBaseArgs(ownerId), 'set-option', ...scopeFlag, '-t', assertValidPaneTarget(target), option, value]
  },

  buildRespawnPaneArgs(ctx, params) {
    const resolved = requireResolvedWindowsCommand(params.command, params.args ?? [], ctx)
    const argv: string[] = [
      ...psmuxCliBaseArgs(params.ownerId),
      'respawn-pane',
      '-k',
      '-t',
      assertValidPaneTarget(params.target),
      '-c',
      params.cwd,
    ]
    appendEnvArgs(argv, params.env)
    if (resolved !== undefined && resolved.kind === 'resolved' && resolved.command.length > 0) {
      argv.push('--', resolved.command, ...resolved.args)
    }
    return argv
  },

  buildListSessionsArgs(_ctx, ownerId) {
    return [...psmuxCliBaseArgs(ownerId), 'list-sessions', '-F', LIST_SESSIONS_FORMAT]
  },

  buildKillSessionArgs(_ctx, ownerId, sessionName) {
    return [...psmuxCliBaseArgs(ownerId), 'kill-session', '-t', assertValidSessionName(sessionName)]
  },

  buildClearHistoryArgs(_ctx, ownerId, sessionName) {
    return [...psmuxCliBaseArgs(ownerId), 'clear-history', '-t', assertValidSessionName(sessionName)]
  },

  buildControlAttachArgs(_ctx, ownerId, sessionName) {
    // `-C` only: `-CC` wraps the stream in DCS 1000p framing without a trailing LF. pause-after is
    // deliberately ignored because psmux never emits %extended-output.
    return [...psmuxCliBaseArgs(ownerId), '-C', 'attach-session', '-t', assertValidSessionName(sessionName)]
  },

  buildControlResizeCommand(cols, rows) {
    return `refresh-client -C ${clampCols(cols)},${clampRows(rows)}`
  },

  buildControlCapturePaneCommand: buildControlCapturePaneCommand,
  buildControlHydrationQueryCommand: buildControlHydrationQueryCommand,
  buildControlSendLiteralCommands,

  buildControlSendNamedKeyCommand(target, key) {
    return buildControlSendNamedKeyCommand(target, key)
  },

  buildControlInterruptCommand(target) {
    return assertAllowedNamedKey(target, 'C-c')
  },

  buildControlClearHistoryCommand: buildControlClearHistoryCommand,

  parseListSessionsResult(stdout, stderr, exitCode) {
    return classifyListSessionsResult(stdout, stderr, exitCode, PSMUX_EMPTY_LIST_SESSIONS_RE, 'psmux')
  },
}

/** Select the adapter for a target node platform: `win32` -> psmux, every other platform -> tmux. */
export function getAdapter(platform: NodeJS.Platform): MultiplexerAdapter {
  return platform === 'win32' ? PsmuxAdapter : TmuxAdapter
}
