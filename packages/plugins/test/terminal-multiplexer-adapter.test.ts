/**
 * Wave 2A pure adapter layer: dual-backend `MultiplexerAdapter` (`tmux` / `psmux`), psmux version
 * whitelist gate & candidate selection, managed `psmux.conf`, Windows probe script/parser, Windows
 * preset command resolution, UTF-8 / VT aware literal chunking, and `TmuxControlParser` blank-line tolerance.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import {
  PSMUX_DEFAULT_UNSET_ENV,
  PsmuxAdapter,
  TmuxAdapter,
  getAdapter,
  resolveWindowsCommand,
  type NodeTerminalRuntimeContext,
} from '../src/terminal/multiplexer-adapter.js'
import {
  APPROVED_3_4_0_COMMITS,
  APPROVED_3_4_0_SHORT_COMMIT,
  PSMUX_EXECUTABLE_NAME,
  PSMUX_MANAGED_BIN_SUBDIR_PATTERN,
  PSMUX_MANAGED_DIR_NAME_PATTERN_SOURCE,
  buildManagedPsmuxConfig,
  buildWindowsProbeScript,
  evaluatePsmuxVersion,
  isValidPsmuxOverridePath,
  parsePsmuxVersionOutput,
  parseWindowsProbeJson,
  recommendedManagedPsmuxPath,
  selectBestPsmuxCandidate,
  type PsmuxCandidate,
} from '../src/terminal/windows-probe.js'
import {
  LIST_SESSIONS_FORMAT,
  assertValidOwnerId,
  assertValidSessionName,
  buildControlSendLiteralCommands,
  splitLiteralChunks,
  tmuxSocketName,
} from '../src/terminal/tmux-commands.js'
import { TmuxControlParser } from '../src/terminal/tmux-protocol.js'

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8')
const [ESC, BEL] = [String.fromCharCode(0x1b), String.fromCharCode(0x07)]
const isHelmxErr = (code: string, status: number) => (err: unknown) => err instanceof HelmxError && err.code === code && err.status === status

const OWNER = 'a1b2c3d4e5f6'
const MANAGED_BIN = 'C:\\Users\\dev\\.helmx\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe'
const PATH_BIN = 'C:\\Program Files\\psmux\\psmux.exe'
const PSMUX_CTX: NodeTerminalRuntimeContext = {
  platform: 'win32',
  arch: 'x64',
  backend: 'psmux',
  binaryPath: MANAGED_BIN,
  binDir: 'C:\\Users\\dev\\.helmx\\terminal\\bin',
  configPath: 'C:\\Users\\dev\\.helmx\\terminal\\psmux.conf',
  dataDir: 'C:\\Users\\dev\\.helmx\\terminal\\psmux-data',
  defaultShell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  osBuild: 26_300,
  resolvedBinaries: {
    claude: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd',
    codex: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.exe',
    agy: 'C:\\Users\\dev\\tools\\agy.ps1',
  },
}

const approvedOut = (commit = 'bfa1503', date = '2026-12-13') => `tmux 3.4.0\npsmux 3.4.0 (${commit} ${date})`
const mkCand = (path: string, versionOutput: string, source: PsmuxCandidate['source'] = 'managed', exitCode: number | null = 0): PsmuxCandidate => ({
  path, source, exists: true, versionOutput, ...(exitCode !== null ? { exitCode } : {}),
})
const probeJson = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  arch: 'x64', osBuild: 26_300,
  binDir: PSMUX_CTX.binDir, dataDir: PSMUX_CTX.dataDir, configPath: PSMUX_CTX.configPath, defaultShell: PSMUX_CTX.defaultShell,
  envOverridePath: null,
  candidates: [{ path: MANAGED_BIN, source: 'managed', exists: true, versionOutput: approvedOut(), exitCode: 0, error: null }],
  installedBinaries: { claude: true, codex: true, agy: false },
  resolvedBinaries: { claude: PSMUX_CTX.resolvedBinaries!.claude, codex: PSMUX_CTX.resolvedBinaries!.codex },
  configError: null,
  ...overrides,
})

const isManagedDirName = (name: string): boolean => {
  const m = new RegExp(PSMUX_MANAGED_DIR_NAME_PATTERN_SOURCE).exec(name)
  if (!m) return false
  return /^v?\d+\.\d+\.\d+$/.test(m[1]!) || APPROVED_3_4_0_COMMITS.some((c) => c.startsWith(m[1]!))
}
const isStaleManagedDir = (name: string, exeExists: boolean, exitCode: number | null) =>
  isManagedDirName(name) && (!exeExists || exitCode !== 0)

describe('terminal adapter identifier safety', () => {
  it('accepts valid identifiers and rejects double-underscore, Windows-forbidden chars, and invalid targets', () => {
    assert.equal(assertValidOwnerId(OWNER), OWNER)
    assert.equal(assertValidOwnerId('ab-c_XY'), 'ab-c_XY')
    assert.equal(assertValidOwnerId('_ab-cd_'), '_ab-cd_')
    assert.equal(assertValidSessionName('term_0123456789ab'), 'term_0123456789ab')
    assert.equal(assertValidSessionName('a'), 'a')
    assert.equal(assertValidSessionName('term_01_a'), 'term_01_a')
    assert.equal(tmuxSocketName(OWNER), 'helmx-a1b2c3d4e5f6')

    for (const bad of ['ab__cd', 'a_b__c', '____', 'ab cd', 'ab<cd', 'ab>cd', 'ab:cd', 'ab"cd', 'ab/cd', 'ab\\cd', 'ab|cd', 'ab?cd', 'ab*cd', 'ab\u0000cd', 'ab\u001bcd', 'abc', 'a'.repeat(49), '']) {
      assert.throws(() => assertValidOwnerId(bad), isHelmxErr('validation_error', 400), JSON.stringify(bad))
    }
    for (const bad of ['term__01', '__term', 'a_b__c', 'term 01', 'term<01', 'term:01', 'term"01', 'term/01', 'term\\01', 'term|01', 'term?01', 'term*01', 'term\u007f', '', 'a'.repeat(65)]) {
      assert.throws(() => assertValidSessionName(bad), isHelmxErr('validation_error', 400), JSON.stringify(bad))
    }
    assert.throws(() => assertValidOwnerId('ab__cd'), (err: unknown) => err instanceof HelmxError && /without '__'/.test(err.message))
    assert.throws(() => TmuxAdapter.buildControlSendNamedKeyCommand('%0; kill-server', 'Enter'), isHelmxErr('validation_error', 400))
    assert.throws(() => PsmuxAdapter.buildKillSessionArgs(PSMUX_CTX, OWNER, 'term_01; rm -rf /'), isHelmxErr('validation_error', 400))
    assert.throws(() => PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'bad__name', cwd: 'C:\\work' }), isHelmxErr('validation_error', 400))
  })
})

describe('psmux version whitelist gate & candidate selection', () => {
  it('parses -V output and applies whitelist gate strictly', () => {
    assert.deepEqual(parsePsmuxVersionOutput(approvedOut()), {
      raw: 'psmux 3.4.0 (bfa1503 2026-12-13)', semver: '3.4.0', major: 3, minor: 4, patch: 0, commit: 'bfa1503', buildDate: '2026-12-13',
    })
    assert.deepEqual(parsePsmuxVersionOutput('psmux 3.4.1\r\n'), { raw: 'psmux 3.4.1', semver: '3.4.1', major: 3, minor: 4, patch: 1 })
    for (const unparseable of ['tmux 3.4.0', 'psmux next-3.6', 'tmux next-3.6\npsmux next-3.6', '', 'psmux unknown']) {
      assert.equal(parsePsmuxVersionOutput(unparseable), undefined, unparseable)
    }

    assert.equal(APPROVED_3_4_0_COMMITS.length, 1)
    assert.ok(APPROVED_3_4_0_COMMITS[0]!.startsWith('bfa1503cda'))
    assert.equal(APPROVED_3_4_0_SHORT_COMMIT, 'bfa1503')

    for (const ok of ['psmux 3.4.1', 'psmux 3.5.0', 'psmux 4.0.0', approvedOut(), approvedOut(APPROVED_3_4_0_COMMITS[0]!), approvedOut('BFA1503', '2026-12-13')]) {
      assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput(ok)), 'ready', ok)
    }
    for (const bad of [
      approvedOut('20aa1d7', '2026-12-13'), approvedOut('deadbee', '2099-01-01'), approvedOut('f1cf85e', '2026-12-14'),
      'psmux 3.4.0 (2026-12-13)', 'psmux 3.4.0', 'psmux 3.4.0 (bfa150)', 'psmux 3.3.0 (bfa1503 2026-12-13)',
      'psmux 3.4.0 (bfa1503cda5f10b87d168af7f51c2f7564447c08 2026-12-13)',
    ]) assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput(bad)), 'incompatible', bad)
    assert.equal(evaluatePsmuxVersion(undefined), 'incompatible')
  })

  it('selects candidates fail-closed (exitCode===0, version > PATH > buildDate, HELMX_PSMUX_PATH no-fallback)', () => {
    assert.deepEqual(selectBestPsmuxCandidate([]), { kind: 'missing' })
    assert.deepEqual(selectBestPsmuxCandidate([{ path: MANAGED_BIN, source: 'managed', exists: false }]), { kind: 'missing' })

    const bad = selectBestPsmuxCandidate([mkCand(PATH_BIN, approvedOut('20aa1d7', '2026-12-13'), 'path')])
    assert.ok(bad.kind === 'incompatible' && bad.candidate?.path === PATH_BIN && bad.version?.commit === '20aa1d7')
    const broken = selectBestPsmuxCandidate([mkCand(MANAGED_BIN, 'not psmux', 'managed', 1)])
    assert.ok(broken.kind === 'incompatible' && broken.version === undefined)

    // Non-zero / missing / signal exitCode fails closed even with approved version string
    const app = approvedOut()
    for (const exitCode of [1, null, -1]) {
      const sel = selectBestPsmuxCandidate([mkCand(MANAGED_BIN, app, 'managed', exitCode)])
      assert.equal(sel.kind, 'incompatible', `exitCode=${String(exitCode)}`)
    }
    const override = 'D:\\tools\\psmux.exe'
    const viaOverrideFail = selectBestPsmuxCandidate([mkCand(MANAGED_BIN, app), mkCand(override, app, 'override', 1)], override)
    assert.ok(viaOverrideFail.kind === 'incompatible' && viaOverrideFail.candidate?.path === override)

    const cleanPath = mkCand(PATH_BIN, app, 'path')
    const mixed = selectBestPsmuxCandidate([mkCand(MANAGED_BIN, app, 'managed', 1), cleanPath])
    assert.ok(mixed.kind === 'selected' && mixed.candidate.path === PATH_BIN)
    assert.ok(selectBestPsmuxCandidate([cleanPath]).kind === 'selected')

    // Ranking: version > PATH over managed > build date; unapproved never beats approved
    const newer = mkCand(MANAGED_BIN, 'tmux 3.4.1\npsmux 3.4.1 (abc1234 2026-12-20)', 'managed')
    const selVer = selectBestPsmuxCandidate([cleanPath, newer])
    assert.ok(selVer.kind === 'selected' && selVer.candidate.path === MANAGED_BIN && selVer.version.semver === '3.4.1')

    const v341Managed = mkCand(MANAGED_BIN, 'psmux 3.4.1 (abc1234 2026-12-20)', 'managed')
    const v341PathOld = mkCand(PATH_BIN, 'psmux 3.4.1 (abc1234 2026-12-01)', 'path')
    assert.ok(selectBestPsmuxCandidate([v341Managed, mkCand(PATH_BIN, 'psmux 3.4.1 (abc1234 2026-12-20)', 'path')]).kind === 'selected')
    const pathWins = selectBestPsmuxCandidate([v341Managed, v341PathOld])
    assert.ok(pathWins.kind === 'selected' && pathWins.candidate.source === 'path')
    const dateWins = selectBestPsmuxCandidate([{ ...v341PathOld, source: 'managed', path: 'D:\\old\\psmux.exe' }, v341Managed])
    assert.ok(dateWins.kind === 'selected' && dateWins.candidate.path === MANAGED_BIN)

    const unapproved = mkCand('D:\\psmux.exe', 'psmux 3.4.0 (deadbee 2099-01-01)', 'path')
    const appManaged = mkCand(MANAGED_BIN, app, 'managed')
    const beatUnapp = selectBestPsmuxCandidate([unapproved, appManaged])
    assert.ok(beatUnapp.kind === 'selected' && beatUnapp.candidate.path === MANAGED_BIN)
    assert.ok(selectBestPsmuxCandidate([mkCand('D:\\psmux.exe', 'psmux 3.5.0 (deadbee 2026-12-14)', 'path')]).kind === 'selected')

    // HELMX_PSMUX_PATH fail-closed + case-insensitive match
    assert.deepEqual(selectBestPsmuxCandidate([appManaged], override), { kind: 'missing' })
    assert.deepEqual(selectBestPsmuxCandidate([appManaged], '  '), { kind: 'selected', candidate: appManaged, version: parsePsmuxVersionOutput(app) })
    const badOv = selectBestPsmuxCandidate([appManaged, mkCand(override, approvedOut('20aa1d7', '2026-12-13'), 'override')], override)
    assert.ok(badOv.kind === 'incompatible' && badOv.candidate?.path === override)
    const okOv = selectBestPsmuxCandidate([appManaged, mkCand(override, app, 'override')], 'd:\\TOOLS\\PSMUX.EXE')
    assert.ok(okOv.kind === 'selected' && okOv.candidate.path === override)
  })
})

describe('managed psmux.conf, Windows probe script & parseWindowsProbeJson', () => {
  it('generates managed psmux.conf with set -g options and validates shell input', () => {
    const config = buildManagedPsmuxConfig('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
    const lines = config.split('\n').filter((l) => l.trim().length > 0)
    assert.ok(lines.every((l) => l.startsWith('# ') || l.startsWith('set -g ')))
    assert.deepEqual(lines.filter((l) => !l.startsWith('#')), [
      'set -g warm off',
      'set -g default-shell "C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe"',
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
    ])
    assert.ok(config.endsWith('\n') && !/^remain-on-exit on$/m.test(config) && !/^warm off$/m.test(config))
    assert.equal(buildManagedPsmuxConfig('  powershell.exe  ').split('\n')[3], 'set -g default-shell "powershell.exe"')
    for (const bad of ['', 'a\nb']) assert.throws(() => buildManagedPsmuxConfig(bad), isHelmxErr('validation_error', 400))
  })

  it('builds UTF-16LE probe script with managed layout, stale-dir gate, arch & override checks', () => {
    const { args, script } = buildWindowsProbeScript(['claude', 'codex', 'bad;rm -rf /', 'claude', '  agy  '])
    assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand'])
    assert.equal(Buffer.from(args[3]!, 'base64').toString('utf16le'), script)
    assert.ok(!script.includes('\r'))
    for (const snippet of [
      "$probeNames = @('claude', 'codex', 'agy')", "'psmux.exe'", 'Get-Command psmux.exe', "-Filter 'psmux-*'",
      '$env:HELMX_DATA_DIR', "'.helmx'", 'PROCESSOR_ARCHITEW6432', "'ARM64'", 'pwsh.exe',
      'WindowsPowerShell\\v1.0\\powershell.exe', 'HELMX_PSMUX_PATH', "'PSMUX_*_DEBUG'", 'Get-Command $name -All',
      "'.exe', '.cmd', '.bat', '.ps1'", 'ConvertTo-Json -Depth 6 -Compress', 'set -g remain-on-exit on',
      'ComputeHash', 'Move-Item -LiteralPath $tempPath -Destination $configPath -Force',
      `'${PSMUX_MANAGED_DIR_NAME_PATTERN_SOURCE.replace(/'/g, "''")}'`,
      'function Test-StaleManagedDir($subdir)', 'if (-not (Test-ManagedLayout $subdir)) { return $false }',
      'if (-not (Test-Path -LiteralPath $managedExe -PathType Leaf)) { return $true }',
      "if ($c.path -eq $managedExe) { return -not ($c.exitCode -eq 0 -and $c.versionOutput -match 'psmux\\s+\\d') }",
      'if (Test-StaleManagedDir $subdir) {',
      "if ($rawArch -eq 'AMD64') { $arch = 'x64' }", "if ($rawArch -eq 'ARM64') { $arch = 'arm64' }", '$arch = ""',
      '$overrideName = Split-Path -Leaf $envOverridePath', '(-not $overrideIsAbsolute) -or ($overrideName -ne $psmuxExeName)',
      "$psmuxExeName = 'psmux.exe'", 'overrideRejected = $overrideRejected', '$overrideIsAbsolute = $false',
      "$envOverridePath -match '^[a-zA-Z]:[\\\\/]'", "$envOverridePath -match '^\\\\\\\\[^\\\\/]+[\\\\/]'",
      "$envOverridePath -match '^\\\\\\\\[?.]'", 'if ((-not $overrideIsAbsolute) -or ($overrideName -ne $psmuxExeName)) {',
    ]) assert.ok(script.includes(snippet), `missing snippet: ${snippet}`)
    for (const forbidden of ['Get-Command tmux', 'Test-ManagedCurrent', '$hasCurrent', "else { $arch = 'x64' }"]) {
      assert.ok(!script.includes(forbidden), `unexpected snippet: ${forbidden}`)
    }

    // Contiguous override gate & no array-elision double blank lines
    const lines = script.split('\n')
    const gateIdx = lines.findIndex((l) => l.includes('(-not $overrideIsAbsolute) -or'))
    assert.deepEqual(lines.slice(gateIdx, gateIdx + 6), [
      '  if ((-not $overrideIsAbsolute) -or ($overrideName -ne $psmuxExeName)) {',
      '    $envOverridePath = $null', '    $overrideRejected = $true',
      '    $overrideRejectedPath = $env:HELMX_PSMUX_PATH', '  } else {', "    Add-Candidate $envOverridePath 'override'",
    ])
    for (let i = 1; i < lines.length; i += 1) assert.ok(!(lines[i] === '' && lines[i - 1] === ''), `blank at ${i}`)

    assert.equal(PSMUX_MANAGED_BIN_SUBDIR_PATTERN, 'psmux-<commitOrVer>-<arch>')
    assert.equal(PSMUX_EXECUTABLE_NAME, 'psmux.exe')
    assert.equal(recommendedManagedPsmuxPath('C:\\Users\\dev\\.helmx\\terminal\\bin', 'arm64'), 'C:\\Users\\dev\\.helmx\\terminal\\bin\\psmux-bfa1503-arm64\\psmux.exe')
    assert.equal(recommendedManagedPsmuxPath(undefined, 'x64'), '<nodeDataDir>\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe')

    for (const managed of ['psmux-bfa1503c-x64', 'psmux-bfa1503c-arm64', `psmux-${APPROVED_3_4_0_SHORT_COMMIT}-x64`, `psmux-${APPROVED_3_4_0_COMMITS[0]}-x64`, 'psmux-3.4.1-x64', 'psmux-v3.4.1-arm64']) {
      assert.equal(isManagedDirName(managed), true, managed)
    }
    for (const foreign of ['psmux-20aa1d7-x64', 'psmux-deadbee-x64', 'psmux-f1cf85e-x64', 'psmux-abc123-x64', 'psmux-bfa1503-x86', 'psmux', 'psmux-', 'tmux-3.4.0-x64', 'backups', 'psmux-bfa1503c-x64-old']) {
      assert.equal(isManagedDirName(foreign), false, foreign)
    }
    for (const [dir, exists, code, del] of [
      ['psmux-bfa1503c-x64', true, 0, false], ['psmux-bfa1503-x64', true, 0, false], ['psmux-3.4.1-x64', true, 0, false],
      ['psmux-bfa1503c-x64', false, null, true], ['psmux-bfa1503c-x64', true, 1, true],
      ['psmux-20aa1d7-x64', false, null, false], ['backups', false, null, false],
    ] as const) assert.equal(isStaleManagedDir(dir, exists, code), del, dir)
  })

  it('parses probe JSON across ready, noisy, missing, incompatible, arm64, error, arch, and override edge cases', () => {
    const ok = parseWindowsProbeJson(probeJson(), 1234)
    assert.equal(ok.status, 'ready')
    assert.equal(ok.available, true)
    assert.equal(ok.arch, 'x64')
    assert.equal(ok.version, 'psmux 3.4.0 (bfa1503 2026-12-13)')
    assert.equal(ok.buildCommit, 'bfa1503')
    assert.equal(ok.buildDate, '2026-12-13')
    assert.equal(ok.managedBinDir, PSMUX_CTX.binDir)
    assert.equal(ok.probedAt, 1234)
    assert.deepEqual(ok.installedBinaries, { claude: true, codex: true, agy: false })
    assert.deepEqual(ok.runtimeContext, {
      platform: 'win32', arch: 'x64', backend: 'psmux', binaryPath: MANAGED_BIN,
      binDir: PSMUX_CTX.binDir, configPath: PSMUX_CTX.configPath, dataDir: PSMUX_CTX.dataDir,
      defaultShell: PSMUX_CTX.defaultShell, osBuild: 26_300,
      resolvedBinaries: { claude: PSMUX_CTX.resolvedBinaries!.claude, codex: PSMUX_CTX.resolvedBinaries!.codex },
    })
    assert.equal(parseWindowsProbeJson(`#< CLIXML\n${probeJson()}\n`).status, 'ready')

    // Non-zero exitCode candidate refused
    const badExit = parseWindowsProbeJson(probeJson({
      candidates: [{ path: MANAGED_BIN, source: 'managed', exists: true, versionOutput: approvedOut(), exitCode: 1, error: null }],
    }))
    assert.equal(badExit.status, 'incompatible')
    assert.equal(badExit.available, false)
    assert.equal(badExit.runtimeContext, undefined)
    assert.match(badExit.errorMessage ?? '', /bfa1503/)

    // Missing / incompatible / overrideMissing
    const missing = parseWindowsProbeJson(probeJson({ candidates: [] }))
    assert.equal(missing.status, 'missing')
    assert.equal(missing.errorCode, 'terminal_psmux_unavailable')
    assert.equal(missing.installHint, `Place an approved psmux.exe at ${MANAGED_BIN} (the file name must stay psmux.exe; version and arch go in the parent directory), then re-run the probe.`)

    const incomp = parseWindowsProbeJson(probeJson({
      candidates: [{ path: PATH_BIN, source: 'path', exists: true, versionOutput: approvedOut('20aa1d7', '2026-12-13'), exitCode: 0, error: null }],
    }))
    assert.equal(incomp.status, 'incompatible')
    assert.equal(incomp.errorCode, 'terminal_psmux_incompatible')
    assert.equal(incomp.buildCommit, '20aa1d7')
    assert.match(incomp.errorMessage ?? '', /20aa1d7/)
    assert.match(incomp.errorMessage ?? '', /bfa1503/)
    assert.ok(incomp.installHint?.includes('\\psmux-bfa1503-x64\\psmux.exe') && !incomp.installHint?.includes('psmux-bfa1503-x64.exe'))

    const ovMissing = parseWindowsProbeJson(probeJson({ envOverridePath: 'D:\\gone\\psmux.exe', candidates: [] }))
    assert.equal(ovMissing.status, 'missing')
    assert.match(ovMissing.errorMessage ?? '', /HELMX_PSMUX_PATH/)
    assert.match(ovMissing.errorMessage ?? '', /No other location was probed/)

    // Higher PATH version + ARM64 + config/shell/JSON errors
    const newer = parseWindowsProbeJson(probeJson({
      arch: 'ARM64',
      candidates: [
        { path: MANAGED_BIN, source: 'managed', exists: true, versionOutput: approvedOut(), exitCode: 0, error: null },
        { path: PATH_BIN, source: 'path', exists: true, versionOutput: 'tmux 3.4.1\npsmux 3.4.1 (abc1234 2026-12-20)', exitCode: 0, error: null },
      ],
    }))
    assert.equal(newer.status, 'ready')
    assert.equal(newer.arch, 'arm64')
    assert.equal(newer.runtimeContext?.binaryPath, PATH_BIN)
    assert.equal(newer.runtimeContext?.arch, 'arm64')

    const cfgErr = parseWindowsProbeJson(probeJson({ configError: 'Access denied' }))
    assert.equal(cfgErr.status, 'error')
    assert.equal(cfgErr.errorCode, 'terminal_psmux_config_failed')
    assert.match(cfgErr.errorMessage ?? '', /Access denied/)
    assert.equal(parseWindowsProbeJson(probeJson({ defaultShell: null })).errorCode, 'terminal_probe_failed')
    assert.equal(parseWindowsProbeJson('not json').errorCode, 'terminal_probe_failed')
    assert.match(parseWindowsProbeJson('{ broken }').errorMessage ?? '', /invalid JSON/)

    // Unsupported architectures refused (no silent x64 fallback)
    for (const badArch of ['x86', '', '   ', 'ia64', 'wow64', 'UNKNOWN', 'null', 'x64_', undefined, null, 42, {}, []]) {
      const r = parseWindowsProbeJson(probeJson({ arch: badArch }))
      assert.equal(r.status, 'error', String(badArch))
      assert.equal(r.errorCode, 'terminal_platform_unsupported', String(badArch))
      assert.equal(r.arch, undefined)
      assert.equal(r.runtimeContext, undefined)
      assert.equal(r.installHint, undefined)
    }
    for (const [raw, mapped] of [['AMD64', 'x64'], ['x64', 'x64'], ['amd64', 'x64'], ['ARM64', 'arm64'], ['arm64', 'arm64']] as const) {
      const r = parseWindowsProbeJson(probeJson({ arch: raw }))
      assert.equal(r.status, 'ready')
      assert.equal(r.arch, mapped)
    }

    // HELMX_PSMUX_PATH wrong basename rejected on both node & hub
    for (const [ov, base] of [
      ['C:\\tools\\psmux-custom.exe', 'psmux-custom.exe'], ['C:\\tools\\PSMUX-BFA1503-X64.EXE', 'PSMUX-BFA1503-X64.EXE'],
      ['C:\\tools\\psmux.exe.bak', 'psmux.exe.bak'], ['C:\\tools\\tmux.exe', 'tmux.exe'], ['D:\\psmux', 'psmux'],
    ] as const) {
      const viaNode = parseWindowsProbeJson(probeJson({ envOverridePath: ov, overrideRejected: true, overrideRejectedPath: ov, candidates: [] }))
      assert.equal(viaNode.status, 'incompatible')
      assert.equal(viaNode.errorCode, 'terminal_psmux_incompatible')
      assert.match(viaNode.errorMessage ?? '', /must point at a binary named exactly 'psmux\.exe'/)
      assert.ok((viaNode.errorMessage ?? '').includes(base) && /No other location was probed/.test(viaNode.errorMessage ?? ''))
      const viaHub = parseWindowsProbeJson(probeJson({ envOverridePath: ov, candidates: [{ path: ov, source: 'override', exists: true, versionOutput: approvedOut(), exitCode: 0, error: null }] }))
      assert.equal(viaHub.status, 'incompatible')
      assert.equal(viaHub.runtimeContext, undefined)
    }

    // Relative / drive-relative / NT-prefix overrides rejected by both parser & validator
    for (const ov of ['.\\tools\\psmux.exe', './tools/psmux.exe', '..\\psmux.exe', 'psmux.exe', 'C:psmux.exe', 'C:tools\\psmux.exe', '\\psmux.exe', '\\\\?\\C:\\tools\\psmux.exe', '\\\\.\\C:\\tools\\psmux.exe']) {
      const r = parseWindowsProbeJson(probeJson({ envOverridePath: ov, candidates: [{ path: ov, source: 'override', exists: true, versionOutput: approvedOut(), exitCode: 0, error: null }] }))
      assert.equal(r.status, 'incompatible', ov)
      assert.equal(r.errorCode, 'terminal_psmux_incompatible')
      assert.equal(r.runtimeContext, undefined)
      assert.ok((r.errorMessage ?? '').includes(ov))
      assert.match(r.errorMessage ?? '', ov.startsWith('\\\\?\\') || ov.startsWith('\\\\.\\') ? /NT device \/ extended-length prefix/ : /must be an absolute Windows path/)
      assert.equal(isValidPsmuxOverridePath(ov), false, ov)
    }
    for (const okOv of ['C:\\tools\\psmux.exe', 'C:\\Tools\\PSMUX.EXE', 'c:/TOOLS/PSMUX.exe', 'D:\\psmux dir\\psmux.exe', '\\\\srv\\share\\tools\\psmux.exe', '\\\\srv\\share\\psmux.exe']) {
      assert.equal(isValidPsmuxOverridePath(okOv), true, okOv)
      const r = parseWindowsProbeJson(probeJson({ envOverridePath: okOv, candidates: [{ path: okOv, source: 'override', exists: true, versionOutput: approvedOut(), exitCode: 0, error: null }] }))
      assert.equal(r.status, 'ready', okOv)
      assert.equal(r.runtimeContext?.binaryPath, okOv)
    }
  })
})

describe('resolveWindowsCommand', () => {
  it('resolves shims, wraps .ps1, fails closed on bare/relative/non-launchable paths, and enforces adapter boundary', () => {
    assert.deepEqual(resolveWindowsCommand('codex', ['--model', 'gpt-5.4'], PSMUX_CTX), { kind: 'resolved', command: PSMUX_CTX.resolvedBinaries!.codex, args: ['--model', 'gpt-5.4'] })
    assert.deepEqual(resolveWindowsCommand('claude', [], PSMUX_CTX), { kind: 'resolved', command: PSMUX_CTX.resolvedBinaries!.claude, args: [] })
    assert.deepEqual(resolveWindowsCommand('CLAUDE', [], PSMUX_CTX), { kind: 'resolved', command: PSMUX_CTX.resolvedBinaries!.claude, args: [] })
    assert.deepEqual(resolveWindowsCommand('C:\\tools\\x.bat', ['a'], PSMUX_CTX), { kind: 'resolved', command: 'C:\\tools\\x.bat', args: ['a'] })
    for (const abs of ['c:/tools/x.cmd', '\\\\srv\\share\\claude.exe', 'C:\\Tools\\Script.PS1']) {
      assert.equal(resolveWindowsCommand(abs, [], PSMUX_CTX).kind, 'resolved', abs)
    }
    assert.deepEqual(resolveWindowsCommand('agy', ['--resume'], PSMUX_CTX), {
      kind: 'resolved', command: PSMUX_CTX.defaultShell,
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PSMUX_CTX.resolvedBinaries!.agy, '--resume'],
    })
    assert.deepEqual(resolveWindowsCommand('C:\\Tools\\Script.PS1', [], { platform: 'win32', backend: 'psmux', binaryPath: 'x' }), {
      kind: 'resolved', command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Tools\\Script.PS1'],
    })

    for (const bad of [
      'unknown-cli', 'agy.ps1', 'codex.exe', './claude.cmd', '..\\claude.exe', 'tools\\claude.cmd',
      'C:claude.exe', 'C:\\tools\\', 'C:\\tools\\claude', 'C:\\tools\\claude.sh', 'C:\\tools\\claude.exe.txt',
      '\\\\?\\C:\\tools\\claude.exe', '\\\\.\\C:\\tools\\claude.exe', '',
    ]) {
      const r = resolveWindowsCommand(bad, ['x'], PSMUX_CTX)
      assert.ok(r.kind === 'unresolved' && r.reason.length > 0, JSON.stringify(bad))
    }
    const broken = resolveWindowsCommand('claude', [], { platform: 'win32', backend: 'psmux', binaryPath: 'x', resolvedBinaries: { claude: 'claude' } })
    assert.ok(broken.kind === 'unresolved' && /not an absolute .exe/.test(broken.reason))

    // Adapter boundary rejects unlaunchable commands; no/empty command creates shell
    assert.throws(() => PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work', command: 'unknown-cli' }), isHelmxErr('validation_error', 400))
    assert.throws(() => PsmuxAdapter.buildRespawnPaneArgs(PSMUX_CTX, { ownerId: OWNER, target: 'term_01', cwd: 'C:\\work', command: '.\\claude.cmd' }), isHelmxErr('validation_error', 400))
    assert.throws(() => PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work', command: 'C:\\tools\\claude' }), isHelmxErr('validation_error', 400))
    assert.throws(() => PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work', command: 'nope' }), (e: unknown) => e instanceof HelmxError && /never searches PATH/.test(e.message))

    const shellArgv = PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work' })
    assert.equal(shellArgv.includes('--'), false)
    assert.deepEqual(shellArgv.slice(-3), ['-P', '-F', '#{pane_id}'])
    assert.equal(PsmuxAdapter.buildRespawnPaneArgs(PSMUX_CTX, { ownerId: OWNER, target: 'term_01', cwd: 'C:\\work' }).includes('--'), false)
    assert.equal(PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_02', cwd: 'C:\\work', command: '' }).includes('--'), false)
  })
})

describe('splitLiteralChunks & buildControlSendLiteralCommands', () => {
  const isCont = (b: number | undefined) => b !== undefined && (b & 0xc0) === 0x80
  const assertWellFormed = (chunks: Uint8Array[], input: Uint8Array, maxBytes: number, label: string) => {
    assert.equal(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('binary'), Buffer.from(input).toString('binary'), label)
    for (const c of chunks) {
      assert.ok(c.length > 0 && c.length <= maxBytes && !isCont(c[0]) && c[c.length - 1]! < 0xc0 && c[c.length - 2] !== 0x1b, label)
    }
    for (let i = 1; i < chunks.length; i += 1) {
      assert.ok(!isCont(chunks[i]![0]) && chunks[i - 1]![chunks[i - 1]!.length - 1] !== 0x1b, `${label}: split`)
    }
  }

  it('chunks ASCII, UTF-8 code points, VT sequences, oversized sequences, and lone/truncated ESC safely', () => {
    assert.deepEqual(splitLiteralChunks(''), [])
    assert.equal(splitLiteralChunks('abc')[0]!.length, 3)
    const long = 'a'.repeat(600)
    assert.deepEqual(splitLiteralChunks(long).map((c) => c.length), [256, 256, 88])
    assert.deepEqual(splitLiteralChunks(long, 64).map((c) => c.length), [64, 64, 64, 64, 64, 64, 64, 64, 64, 24])
    assert.equal(splitLiteralChunks('a'.repeat(40), 4)[0]!.length, 16)
    assert.equal(splitLiteralChunks(long, 10_000)[0]!.length, 256)

    const three = enc.encode(`${'a'.repeat(254)}中b`)
    const threeChunks = splitLiteralChunks(three)
    assert.deepEqual(threeChunks.map((c) => c.length), [254, 4])
    assertWellFormed(threeChunks, three, 256, '3-byte')
    assert.equal(dec.decode(threeChunks[1]), '中b')

    const four = enc.encode(`${'a'.repeat(253)}🚀b`)
    const fourChunks = splitLiteralChunks(four)
    assert.deepEqual(fourChunks.map((c) => c.length), [253, 5])
    assertWellFormed(fourChunks, four, 256, '4-byte')
    assert.equal(dec.decode(fourChunks[1]), '🚀b')

    const mixed = enc.encode(`${'中文测试'.repeat(60)}${'🚀'.repeat(30)}mixed ascii 中英混排`.repeat(3))
    const mixedChunks = splitLiteralChunks(mixed)
    assert.ok(mixedChunks.length > 10)
    assertWellFormed(mixedChunks, mixed, 256, 'mixed')
    for (const c of mixedChunks) assert.ok(!dec.decode(c).includes('\ufffd'))

    for (const [label, text] of [
      ['CSI arrow', `${'a'.repeat(254)}${ESC}[Ab`], ['CSI paste', `${'a'.repeat(250)}${ESC}[200~x`],
      ['SS3 F1', `${'a'.repeat(253)}${ESC}OPq`], ['OSC BEL', `${'a'.repeat(250)}${ESC}]0;title${BEL}z`],
      ['OSC ST', `${'a'.repeat(250)}${ESC}]0;title${ESC}\\z`],
    ] as const) {
      const bytes = enc.encode(text)
      const chunks = splitLiteralChunks(bytes)
      assertWellFormed(chunks, bytes, 256, label)
      for (const c of chunks) {
        const s = Buffer.from(c).toString('utf8')
        assert.ok(!/\x1b\[[0-9;?]*$/.test(s) && !/\x1b[OPX]$/.test(s) && !/\x1b\][^\x07\x1b]*$/.test(s) && !s.endsWith(ESC), label)
      }
    }

    const hugeOsc = enc.encode(`${ESC}]52;c;${'A'.repeat(400)}${BEL}`)
    assert.deepEqual(splitLiteralChunks(hugeOsc).map((c) => c.length), [hugeOsc.length])
    assert.equal(splitLiteralChunks(enc.encode(`${ESC}[${';1'.repeat(200)}A`)).length, 1)
    assert.deepEqual(splitLiteralChunks(enc.encode(`${'a'.repeat(255)}${ESC}`)).map((c) => c.length), [256])
    assert.deepEqual(splitLiteralChunks(enc.encode(`${'a'.repeat(255)}${ESC}[`), 256).map((c) => c.length), [255, 2])
  })

  it('emits valid hex (-H) and mixed literal (-l/-H) send-keys commands with custom chunk limits', () => {
    const payload = `${'中文测试'.repeat(40)}${ESC}[200~x${ESC}[201~`
    const hexCmds = buildControlSendLiteralCommands('%0', payload, true)
    assert.ok(hexCmds.length >= 2)
    const restored: number[] = []
    for (const cmd of hexCmds) {
      assert.ok(cmd.startsWith('send-keys -t %0 -H ') && /^[\x20-\x7e]+$/.test(cmd))
      const tokens = cmd.slice('send-keys -t %0 -H '.length).split(' ')
      assert.ok(tokens.length <= 256)
      for (const t of tokens) restored.push(Number.parseInt(t, 16))
    }
    assert.equal(dec.decode(new Uint8Array(restored)), payload)
    assert.deepEqual(buildControlSendLiteralCommands('%0', '', true), [])
    assert.deepEqual(buildControlSendLiteralCommands('%0', new Uint8Array(0), true), [])

    const litCmds = buildControlSendLiteralCommands('%0', `${ESC}[200~${'中文测试'.repeat(40)}${ESC}[201~`, false)
    assert.equal(litCmds[0], 'send-keys -t %0 -H 1b 5b 32 30 30 7e')
    assert.equal(litCmds[litCmds.length - 1], 'send-keys -t %0 -H 1b 5b 32 30 31 7e')
    const middle = litCmds.slice(1, -1)
    assert.equal(middle.length, Math.ceil(enc.encode('中文测试'.repeat(40)).length / 256))
    for (const cmd of middle) assert.ok(cmd.startsWith('send-keys -t %0 -l -- ') && !cmd.includes('\ufffd') && !cmd.includes(ESC))

    assert.deepEqual(buildControlSendLiteralCommands('%1', `${'a'.repeat(254)}${ESC}[Ab`, false), [
      `send-keys -t %1 -l -- ${'a'.repeat(254)}`, 'send-keys -t %1 -H 1b 5b 41', 'send-keys -t %1 -l -- b',
    ])
    assert.throws(() => TmuxAdapter.buildControlSendNamedKeyCommand('%0', 'Enter; kill-server'), isHelmxErr('validation_error', 400))

    const custom = buildControlSendLiteralCommands('%0', 'a'.repeat(100), true, 32)
    assert.equal(custom.length, 4)
    assert.ok(custom.every((c) => c.slice('send-keys -t %0 -H '.length).split(' ').length <= 32))
  })
})

describe('getAdapter, TmuxAdapter & PsmuxAdapter', () => {
  it('routes platforms and preserves clearHistoryMode / argv contracts', () => {
    assert.equal(getAdapter('win32'), PsmuxAdapter)
    assert.equal(getAdapter('linux'), TmuxAdapter)
    assert.equal(getAdapter('darwin'), TmuxAdapter)
    assert.equal(PsmuxAdapter.kind, 'psmux')
    assert.equal(TmuxAdapter.kind, 'tmux')
    assert.equal(TmuxAdapter.clearHistoryMode, 'control')
    assert.equal(PsmuxAdapter.clearHistoryMode, 'exec')
    assert.equal(TmuxAdapter.buildControlClearHistoryCommand('%0'), 'clear-history -t %0')
    assert.equal(PsmuxAdapter.buildControlClearHistoryCommand('%0'), 'clear-history -t %0')
    assert.deepEqual(PsmuxAdapter.buildClearHistoryArgs(PSMUX_CTX, OWNER, 'term_01'), ['-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'clear-history', '-t', 'term_01'])
    assert.deepEqual(TmuxAdapter.buildClearHistoryArgs(PSMUX_CTX, OWNER, 'term_01'), ['-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', 'clear-history', '-t', 'term_01'])
  })

  it('TmuxAdapter builds CLI/control commands and classifies list-sessions results', () => {
    const argv = TmuxAdapter.buildNewSessionArgs(PSMUX_CTX, {
      ownerId: OWNER, sessionName: 'term_01', cwd: '/workspace/my app', cols: 100, rows: 40,
      env: { HELMX_TERMINAL_ID: 'term_01', FOO: 'bar; rm -rf /' }, command: 'agy', args: ['--model', 'gemini; echo pwn'],
    })
    assert.deepEqual(argv.slice(0, 4), ['-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null'])
    const nsIdx = argv.indexOf('new-session')
    const hlIdx = argv.indexOf('history-limit')
    assert.ok(hlIdx > 0 && hlIdx < nsIdx && argv[hlIdx + 1] === '10000')
    assert.deepEqual(argv.slice(nsIdx, nsIdx + 15), ['new-session', '-d', '-s', 'term_01', '-c', '/workspace/my app', '-x', '100', '-y', '40', '-e', 'HELMX_TERMINAL_ID=term_01', '-e', 'FOO=bar; rm -rf /', '-P'])
    assert.deepEqual(argv.slice(argv.indexOf('--')), ['--', 'agy', '--model', 'gemini; echo pwn'])

    assert.deepEqual(TmuxAdapter.buildSetOptionArgs(PSMUX_CTX, OWNER, 'term_01', 'remain-on-exit', 'on', 'window'), ['-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', 'set-option', '-w', '-t', 'term_01', 'remain-on-exit', 'on'])
    assert.deepEqual(TmuxAdapter.buildRespawnPaneArgs(PSMUX_CTX, { ownerId: OWNER, target: '%3', cwd: '/w', env: { A: '1' }, command: 'claude' }), ['-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', 'respawn-pane', '-k', '-t', '%3', '-c', '/w', '-e', 'A=1', '--', 'claude'])
    assert.deepEqual(TmuxAdapter.buildListSessionsArgs(PSMUX_CTX, OWNER), ['-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', 'list-sessions', '-F', LIST_SESSIONS_FORMAT])
    assert.deepEqual(TmuxAdapter.buildKillSessionArgs(PSMUX_CTX, OWNER, 'term_01'), ['-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', 'kill-session', '-t', 'term_01'])
    assert.deepEqual(TmuxAdapter.buildControlAttachArgs(PSMUX_CTX, OWNER, 'term_01', { pauseAfterSec: 2 }), ['-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', '-C', 'attach-session', '-t', 'term_01', '-f', 'pause-after=2'])
    assert.equal(TmuxAdapter.buildControlResizeCommand(120, 30), 'refresh-client -C 120x30')
    assert.equal(TmuxAdapter.buildControlResizeCommand(0, 0), 'refresh-client -C 10x4')
    assert.equal(TmuxAdapter.buildControlResizeCommand(10_000, 10_000), 'refresh-client -C 500x200')
    assert.equal(TmuxAdapter.buildControlCapturePaneCommand('%0', { ansi: true, startLine: '-', endLine: '-' }), 'capture-pane -p -e -S - -E - -t %0')
    assert.equal(TmuxAdapter.buildControlCapturePaneCommand('%0', { ansi: false }), 'capture-pane -p -t %0')
    assert.equal(TmuxAdapter.buildControlCapturePaneCommand('%0', { startLine: -2000 }), 'capture-pane -p -S -2000 -t %0')
    assert.equal(TmuxAdapter.buildControlHydrationQueryCommand('%0'), 'display-message -p -t %0 "#{pane_id}\t#{alternate_on}\t#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{pane_width}\t#{pane_height}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_current_command}\t#{pane_title}\t#{@helmx_state}\t#{pane_pid}"')
    assert.equal(TmuxAdapter.buildControlSendNamedKeyCommand('%0', 'C-c'), 'send-keys -t %0 C-c')
    assert.equal(TmuxAdapter.buildControlInterruptCommand('%0'), 'send-keys -t %0 C-c')
    assert.deepEqual(TmuxAdapter.buildExecEnv(PSMUX_CTX, { A: '1' }), { env: { A: '1' }, unsetEnv: [] })

    assert.deepEqual(TmuxAdapter.parseListSessionsResult('term_01\t%0', '', 0), { kind: 'ok', stdout: 'term_01\t%0' })
    for (const err of ['no server running on /tmp/tmux-1000/helmx-a1b2c3d4e5f6', 'no sessions', 'error connecting to /tmp/x: No such file or directory']) {
      assert.deepEqual(TmuxAdapter.parseListSessionsResult('', err, 1), { kind: 'empty' })
    }
    assert.deepEqual(TmuxAdapter.parseListSessionsResult('', 'lost server', 1), { kind: 'error', message: 'lost server' })
    assert.deepEqual(TmuxAdapter.parseListSessionsResult('', '', 1), { kind: 'error', message: 'tmux list-sessions exited with code 1' })
    assert.deepEqual(TmuxAdapter.parseListSessionsResult('', 'some output', 2), { kind: 'error', message: 'some output' })
  })

  it('PsmuxAdapter enforces env hygiene, split flags, -C attach, comma resize, and list-sessions parsing', () => {
    const spec = PsmuxAdapter.buildExecEnv(PSMUX_CTX, { COLORTERM: 'truecolor', HELMX_TERMINAL_ID: 'term_01' })
    assert.deepEqual(spec, {
      env: { COLORTERM: 'truecolor', HELMX_TERMINAL_ID: 'term_01', PSMUX_DATA_DIR: PSMUX_CTX.dataDir!, PSMUX_NO_WARM: '1' },
      unsetEnv: ['PSMUX_*_DEBUG', 'PSMUX_LATENCY_LOG', 'TMUX', 'PSMUX', 'SHELL'],
    })
    assert.deepEqual(PSMUX_DEFAULT_UNSET_ENV, ['PSMUX_*_DEBUG', 'PSMUX_LATENCY_LOG', 'TMUX', 'PSMUX', 'SHELL'])

    const hostile = PsmuxAdapter.buildExecEnv(PSMUX_CTX, {
      psmux_data_dir: 'C:\\evil', PSMUX_NO_WARM: '0', PSMUX_CC_DEBUG: '1', psmux_cc_debug: '1',
      PSMUX_LATENCY_LOG: 'C:\\tmp\\latency.log', PSMUX_TCP_DEBUG: '1', TMUX: '/tmp/tmux', tmux: '/tmp/tmux',
      PSMUX: '/tmp/psmux', SHELL: '/usr/bin/bash', Shell: 'C:\\Git\\bin\\bash.exe',
      COLORTERM: 'truecolor', HELMX_TERMINAL_ID: 'term_01', PSMUX_KEEP_ME: '1',
    })
    assert.deepEqual(hostile.env, {
      COLORTERM: 'truecolor', HELMX_TERMINAL_ID: 'term_01', PSMUX_KEEP_ME: '1',
      PSMUX_DATA_DIR: PSMUX_CTX.dataDir!, PSMUX_NO_WARM: '1',
    })
    assert.throws(() => PsmuxAdapter.buildExecEnv({ platform: 'win32', backend: 'psmux', binaryPath: 'x' }, undefined), isHelmxErr('terminal_psmux_unavailable', 500))

    const argv = PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, {
      ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work\\my app', cols: 120, rows: 30,
      env: { HELMX_TERMINAL_ID: 'term_01' }, command: 'claude', args: ['--model', 'opus'],
    })
    assert.deepEqual(argv, [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', PSMUX_CTX.configPath!, 'new-session', '-d', '-s', 'term_01',
      '-c', 'C:\\work\\my app', '-x', '120', '-y', '30', '-e', 'HELMX_TERMINAL_ID=term_01',
      '-P', '-F', '#{pane_id}', '--', PSMUX_CTX.resolvedBinaries!.claude, '--model', 'opus',
    ])
    assert.ok(!argv.includes(';'))
    const ps1 = PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_02', cwd: 'C:\\work', command: 'agy', args: ['x'] })
    assert.deepEqual(ps1.slice(ps1.indexOf('--')), ['--', PSMUX_CTX.defaultShell!, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PSMUX_CTX.resolvedBinaries!.agy, 'x'])
    assert.throws(() => PsmuxAdapter.buildNewSessionArgs({ platform: 'win32', backend: 'psmux', binaryPath: 'x' }, { ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work' }), isHelmxErr('terminal_psmux_unavailable', 500))

    const setWin = PsmuxAdapter.buildSetOptionArgs(PSMUX_CTX, OWNER, 'term_01', 'remain-on-exit', 'on', 'window')
    assert.deepEqual(PsmuxAdapter.buildSetOptionArgs(PSMUX_CTX, OWNER, 'term_01', '@helmx_owner', OWNER, 'session'), ['-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'set-option', '-t', 'term_01', '@helmx_owner', OWNER])
    assert.deepEqual(setWin, ['-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'set-option', '-w', '-t', 'term_01', 'remain-on-exit', 'on'])
    assert.deepEqual(PsmuxAdapter.buildSetOptionArgs(PSMUX_CTX, OWNER, '%0', 'x', 'y', 'pane'), ['-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'set-option', '-p', '-t', '%0', 'x', 'y'])
    const respawn = PsmuxAdapter.buildRespawnPaneArgs(PSMUX_CTX, { ownerId: OWNER, target: 'term_01', cwd: 'C:\\work', env: { A: '1' }, command: 'codex', args: [] })
    assert.deepEqual(respawn, ['-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'respawn-pane', '-k', '-t', 'term_01', '-c', 'C:\\work', '-e', 'A=1', '--', PSMUX_CTX.resolvedBinaries!.codex])
    for (const a of [setWin, respawn]) assert.ok(!a.some((x) => /^-[a-z]{2,}$/.test(x)))
    assert.deepEqual(PsmuxAdapter.buildListSessionsArgs(PSMUX_CTX, OWNER), ['-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'list-sessions', '-F', LIST_SESSIONS_FORMAT])
    assert.deepEqual(PsmuxAdapter.buildKillSessionArgs(PSMUX_CTX, OWNER, 'term_01'), ['-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'kill-session', '-t', 'term_01'])

    const attach = PsmuxAdapter.buildControlAttachArgs(PSMUX_CTX, OWNER, 'term_01', { pauseAfterSec: 2 })
    assert.deepEqual(attach, ['-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', '-C', 'attach-session', '-t', 'term_01'])
    assert.deepEqual(PsmuxAdapter.buildControlAttachArgs(PSMUX_CTX, OWNER, 'term_01'), attach)

    assert.equal(PsmuxAdapter.buildControlResizeCommand(120, 30), 'refresh-client -C 120,30')
    assert.equal(PsmuxAdapter.buildControlResizeCommand(9999, 2), 'refresh-client -C 500,4')
    assert.equal(PsmuxAdapter.buildControlCapturePaneCommand('%0', { ansi: true, startLine: '-', endLine: '-' }), 'capture-pane -p -e -S - -E - -t %0')
    assert.equal(PsmuxAdapter.buildControlHydrationQueryCommand('%0'), TmuxAdapter.buildControlHydrationQueryCommand('%0'))
    assert.equal(PsmuxAdapter.buildControlSendNamedKeyCommand('%0', 'Enter'), 'send-keys -t %0 Enter')
    assert.equal(PsmuxAdapter.buildControlInterruptCommand('%0'), 'send-keys -t %0 C-c')
    assert.throws(() => PsmuxAdapter.buildControlSendNamedKeyCommand('%0', 'C-c; kill-server'), isHelmxErr('validation_error', 400))
    assert.deepEqual(PsmuxAdapter.buildControlSendLiteralCommands('%0', '中'.repeat(200), true), TmuxAdapter.buildControlSendLiteralCommands('%0', '中'.repeat(200), true))

    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('term_01\t%0', '', 0), { kind: 'ok', stdout: 'term_01\t%0' })
    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('', 'no server running on C:\\Users\\dev\\.helmx\\terminal\\psmux-data (-L helmx-a1b2c3d4e5f6)', 1), { kind: 'empty' })
    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('', 'no sessions', 1), { kind: 'empty' })
    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('', 'psmux: command not found', 127), { kind: 'error', message: 'psmux: command not found' })
    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('partial', '', 1), { kind: 'error', message: 'partial' })
    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('', '', 1), { kind: 'error', message: 'psmux list-sessions exited with code 1' })
    assert.equal(PsmuxAdapter.parseListSessionsResult('', 'error connecting: No such file or directory', 1).kind, 'error')
  })
})

describe('TmuxControlParser blank-line tolerance (psmux attach stream)', () => {
  it('ignores blank lines outside blocks, preserves blank lines inside blocks, and keeps command queue intact', async () => {
    const notifications: string[] = []
    const errors: string[] = []
    const outputs: string[] = []
    const unsolicited: number[] = []
    const parser = new TmuxControlParser({
      onNotification: (ev) => notifications.push(ev.raw),
      onProtocolError: (ev) => errors.push(ev.code),
      onOutput: (ev) => outputs.push(dec.decode(ev.data)),
      onUnsolicitedCommand: (res) => unsolicited.push(res.commandNumber),
    })

    const p1 = parser.enqueueCommand()
    parser.feed(enc.encode('\n%window-add %0\n%sessions-changed 1\n\n\r\n%session-changed $1 term_01\n'))
    assert.equal(parser.pendingCommandCount, 1)
    assert.deepEqual(errors, [])
    assert.deepEqual(notifications, ['%window-add %0', '%sessions-changed 1', '%session-changed $1 term_01'])

    parser.feed(enc.encode('%output %0 hello\\015\\012\n\n%begin 1700000000 1 1\ncapture line\n\n%end 1700000000 1 1\n'))
    const r1 = await p1
    assert.deepEqual(r1.lines, ['capture line', ''])
    assert.equal(r1.flags, 1)
    assert.deepEqual(outputs, ['hello\r\n'])

    const ok = parser.enqueueCommand()
    const fail = parser.enqueueCommand()
    const trailing = parser.enqueueCommand()
    parser.feed(enc.encode([
      '', '%window-add %0', '', '%begin 1700000000 1 1', '%0', '%end 1700000000 1 1', '',
      '%begin 1700000001 2 1', "can't find pane: %99", '%error 1700000001 2 1', '',
      '%begin 1700000002 3 1', 'done', '%end 1700000002 3 1', '',
    ].join('\n')))
    assert.deepEqual((await ok).lines, ['%0'])
    await assert.rejects(fail, /can't find pane/)
    assert.deepEqual((await trailing).lines, ['done'])
    assert.deepEqual(unsolicited, [])
    assert.deepEqual(errors, [])
    assert.equal(parser.pendingCommandCount, 0)

    // flags=0 block and stray %end are still distinguished
    const pLast = parser.enqueueCommand()
    parser.feed(enc.encode('\n%begin 1 10 0\n%end 1 10 0\n\n%end 1 10 1\n'))
    assert.deepEqual(unsolicited, [10])
    assert.deepEqual(errors, ['unexpected_block_end'])
    assert.equal(parser.pendingCommandCount, 1)
    parser.feed(enc.encode('%begin 1 11 1\nok\n%end 1 11 1\n'))
    assert.deepEqual((await pLast).lines, ['ok'])
  })
})
