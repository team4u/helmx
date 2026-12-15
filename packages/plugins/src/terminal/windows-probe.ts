/**
 * Windows `psmux` probe script, version whitelist gate, candidate selection,
 * override path validation, and managed `psmux.conf` generator.
 */
import { Buffer } from 'node:buffer'
import { HelmxError } from '@helmx/protocol'
import {
  PSMUX_DEFAULT_UNSET_ENV,
  WINDOWS_ABSOLUTE_PATH_RE,
  WINDOWS_NT_PREFIX_RE,
  type NodeTerminalRuntimeContext,
  type TerminalArchitecture,
  type TerminalBackendStatus,
} from './multiplexer-adapter.js'

export const APPROVED_3_4_0_COMMITS: readonly string[] = ['bfa1503cda5f10b87d168af7f51c2f7564447c07']
export const APPROVED_3_4_0_SHORT_COMMIT = APPROVED_3_4_0_COMMITS[0]!.slice(0, 7)
export const PSMUX_EXECUTABLE_NAME = 'psmux.exe'
export const PSMUX_MANAGED_BIN_SUBDIR_PATTERN = 'psmux-<commitOrVer>-<arch>'
const MANAGED_DIR_NAME_PATTERN = /^psmux-((?:[0-9a-f]{7,40})|v?\d+\.\d+\.\d+)-(x64|arm64)$/
export const PSMUX_MANAGED_DIR_NAME_PATTERN_SOURCE = MANAGED_DIR_NAME_PATTERN.source
export const WINDOWS_FALLBACK_SHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

const HEX_COMMIT_PREFIX_RE = /^[0-9a-f]{7,40}$/
const PROBE_BINARY_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/

export function isValidPsmuxOverridePath(path: string): boolean {
  if (WINDOWS_NT_PREFIX_RE.test(path) || !WINDOWS_ABSOLUTE_PATH_RE.test(path)) return false
  return path.slice(Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1).toLowerCase() === PSMUX_EXECUTABLE_NAME
}

export interface ParsedPsmuxVersion {
  raw: string; semver: string; major: number; minor: number; patch: number; commit?: string; buildDate?: string
}

export function parsePsmuxVersionOutput(raw: string): ParsedPsmuxVersion | undefined {
  const psmuxLine = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => /^psmux\s+\d/i.test(l))
  const m = psmuxLine?.match(/^psmux\s+(\d+)\.(\d+)\.(\d+)(?:\s*\(([^)]*)\))?\s*$/i)
  if (!m) return undefined
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (![major, minor, patch].every(Number.isSafeInteger)) return undefined
  const [commit = '', buildDate = ''] = (m[4] ?? '').trim().split(/\s+/)
  return {
    raw: psmuxLine!, semver: `${major}.${minor}.${patch}`, major, minor, patch,
    ...(commit ? { commit } : {}), ...(buildDate ? { buildDate } : {}),
  }
}

export function evaluatePsmuxVersion(parsed: ParsedPsmuxVersion | undefined): TerminalBackendStatus {
  if (!parsed) return 'incompatible'
  if (parsed.major > 3 || (parsed.major === 3 && (parsed.minor > 4 || (parsed.minor === 4 && parsed.patch >= 1)))) return 'ready'
  if (parsed.major === 3 && parsed.minor === 4 && parsed.patch === 0) {
    const commit = (parsed.commit ?? '').toLowerCase()
    if (HEX_COMMIT_PREFIX_RE.test(commit) && APPROVED_3_4_0_COMMITS.some((a) => a.startsWith(commit))) return 'ready'
  }
  return 'incompatible'
}

export interface PsmuxCandidate {
  path: string; source: 'path' | 'managed' | 'override'; exists: boolean
  versionOutput?: string; exitCode?: number; error?: string
}

export type PsmuxCandidateSelection =
  | { kind: 'selected'; candidate: PsmuxCandidate; version: ParsedPsmuxVersion }
  | { kind: 'missing' }
  | { kind: 'incompatible'; candidate?: PsmuxCandidate; version?: ParsedPsmuxVersion }

interface RankedCandidate { candidate: PsmuxCandidate; version: ParsedPsmuxVersion }
const UNKNOWN_VERSION: ParsedPsmuxVersion = { raw: '', semver: '0.0.0', major: 0, minor: 0, patch: 0 }
const semverRank = (v: ParsedPsmuxVersion) => v.major * 1_000_000 + v.minor * 1_000 + v.patch
const compareRanked = (a: RankedCandidate, b: RankedCandidate) =>
  (semverRank(b.version) - semverRank(a.version)) ||
  (Number(b.candidate.source === 'path') - Number(a.candidate.source === 'path')) ||
  ((Date.parse(b.version.buildDate ?? '') || 0) - (Date.parse(a.version.buildDate ?? '') || 0))

export function selectBestPsmuxCandidate(candidates: readonly PsmuxCandidate[], envOverridePath?: string): PsmuxCandidateSelection {
  const override = envOverridePath?.trim() ?? ''
  if (override) {
    const candidate = candidates.find((c) => c.path.toLowerCase() === override.toLowerCase())
    if (!candidate?.exists) return { kind: 'missing' }
    const version = parsePsmuxVersionOutput(candidate.versionOutput ?? '')
    return candidate.exitCode === 0 && evaluatePsmuxVersion(version) === 'ready'
      ? { kind: 'selected', candidate, version: version! }
      : { kind: 'incompatible', candidate, ...(version ? { version } : {}) }
  }
  const approved: RankedCandidate[] = []
  const failed: RankedCandidate[] = []
  for (const candidate of candidates) {
    if (!candidate.exists) continue
    const version = parsePsmuxVersionOutput(candidate.versionOutput ?? '')
    const ranked: RankedCandidate = { candidate, version: version ?? UNKNOWN_VERSION }
    if (candidate.exitCode === 0 && version && evaluatePsmuxVersion(version) === 'ready') approved.push(ranked)
    else failed.push(ranked)
  }
  if (approved.length > 0) {
    approved.sort(compareRanked)
    return { kind: 'selected', candidate: approved[0]!.candidate, version: approved[0]!.version }
  }
  if (failed.length > 0) {
    failed.sort(compareRanked)
    const best = failed[0]!
    return { kind: 'incompatible', candidate: best.candidate, ...(best.version !== UNKNOWN_VERSION ? { version: best.version } : {}) }
  }
  return { kind: 'missing' }
}

export function buildManagedPsmuxConfig(defaultShell: string): string {
  const shell = defaultShell.trim()
  if (!shell || /[\r\n]/.test(shell)) throw new HelmxError('validation_error', 'defaultShell must be a non-empty single-line shell path', 400)
  const escaped = shell.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return [
    '# Generated by helmx builtin:terminal - do not edit, the node probe rewrites it.',
    '# Every option must be `set -g <opt> <val>`: psmux silently ignores bare option lines.',
    'set -g warm off',
    `set -g default-shell "${escaped}"`,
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

export const recommendedManagedPsmuxPath = (binDir: string | undefined, arch: TerminalArchitecture): string =>
  `${binDir ?? '<nodeDataDir>\\terminal\\bin'}\\psmux-${APPROVED_3_4_0_SHORT_COMMIT}-${arch}\\${PSMUX_EXECUTABLE_NAME}`

const psQuote = (v: string) => `'${v.replace(/'/g, "''")}'`

export interface WindowsProbeScript { args: string[]; script: string }

export function buildWindowsProbeScript(probeBinaries: readonly string[]): WindowsProbeScript {
  const safeBinaries: string[] = []
  for (const bin of probeBinaries) {
    const t = bin.trim()
    if (PROBE_BINARY_NAME_RE.test(t) && !safeBinaries.includes(t)) safeBinaries.push(t)
  }
  const configTemplate = buildManagedPsmuxConfig('__HELMX_DEFAULT_SHELL__')
  const script = [
    '$ErrorActionPreference = "Continue"',
    '$ProgressPreference = "SilentlyContinue"',
    `$fallbackShell = ${psQuote(WINDOWS_FALLBACK_SHELL)}`,
    `$approvedDirPattern = ${psQuote(MANAGED_DIR_NAME_PATTERN.source)}`,
    `$approvedCommitPrefixes = @(${psQuote(APPROVED_3_4_0_SHORT_COMMIT)})`,
    `$psmuxExeName = ${psQuote(PSMUX_EXECUTABLE_NAME)}`,
    '$overrideRejected = $false; $overrideRejectedPath = $null',
    '$candidates = New-Object System.Collections.ArrayList',
    'function Add-Candidate([string] $path, [string] $source) {',
    '  if ([string]::IsNullOrWhiteSpace($path)) { return }',
    '  $exists = $false; try { $exists = Test-Path -LiteralPath $path -PathType Leaf -ErrorAction SilentlyContinue } catch { $exists = $false }',
    "  $versionOutput = ''; $exitCode = $null; $probeError = $null",
    '  if ($exists) { try { $lines = @(& $path -V 2>&1 | ForEach-Object { "$_" }); $exitCode = $LASTEXITCODE; $versionOutput = ($lines -join "`n").Trim() } catch { $probeError = "$_" } }',
    '  $candidates.Add([pscustomobject]@{ path = $path; source = $source; exists = $exists; versionOutput = $versionOutput; exitCode = $exitCode; error = $probeError }) | Out-Null',
    '}',
    'function Test-ManagedLayout($subdir) {',
    '  if ($subdir.Name -notmatch $approvedDirPattern) { return $false }',
    "  $token = $Matches[1]; if ($token -match '^v?\\d+\\.\\d+\\.\\d+$') { return $true }",
    '  foreach ($prefix in $approvedCommitPrefixes) { if ($token.StartsWith($prefix)) { return $true } }',
    '  return $false',
    '}',
    'function Test-StaleManagedDir($subdir) {',
    '  if (-not (Test-ManagedLayout $subdir)) { return $false }',
    "  $managedExe = Join-Path $subdir.FullName 'psmux.exe'",
    '  if (-not (Test-Path -LiteralPath $managedExe -PathType Leaf)) { return $true }',
    "  foreach ($c in $candidates) { if ($c.path -eq $managedExe) { return -not ($c.exitCode -eq 0 -and $c.versionOutput -match 'psmux\\s+\\d') } }",
    '  return $false',
    '}',
    '$nodeDataDir = $env:HELMX_DATA_DIR',
    "if ([string]::IsNullOrWhiteSpace($nodeDataDir)) { $nodeDataDir = Join-Path $env:USERPROFILE '.helmx' }",
    "$terminalDir = Join-Path $nodeDataDir 'terminal'; $binDir = Join-Path $terminalDir 'bin'; $dataDir = Join-Path $terminalDir 'psmux-data'; $configPath = Join-Path $terminalDir 'psmux.conf'",
    '$rawArch = $env:PROCESSOR_ARCHITEW6432; if ([string]::IsNullOrWhiteSpace($rawArch)) { $rawArch = $env:PROCESSOR_ARCHITECTURE }',
    `$arch = ""; if ($rawArch -eq 'AMD64') { $arch = 'x64' }; if ($rawArch -eq 'ARM64') { $arch = 'arm64' }`,
    '$osBuild = [System.Environment]::OSVersion.Version.Build',
    '$defaultShell = $null',
    '$pwsh = Get-Command pwsh.exe -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source } | Select-Object -First 1',
    'if ($null -ne $pwsh) { $defaultShell = $pwsh.Source }',
    'if ([string]::IsNullOrWhiteSpace($defaultShell) -and (Test-Path -LiteralPath $fallbackShell -PathType Leaf)) { $defaultShell = $fallbackShell }',
    `$unsetNames = @(${PSMUX_DEFAULT_UNSET_ENV.map(psQuote).join(', ')})`,
    'Get-ChildItem Env: | ForEach-Object { $n = $_.Name; foreach ($p in $unsetNames) { if ($p.Contains("*")) { if ($n -like $p) { Remove-Item "Env:$n" -ErrorAction SilentlyContinue } } elseif ($n -eq $p) { Remove-Item "Env:$n" -ErrorAction SilentlyContinue } } }',
    '$envOverridePath = $env:HELMX_PSMUX_PATH; if ($null -ne $envOverridePath) { $envOverridePath = $envOverridePath.Trim() }',
    'if (-not [string]::IsNullOrWhiteSpace($envOverridePath)) {',
    '  $overrideIsAbsolute = $false',
    "  if ($envOverridePath -match '^[a-zA-Z]:[\\\\/]' -or $envOverridePath -match '^\\\\\\\\[^\\\\/]+[\\\\/]') { $overrideIsAbsolute = $true }",
    "  if ($envOverridePath -match '^\\\\\\\\[?.]') { $overrideIsAbsolute = $false }",
    '  $overrideName = Split-Path -Leaf $envOverridePath',
    '  if ((-not $overrideIsAbsolute) -or ($overrideName -ne $psmuxExeName)) {',
    '    $envOverridePath = $null',
    '    $overrideRejected = $true',
    '    $overrideRejectedPath = $env:HELMX_PSMUX_PATH',
    '  } else {',
    "    Add-Candidate $envOverridePath 'override'",
    '  }',
    '} else {',
    '  $envOverridePath = $null',
    '  $onPath = Get-Command psmux.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1',
    "  if ($null -ne $onPath -and $onPath.Source) { Add-Candidate $onPath.Source 'path' }",
    '  if (Test-Path -LiteralPath $binDir -PathType Container) {',
    "    $subdirs = @(Get-ChildItem -LiteralPath $binDir -Directory -Filter 'psmux-*' -ErrorAction SilentlyContinue | Sort-Object -Name -Descending)",
    "    foreach ($subdir in $subdirs) { $managedExe = Join-Path $subdir.FullName 'psmux.exe'; if (Test-Path -LiteralPath $managedExe -PathType Leaf) { Add-Candidate $managedExe 'managed' } }",
    '    foreach ($subdir in $subdirs) { if (Test-StaleManagedDir $subdir) { try { Remove-Item -LiteralPath $subdir.FullName -Recurse -Force -ErrorAction Stop } catch { } } }',
    '  }',
    '}',
    `$installedBinaries = @{}; $resolvedBinaries = @{}; $probeNames = @(${safeBinaries.map(psQuote).join(', ')})`,
    'foreach ($name in $probeNames) {',
    '  $found = @(Get-Command $name -All -ErrorAction SilentlyContinue | ForEach-Object { $p = $_.Path; if ([string]::IsNullOrWhiteSpace($p)) { $p = $_.Source }; if (-not [string]::IsNullOrWhiteSpace($p)) { $p } } | Select-Object -Unique)',
    '  $installedBinaries[$name] = ($found.Count -gt 0); $resolved = $null',
    "  foreach ($ext in @('.exe', '.cmd', '.bat', '.ps1')) { $hit = $found | Where-Object { $_.EndsWith($ext, [System.StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1; if ($null -ne $hit) { $resolved = $hit; break } }",
    '  if ($null -ne $resolved) { $resolvedBinaries[$name] = $resolved }',
    '}',
    '$configError = $null',
    'if (@($candidates | Where-Object { $_.exists }).Count -gt 0) {',
    '  try {',
    '    [System.IO.Directory]::CreateDirectory($dataDir) | Out-Null',
    '    $shellForConfig = $defaultShell; if ([string]::IsNullOrWhiteSpace($shellForConfig)) { $shellForConfig = $fallbackShell }',
    "    $configTemplate = @'",
    ...configTemplate.split('\n'),
    "'@",
    '    $configTemplate = $configTemplate -replace "`r`n", "`n"',
    '    $bs = [string][char]92; $dq = [string][char]34',
    "    $configText = $configTemplate.Replace('__HELMX_DEFAULT_SHELL__', $shellForConfig.Replace($bs, $bs + $bs).Replace($dq, $bs + $dq))",
    '    $expected = [System.Text.Encoding]::UTF8.GetBytes($configText)',
    '    $sha = [System.Security.Cryptography.SHA256]::Create()',
    '    try {',
    '      $unchanged = $false',
    "      $expectedHash = ([System.BitConverter]::ToString($sha.ComputeHash($expected))).Replace('-', '').ToLowerInvariant()",
    "      if ([System.IO.File]::Exists($configPath)) { try { $currentHash = ([System.BitConverter]::ToString($sha.ComputeHash([System.IO.File]::ReadAllBytes($configPath)))).Replace('-', '').ToLowerInvariant(); $unchanged = ($currentHash -eq $expectedHash) } catch { $unchanged = $false } }",
    '    } finally { $sha.Dispose() }',
    '    if (-not $unchanged) { $tempPath = "$configPath.$PID.tmp"; [System.IO.File]::WriteAllBytes($tempPath, $expected); Move-Item -LiteralPath $tempPath -Destination $configPath -Force }',
    '  } catch { $configError = "$_" }',
    '}',
    '[ordered]@{ arch = $arch; osBuild = $osBuild; binDir = $binDir; dataDir = $dataDir; configPath = $configPath; defaultShell = $defaultShell; envOverridePath = $envOverridePath; overrideRejected = $overrideRejected; overrideRejectedPath = $overrideRejectedPath; candidates = @($candidates); installedBinaries = $installedBinaries; resolvedBinaries = $resolvedBinaries; configError = $configError } | ConvertTo-Json -Depth 6 -Compress',
    '',
  ].join('\n')
  return { args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], script }
}

export interface WindowsProbeResult {
  status: TerminalBackendStatus; available: boolean; arch?: TerminalArchitecture; osBuild?: number
  version?: string; buildCommit?: string; buildDate?: string; defaultShell?: string; managedBinDir?: string
  installHint?: string; errorCode?: string; errorMessage?: string
  installedBinaries: Record<string, boolean>; probedAt: number; runtimeContext?: NodeTerminalRuntimeContext
}

type ProbeCommonFields = Pick<WindowsProbeResult, 'arch' | 'osBuild' | 'defaultShell' | 'managedBinDir' | 'installedBinaries' | 'probedAt'>

const asStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
const asRecOf = <T>(v: unknown, guard: (val: unknown) => val is T): Record<string, T> => {
  if (typeof v !== 'object' || v === null) return {}
  const out: Record<string, T> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (guard(val)) out[k] = val
  return out
}
const probeError = (partial: ProbeCommonFields, errorCode: string, errorMessage: string): WindowsProbeResult =>
  ({ ...partial, status: 'error', available: false, errorCode, errorMessage })

function parseProbeArchitecture(raw: unknown): TerminalArchitecture | undefined {
  if (typeof raw !== 'string') return undefined
  const n = raw.trim().toUpperCase()
  return n === 'X64' || n === 'AMD64' ? 'x64' : n === 'ARM64' ? 'arm64' : undefined
}

function parseRawCandidate(item: unknown): PsmuxCandidate | undefined {
  if (typeof item !== 'object' || item === null) return undefined
  const r = item as Record<string, unknown>
  const path = asStr(r['path'])
  if (!path) return undefined
  const source = r['source'] === 'path' || r['source'] === 'managed' || r['source'] === 'override' ? r['source'] : 'managed'
  const versionOutput = asStr(r['versionOutput']), error = asStr(r['error'])
  return {
    path, source, exists: r['exists'] === true,
    ...(versionOutput ? { versionOutput } : {}),
    ...(typeof r['exitCode'] === 'number' ? { exitCode: r['exitCode'] } : {}),
    ...(error ? { error } : {}),
  }
}

export function parseWindowsProbeJson(stdout: string, probedAt = Date.now()): WindowsProbeResult {
  const unprobed: ProbeCommonFields = { installedBinaries: {}, probedAt }
  const line = stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('{') && l.endsWith('}'))
  if (!line) return probeError(unprobed, 'terminal_probe_failed', 'Windows terminal probe returned no JSON result.')
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(line) as Record<string, unknown>
  } catch (err) {
    return probeError(unprobed, 'terminal_probe_failed', `Windows terminal probe returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }

  const arch = parseProbeArchitecture(parsed['arch'])
  const osBuild = typeof parsed['osBuild'] === 'number' && Number.isFinite(parsed['osBuild']) ? parsed['osBuild'] : undefined
  const binDir = asStr(parsed['binDir'])
  const defaultShell = asStr(parsed['defaultShell'])
  const envOverridePath = asStr(parsed['envOverridePath'])
  const candidates = Array.isArray(parsed['candidates']) ? parsed['candidates'].map(parseRawCandidate).filter((c): c is PsmuxCandidate => c !== undefined) : []
  const common: ProbeCommonFields = {
    ...(arch ? { arch } : {}), ...(osBuild !== undefined ? { osBuild } : {}),
    ...(defaultShell ? { defaultShell } : {}), ...(binDir ? { managedBinDir: binDir } : {}),
    installedBinaries: asRecOf(parsed['installedBinaries'], (v): v is boolean => typeof v === 'boolean'),
    probedAt,
  }

  if (!arch) {
    return probeError(common, 'terminal_platform_unsupported', `Unsupported or unknown Windows architecture '${typeof parsed['arch'] === 'string' ? parsed['arch'] : ''}': builtin:terminal only supports AMD64 (x64) and ARM64 (arm64) nodes.`)
  }

  const overrideRejectedPath = asStr(parsed['overrideRejectedPath'])
  if (parsed['overrideRejected'] === true || (envOverridePath !== undefined && !isValidPsmuxOverridePath(envOverridePath))) {
    const p = overrideRejectedPath ?? envOverridePath ?? ''
    const ntPrefixed = WINDOWS_NT_PREFIX_RE.test(p)
    const notAbsolute = !ntPrefixed && !WINDOWS_ABSOLUTE_PATH_RE.test(p)
    const errorMessage = ntPrefixed
      ? `HELMX_PSMUX_PATH must not use an NT device / extended-length prefix, but it is '${p}' (use a plain drive path such as 'C:\\tools\\psmux.exe'). No other location was probed.`
      : notAbsolute
        ? `HELMX_PSMUX_PATH must be an absolute Windows path (drive 'C:\\...' or UNC '\\\\server\\share\\...'), but it is '${p}'. A relative path would resolve against the terminal session's working directory instead of the probe, so the probe could validate one file while the session launches another. No other location was probed.`
        : `HELMX_PSMUX_PATH must point at a binary named exactly '${PSMUX_EXECUTABLE_NAME}', but it points at '${p}'. psmux locates its own server by image name, so a renamed binary can never be used. No other location was probed.`
    return { ...common, status: 'incompatible', available: false, errorCode: 'terminal_psmux_incompatible', errorMessage }
  }

  const selection = selectBestPsmuxCandidate(candidates, envOverridePath)
  if (selection.kind === 'missing') {
    return {
      ...common, status: 'missing', available: false, errorCode: 'terminal_psmux_unavailable',
      errorMessage: envOverridePath !== undefined
        ? `HELMX_PSMUX_PATH is set but its psmux.exe does not exist: '${envOverridePath}'. No other location was probed.`
        : 'psmux was not found on PATH or in the managed directory. builtin:terminal needs psmux >= 3.4.1 or 3.4.0 built from an approved commit.',
      installHint: `Place an approved psmux.exe at ${recommendedManagedPsmuxPath(binDir, arch)} (the file name must stay psmux.exe; version and arch go in the parent directory), then re-run the probe.`,
    }
  }
  if (selection.kind === 'incompatible') {
    const shownPath = selection.candidate?.path ?? envOverridePath ?? ''
    const shownVer = selection.version?.raw ?? selection.candidate?.versionOutput?.trim() ?? 'unknown'
    return {
      ...common, status: 'incompatible', available: false,
      ...(selection.version?.commit ? { buildCommit: selection.version.commit } : {}),
      ...(selection.version?.buildDate ? { buildDate: selection.version.buildDate } : {}),
      errorCode: 'terminal_psmux_incompatible',
      errorMessage: `Detected '${shownVer}' at '${shownPath}', but builtin:terminal requires psmux >= 3.4.1 or 3.4.0 built from an approved commit (${APPROVED_3_4_0_COMMITS.map((c) => c.slice(0, 7)).join(', ')}).${envOverridePath !== undefined ? ' HELMX_PSMUX_PATH is fail-closed: no other location was probed.' : ''}`,
      installHint: `Replace it with an approved build at ${recommendedManagedPsmuxPath(binDir, arch)} (the file name must stay psmux.exe), then re-run the probe.`,
    }
  }

  const { candidate, version } = selection
  const dataDir = asStr(parsed['dataDir']), configPath = asStr(parsed['configPath']), configError = asStr(parsed['configError'])
  const resolvedBinaries = asRecOf(parsed['resolvedBinaries'], (v): v is string => typeof v === 'string' && v.length > 0)
  if (!dataDir || !configPath || !defaultShell) {
    return probeError(common, 'terminal_probe_failed', `Windows terminal probe found psmux at '${candidate.path}' but did not report dataDir, configPath and a default PowerShell.`)
  }
  if (configError) {
    return probeError(common, 'terminal_psmux_config_failed', `Failed to prepare the managed psmux data directory or config on the node: ${configError}`)
  }
  return {
    ...common, status: 'ready', available: true, arch, version: version.raw,
    ...(version.commit ? { buildCommit: version.commit } : {}),
    ...(version.buildDate ? { buildDate: version.buildDate } : {}),
    runtimeContext: {
      platform: 'win32', arch, backend: 'psmux', binaryPath: candidate.path,
      ...(common.managedBinDir ? { binDir: common.managedBinDir } : {}),
      configPath, dataDir, defaultShell,
      ...(common.osBuild !== undefined ? { osBuild: common.osBuild } : {}),
      ...(Object.keys(resolvedBinaries).length > 0 ? { resolvedBinaries } : {}),
    },
  }
}
