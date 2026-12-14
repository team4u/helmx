/**
 * Wave 2A pure adapter layer: the stateless dual-backend `MultiplexerAdapter` (`tmux` / `psmux`), the
 * psmux version whitelist gate & candidate selection, the managed `psmux.conf` and Windows probe
 * script/parser, Windows preset command resolution, the UTF-8 / VT aware literal chunker, and the
 * `TmuxControlParser` blank-line tolerance observed on a native Windows psmux node.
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

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8')
const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)

function isHelmxError(code: string, status: number): (err: unknown) => boolean {
  return (err: unknown) => err instanceof HelmxError && err.code === code && err.status === status
}

const OWNER = 'a1b2c3d4e5f6'
const PSMUX_CTX: NodeTerminalRuntimeContext = {
  platform: 'win32',
  arch: 'x64',
  backend: 'psmux',
  binaryPath: 'C:\\Users\\dev\\.helmx\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe',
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

function approvedVersionOutput(commit = 'bfa1503', date = '2026-12-13'): string {
  return `tmux 3.4.0\npsmux 3.4.0 (${commit} ${date})`
}

function candidate(path: string, versionOutput: string, source: PsmuxCandidate['source'] = 'managed'): PsmuxCandidate {
  return { path, source, exists: true, versionOutput, exitCode: 0 }
}

function probeJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    arch: 'x64',
    osBuild: 26_300,
    binDir: 'C:\\Users\\dev\\.helmx\\terminal\\bin',
    dataDir: 'C:\\Users\\dev\\.helmx\\terminal\\psmux-data',
    configPath: 'C:\\Users\\dev\\.helmx\\terminal\\psmux.conf',
    defaultShell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    envOverridePath: null,
    candidates: [
      {
        path: 'C:\\Users\\dev\\.helmx\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe',
        source: 'managed',
        exists: true,
        versionOutput: approvedVersionOutput(),
        exitCode: 0,
        error: null,
      },
    ],
    installedBinaries: { claude: true, codex: true, agy: false },
    resolvedBinaries: {
      claude: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd',
      codex: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.exe',
    },
    configError: null,
    ...overrides,
  })
}

// ===========================================================================
// 1. Identifier safety (namespace / psmux `<ns>__<session>.port`)
// ===========================================================================

describe('terminal adapter identifier safety', () => {
  it('accepts the existing ownerId / sessionName charset and derives the helmx-<ownerId> namespace', () => {
    assert.equal(assertValidOwnerId(OWNER), OWNER)
    assert.equal(assertValidOwnerId('ab-c_XY'), 'ab-c_XY')
    assert.equal(assertValidSessionName('term_0123456789ab'), 'term_0123456789ab')
    assert.equal(tmuxSocketName(OWNER), 'helmx-a1b2c3d4e5f6')
    assert.equal(assertValidSessionName('a'), 'a')
  })

  it('rejects consecutive double underscores (psmux registry file collision) and Windows-forbidden file name characters', () => {
    for (const badOwner of ['ab__cd', 'a_b__c', '____', 'ab cd', 'ab<cd', 'ab>cd', 'ab:cd', 'ab"cd', 'ab/cd', 'ab\\cd', 'ab|cd', 'ab?cd', 'ab*cd', 'ab\u0000cd', 'ab\u001bcd', 'abc', 'a'.repeat(49), '']) {
      assert.throws(() => assertValidOwnerId(badOwner), isHelmxError('validation_error', 400), `ownerId ${JSON.stringify(badOwner)}`)
    }
    for (const badSession of ['term__01', '__term', 'a_b__c', 'term 01', 'term<01', 'term:01', 'term"01', 'term/01', 'term\\01', 'term|01', 'term?01', 'term*01', 'term\u007f', '', 'a'.repeat(65)]) {
      assert.throws(() => assertValidSessionName(badSession), isHelmxError('validation_error', 400), `sessionName ${JSON.stringify(badSession)}`)
    }
    // A single underscore and leading / trailing single underscores remain valid.
    assert.equal(assertValidOwnerId('_ab-cd_'), '_ab-cd_')
    assert.equal(assertValidSessionName('term_01_a'), 'term_01_a')
    // The diagnostic names the rule, so a human can fix the identifier.
    assert.throws(
      () => assertValidOwnerId('ab__cd'),
      (err: unknown) => err instanceof HelmxError && /without '__'/.test(err.message),
    )
  })

  it('refuses invalid pane / session targets before they reach a command string', () => {
    assert.throws(() => TmuxAdapter.buildControlSendNamedKeyCommand('%0; kill-server', 'Enter'), isHelmxError('validation_error', 400))
    assert.throws(() => PsmuxAdapter.buildKillSessionArgs(PSMUX_CTX, OWNER, 'term_01; rm -rf /'), isHelmxError('validation_error', 400))
    assert.throws(() => PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'bad__name', cwd: 'C:\\work' }), isHelmxError('validation_error', 400))
  })
})

// ===========================================================================
// 2. psmux version whitelist gate & candidate selection
// ===========================================================================

describe('psmux version whitelist gate', () => {
  it('parses the two-line `-V` output and a single psmux line', () => {
    const twoLines = parsePsmuxVersionOutput(approvedVersionOutput())
    assert.deepEqual(twoLines, {
      raw: 'psmux 3.4.0 (bfa1503 2026-12-13)',
      semver: '3.4.0',
      major: 3,
      minor: 4,
      patch: 0,
      commit: 'bfa1503',
      buildDate: '2026-12-13',
    })
    // The `tmux 3.4.0` line is dropped: the alias hides the commit and can never be authoritative.
    assert.equal(parsePsmuxVersionOutput('tmux 3.4.0'), undefined)
    // A `next-` / non-numeric psmux version line cannot be gated and is rejected.
    assert.equal(parsePsmuxVersionOutput('psmux next-3.6'), undefined)
    assert.equal(parsePsmuxVersionOutput('tmux next-3.6\npsmux next-3.6'), undefined)
    assert.deepEqual(parsePsmuxVersionOutput('psmux 3.4.1\r\n'), {
      raw: 'psmux 3.4.1',
      semver: '3.4.1',
      major: 3,
      minor: 4,
      patch: 1,
    })
    assert.equal(parsePsmuxVersionOutput(''), undefined)
    assert.equal(parsePsmuxVersionOutput('psmux unknown'), undefined)
  })

  it('accepts >= 3.4.1 and the approved 3.4.0 commit prefix, and rejects everything else', () => {
    assert.equal(APPROVED_3_4_0_COMMITS.length, 1)
    assert.ok(APPROVED_3_4_0_COMMITS[0]!.startsWith('bfa1503cda'))
    assert.equal(APPROVED_3_4_0_SHORT_COMMIT, 'bfa1503')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput('psmux 3.4.1')), 'ready')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput('psmux 3.5.0')), 'ready')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput('psmux 4.0.0')), 'ready')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput(approvedVersionOutput())), 'ready')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput(approvedVersionOutput(APPROVED_3_4_0_COMMITS[0]!))), 'ready')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput(approvedVersionOutput('BFA1503', '2026-12-13'))), 'ready')
    // Official v3.4.0 and any other 3.4.0 build are refused: no blacklist, no date-based acceptance.
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput(approvedVersionOutput('20aa1d7', '2026-12-13'))), 'incompatible')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput(approvedVersionOutput('deadbee', '2099-01-01'))), 'incompatible')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput(approvedVersionOutput('f1cf85e', '2026-12-14'))), 'incompatible')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput('psmux 3.4.0 (2026-12-13)')), 'incompatible')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput('psmux 3.4.0')), 'incompatible')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput('psmux 3.4.0 (bfa150)')), 'incompatible', 'commit prefix must be at least 7 hex chars')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput('psmux 3.3.0 (bfa1503 2026-12-13)')), 'incompatible')
    assert.equal(evaluatePsmuxVersion(parsePsmuxVersionOutput('psmux 3.4.0 (bfa1503cda5f10b87d168af7f51c2f7564447c08 2026-12-13)')), 'incompatible', 'a same-length commit differing in its last nibble is not a prefix')
    assert.equal(evaluatePsmuxVersion(undefined), 'incompatible')
  })
})

describe('psmux candidate selection', () => {
  const managedPath = 'C:\\Users\\dev\\.helmx\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe'
  const pathPsmux = 'C:\\Program Files\\psmux\\psmux.exe'

  it('returns missing when no candidate exists at all', () => {
    assert.deepEqual(selectBestPsmuxCandidate([]), { kind: 'missing' })
    assert.deepEqual(selectBestPsmuxCandidate([{ path: managedPath, source: 'managed', exists: false }]), { kind: 'missing' })
  })

  it('reports incompatible with the best failed candidate when every candidate fails the gate', () => {
    const bad = candidate(pathPsmux, approvedVersionOutput('20aa1d7', '2026-12-13'), 'path')
    const selection = selectBestPsmuxCandidate([bad])
    assert.equal(selection.kind, 'incompatible')
    assert.ok(selection.kind === 'incompatible')
    assert.equal(selection.candidate?.path, pathPsmux)
    assert.equal(selection.version?.commit, '20aa1d7')
    // A candidate whose `-V` could not be parsed is reported without a version.
    const broken = selectBestPsmuxCandidate([{ path: managedPath, source: 'managed', exists: true, versionOutput: 'not psmux', exitCode: 1 }])
    assert.equal(broken.kind, 'incompatible')
    assert.ok(broken.kind === 'incompatible' && broken.version === undefined)
  })

  it('fail-closed: a whitelisted version string is not enough unless `psmux -V` exited 0', () => {
    // A build that prints an approved version but exits non-zero, or whose exit code could not be
    // determined, is unverified and must never be selected as ready.
    const approvedOutput = approvedVersionOutput()
    const nonzeroExit = selectBestPsmuxCandidate([{ path: managedPath, source: 'managed', exists: true, versionOutput: approvedOutput, exitCode: 1 }])
    assert.equal(nonzeroExit.kind, 'incompatible', 'exitCode 1 -> incompatible despite approved version')
    assert.ok(nonzeroExit.kind === 'incompatible' && nonzeroExit.version?.commit === 'bfa1503')

    const unknownExit = selectBestPsmuxCandidate([{ path: managedPath, source: 'managed', exists: true, versionOutput: approvedOutput }])
    assert.equal(unknownExit.kind, 'incompatible', 'missing exitCode -> incompatible despite approved version')

    const negExit = selectBestPsmuxCandidate([{ path: managedPath, source: 'managed', exists: true, versionOutput: approvedOutput, exitCode: -1 }])
    assert.equal(negExit.kind, 'incompatible', 'signal-killed `-V` -> incompatible')

    // Same rule under HELMX_PSMUX_PATH (fail-closed, no fallback to the working managed build).
    const override = 'D:\\tools\\psmux.exe'
    const overrideBadExit = {
      path: override,
      source: 'override' as const,
      exists: true,
      versionOutput: approvedOutput,
      exitCode: 1,
    }
    const viaOverride = selectBestPsmuxCandidate([candidate(managedPath, approvedOutput), overrideBadExit], override)
    assert.equal(viaOverride.kind, 'incompatible')
    assert.ok(viaOverride.kind === 'incompatible' && viaOverride.candidate?.path === override)

    // A clean candidate still wins over a same-version candidate whose `-V` failed.
    const clean = candidate(pathPsmux, approvedOutput, 'path')
    const dirty = { ...candidate(managedPath, approvedOutput), exitCode: 1 }
    const mixed = selectBestPsmuxCandidate([dirty, clean])
    assert.ok(mixed.kind === 'selected' && mixed.candidate.path === pathPsmux, 'clean candidate wins')

    // And a verified build is selected when it is the only one that passed `-V`.
    assert.ok(selectBestPsmuxCandidate([clean]).kind === 'selected')
  })

  it('parseWindowsProbeJson refuses a candidate whose `-V` did not exit 0', () => {
    // The probe reports the exit code of `psmux -V`; a non-zero code means the build is unverified even
    // when its stdout happens to contain a whitelisted version.
    const ready = parseWindowsProbeJson(probeJson())
    assert.equal(ready.status, 'ready')
    const failed = parseWindowsProbeJson(
      probeJson({
        candidates: [
          {
            path: 'C:\\Users\\dev\\.helmx\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe',
            source: 'managed',
            exists: true,
            versionOutput: approvedVersionOutput(),
            exitCode: 1,
            error: null,
          },
        ],
      }),
    )
    assert.equal(failed.status, 'incompatible')
    assert.equal(failed.available, false)
    assert.equal(failed.runtimeContext, undefined)
    assert.match(failed.errorMessage ?? '', /bfa1503/)
  })

  it('prefers the highest version, then PATH over managed, then the newer build date', () => {
    const newer = candidate(managedPath, 'tmux 3.4.1\npsmux 3.4.1 (abc1234 2026-12-20)', 'managed')
    const approved = candidate(pathPsmux, approvedVersionOutput(), 'path')
    const selected = selectBestPsmuxCandidate([approved, newer])
    assert.ok(selected.kind === 'selected')
    assert.equal(selected.candidate.path, managedPath, '3.4.1 beats the approved 3.4.0 build')
    assert.equal(selected.version.semver, '3.4.1')

    const sameVersionManaged = candidate(managedPath, 'psmux 3.4.1 (abc1234 2026-12-20)', 'managed')
    const sameVersionPath = candidate(pathPsmux, 'psmux 3.4.1 (abc1234 2026-12-20)', 'path')
    const tie = selectBestPsmuxCandidate([sameVersionManaged, sameVersionPath])
    assert.ok(tie.kind === 'selected' && tie.candidate.source === 'path', 'same version: PATH wins')

    const olderPath = candidate(pathPsmux, 'psmux 3.4.1 (abc1234 2026-12-01)', 'path')
    const dateTie = selectBestPsmuxCandidate([sameVersionManaged, olderPath])
    // Same version + PATH preference wins before build date is even consulted.
    assert.ok(dateTie.kind === 'selected' && dateTie.candidate.source === 'path')
    const bothManaged = selectBestPsmuxCandidate([
      { ...olderPath, source: 'managed', path: 'D:\\old\\psmux.exe' },
      sameVersionManaged,
    ])
    assert.ok(bothManaged.kind === 'selected' && bothManaged.candidate.path === managedPath, 'newer build date wins among managed builds of the same version')
  })

  it('never lets an unapproved higher version win over an approved build', () => {
    const unapprovedNewer = candidate('D:\\psmux.exe', 'psmux 3.5.0 (deadbee 2026-12-14)', 'path')
    // 3.5.0 is >= 3.4.1 so it is approved by version; use an unapproved 3.4.0 build with a future date instead.
    const unapproved = candidate('D:\\psmux.exe', 'psmux 3.4.0 (deadbee 2099-01-01)', 'path')
    const approved = candidate(managedPath, approvedVersionOutput(), 'managed')
    const selection = selectBestPsmuxCandidate([unapproved, approved])
    assert.ok(selection.kind === 'selected' && selection.candidate.path === managedPath)
    assert.ok(selectBestPsmuxCandidate([unapprovedNewer]).kind === 'selected')
  })

  it('HELMX_PSMUX_PATH is fail-closed: only that exact candidate is considered, with no fallback', () => {
    const approvedManaged = candidate(managedPath, approvedVersionOutput(), 'managed')
    const override = 'D:\\tools\\psmux.exe'
    // Missing override -> missing even though an approved managed build exists.
    assert.deepEqual(selectBestPsmuxCandidate([approvedManaged], override), { kind: 'missing' })
    assert.deepEqual(selectBestPsmuxCandidate([approvedManaged], '  '), { kind: 'selected', candidate: approvedManaged, version: parsePsmuxVersionOutput(approvedVersionOutput()) })
    // Unapproved override -> incompatible, still no fallback.
    const badOverride = { ...candidate(override, approvedVersionOutput('20aa1d7', '2026-12-13'), 'override') }
    const rejected = selectBestPsmuxCandidate([approvedManaged, badOverride], override)
    assert.equal(rejected.kind, 'incompatible')
    assert.ok(rejected.kind === 'incompatible' && rejected.candidate?.path === override)
    // Approved override wins; matching is case-insensitive like Windows paths.
    const goodOverride = { ...candidate(override, approvedVersionOutput(), 'override') }
    const accepted = selectBestPsmuxCandidate([approvedManaged, goodOverride], 'd:\\TOOLS\\PSMUX.EXE')
    assert.ok(accepted.kind === 'selected' && accepted.candidate.path === override)
  })
})

// ===========================================================================
// 3. Managed psmux.conf
// ===========================================================================

describe('managed psmux.conf', () => {
  it('writes every option as `set -g <opt> <val>` and escapes the shell path', () => {
    const shell = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    const config = buildManagedPsmuxConfig(shell)
    const lines = config.split('\n').filter((line) => line.trim().length > 0)
    for (const line of lines) {
      assert.ok(line.startsWith('# ') || line.startsWith('set -g '), `every option line must use set -g: ${line}`)
    }
    const options = lines.filter((line) => !line.startsWith('#'))
    assert.deepEqual(options, [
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
    assert.ok(config.endsWith('\n'), 'file ends with a newline')
    // No bare option line survives: a bare `remain-on-exit on` is silently ignored by psmux.
    assert.ok(!/^remain-on-exit on$/m.test(config))
    assert.ok(!/^warm off$/m.test(config))
    assert.equal(buildManagedPsmuxConfig('  powershell.exe  ').split('\n')[3], 'set -g default-shell "powershell.exe"')
    assert.throws(() => buildManagedPsmuxConfig(''), isHelmxError('validation_error', 400))
    assert.throws(() => buildManagedPsmuxConfig('a\nb'), isHelmxError('validation_error', 400))
  })
})

// ===========================================================================
// 4. Windows probe script & JSON parser
// ===========================================================================

describe('Windows probe script', () => {
  it('builds a UTF-16LE -EncodedCommand PowerShell invocation with no cmd.exe quoting', () => {
    const { args, script } = buildWindowsProbeScript(['claude', 'codex', 'bad;rm -rf /', 'claude', '  agy  '])
    assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand'])
    const decoded = Buffer.from(args[3]!, 'base64').toString('utf16le')
    assert.equal(decoded, script)
    assert.ok(script.includes("$probeNames = @('claude', 'codex', 'agy')"), 'unsafe and duplicate names are dropped')
    assert.ok(script.includes("'psmux.exe'"), 'only psmux.exe is probed, never the tmux.exe alias')
    assert.ok(!script.includes('Get-Command tmux'), 'the tmux.exe alias is never invoked')
    assert.ok(script.includes("Get-Command psmux.exe"), 'PATH probe')
    assert.ok(script.includes("-Filter 'psmux-*'"), 'managed subdirectory probe')
    assert.ok(script.includes("$env:HELMX_DATA_DIR"), 'node data dir honours HELMX_DATA_DIR')
    assert.ok(script.includes("'.helmx'"), 'falls back to %USERPROFILE%\\.helmx')
    assert.ok(script.includes('PROCESSOR_ARCHITEW6432'), 'real architecture ignores WOW64')
    assert.ok(script.includes("'ARM64'"))
    assert.ok(script.includes('pwsh.exe'), 'prefers PowerShell 7')
    assert.ok(script.includes('WindowsPowerShell\\v1.0\\powershell.exe'), 'falls back to Windows PowerShell 5.1')
    assert.ok(script.includes('HELMX_PSMUX_PATH'), 'fail-closed override')
    assert.ok(script.includes("'PSMUX_*_DEBUG'"), 'probe hygiene removes debug switches before -V')
    assert.ok(script.includes('Get-Command $name -All'), 'preset binaries resolved with -All')
    assert.ok(script.includes("'.exe', '.cmd', '.bat', '.ps1'"), 'shim priority order')
    assert.ok(script.includes('ConvertTo-Json -Depth 6 -Compress'), 'single-line JSON output')
    assert.ok(script.includes('set -g remain-on-exit on'), 'managed config template is embedded')
    assert.ok(script.includes('ComputeHash'), 'config is rewritten only when its SHA256 changed')
    assert.ok(script.includes('Move-Item -LiteralPath $tempPath -Destination $configPath -Force'), 'atomic write')
    // Script line endings are LF-only (no CRLF inside the base64 payload).
    assert.ok(!script.includes('\r'))
  })

  it('keeps the managed directory name pattern aligned with the approved commit and psmux.exe file name', () => {
    const { script } = buildWindowsProbeScript([])
    assert.ok(script.includes(psSingleQuotedSource()), 'the probe script embeds the exported layout pattern')
    assert.equal(PSMUX_MANAGED_BIN_SUBDIR_PATTERN, 'psmux-<commitOrVer>-<arch>')
    assert.equal(PSMUX_EXECUTABLE_NAME, 'psmux.exe')
    assert.equal(
      recommendedManagedPsmuxPath('C:\\Users\\dev\\.helmx\\terminal\\bin', 'arm64'),
      'C:\\Users\\dev\\.helmx\\terminal\\bin\\psmux-bfa1503-arm64\\psmux.exe',
    )
    assert.equal(
      recommendedManagedPsmuxPath(undefined, 'x64'),
      '<nodeDataDir>\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe',
    )
  })

  it('recognises the on-device layout psmux-bfa1503c-x64 (8-char commit prefix) as a managed directory', () => {
    // Regression: the Spike installed `psmux-bfa1503c-x64`. A 7-char-only pattern used to classify it as
    // stale and the cleanup deleted a perfectly valid psmux.exe.
    assert.equal(isManagedDirName('psmux-bfa1503c-x64'), true)
    assert.equal(isManagedDirName('psmux-bfa1503c-arm64'), true)
    assert.equal(isManagedDirName(`psmux-${APPROVED_3_4_0_SHORT_COMMIT}-x64`), true)
    assert.equal(isManagedDirName(`psmux-${APPROVED_3_4_0_COMMITS[0]}-x64`), true, 'full 40-char commit')
    assert.equal(isManagedDirName('psmux-3.4.1-x64'), true)
    assert.equal(isManagedDirName('psmux-v3.4.1-arm64'), true)
    // Outside the managed layout: never touched, whatever it looks like.
    for (const foreign of [
      'psmux-20aa1d7-x64', // official v3.4.0 build: not approved, but also not ours to delete
      'psmux-deadbee-x64',
      'psmux-f1cf85e-x64', // locally forged hash: not approved, still not provably stale by name
      'psmux-abc123-x64', // commit prefix shorter than 7 hex chars
      'psmux-bfa1503-x86',
      'psmux',
      'psmux-',
      'tmux-3.4.0-x64',
      'backups',
      'psmux-bfa1503c-x64-old',
    ]) {
      assert.equal(isManagedDirName(foreign), false, `${foreign} must not be recognised as a managed layout`)
    }
  })

  it('deletes only provably stale managed directories and keeps a working binary even when another build wins', () => {
    const { script } = buildWindowsProbeScript([])
    // The cleanup rule is "provably stale", not "not the winner": a working approved build is kept.
    assert.ok(script.includes('function Test-StaleManagedDir($subdir)'))
    assert.ok(script.includes('if (-not (Test-ManagedLayout $subdir)) { return $false }'), 'unknown names are never stale')
    assert.ok(
      script.includes("if (-not (Test-Path -LiteralPath $managedExe -PathType Leaf)) { return $true }"),
      'an empty managed directory is stale',
    )
    assert.ok(
      script.includes("if ($c.path -eq $managedExe) { return -not ($c.exitCode -eq 0 -and $c.versionOutput -match 'psmux\\s+\\d') }"),
      'a managed binary is stale only when its own `-V` failed',
    )
    assert.ok(script.includes('if (Test-StaleManagedDir $subdir) {'), 'deletion is gated on the stale predicate')
    // The old "delete everything that is not the current winner" shape must be gone for good.
    assert.ok(!script.includes('Test-ManagedCurrent'), 'winner-based deletion removed')
    assert.ok(!script.includes('$hasCurrent'), 'winner-based deletion removed')

    // Executable model of the script's decision table (the PowerShell itself cannot run on Linux).
    const decisions: Array<[string, boolean, number | null, boolean]> = [
      // [dir, exeExists, exitCode, expectedDelete]
      ['psmux-bfa1503c-x64', true, 0, false], // Spike layout, working -> kept (the #21 regression)
      ['psmux-bfa1503-x64', true, 0, false], // second working approved build -> kept
      ['psmux-3.4.1-x64', true, 0, false], // newer working build -> kept
      ['psmux-bfa1503c-x64', false, null, true], // empty managed directory -> removed
      ['psmux-bfa1503c-x64', true, 1, true], // binary exists but `-V` fails -> removed
      ['psmux-20aa1d7-x64', false, null, false], // foreign name -> never touched, even when empty
      ['backups', false, null, false], // foreign name -> never touched
    ]
    for (const [dir, exeExists, exitCode, expectedDelete] of decisions) {
      assert.equal(isStaleManagedDir(dir, exeExists, exitCode), expectedDelete, `${dir} (exists=${exeExists} exit=${exitCode})`)
    }
  })
})

function psSingleQuotedSource(): string {
  return `'${PSMUX_MANAGED_DIR_NAME_PATTERN_SOURCE.replace(/'/g, "''")}'`
}

function isManagedDirName(name: string): boolean {
  const match = new RegExp(PSMUX_MANAGED_DIR_NAME_PATTERN_SOURCE).exec(name)
  if (match === null) return false
  const token = match[1]!
  if (/^v?\d+\.\d+\.\d+$/.test(token)) return true
  return APPROVED_3_4_0_COMMITS.some((approved) => approved.startsWith(token))
}

/** Mirrors `Test-ManagedLayout` + `Test-StaleManagedDir` from the probe script. */
function isStaleManagedDir(name: string, exeExists: boolean, exitCode: number | null): boolean {
  if (!isManagedDirName(name)) return false
  if (!exeExists) return true
  return !(exitCode === 0)
}

describe('parseWindowsProbeJson', () => {
  it('produces a runtimeContext only for an approved build and passes through diagnostics', () => {
    const result = parseWindowsProbeJson(probeJson(), 1234)
    assert.equal(result.status, 'ready')
    assert.equal(result.available, true)
    assert.equal(result.arch, 'x64')
    assert.equal(result.version, 'psmux 3.4.0 (bfa1503 2026-12-13)')
    assert.equal(result.buildCommit, 'bfa1503')
    assert.equal(result.buildDate, '2026-12-13')
    assert.equal(result.managedBinDir, 'C:\\Users\\dev\\.helmx\\terminal\\bin')
    assert.equal(result.probedAt, 1234)
    assert.deepEqual(result.installedBinaries, { claude: true, codex: true, agy: false })
    assert.deepEqual(result.runtimeContext, {
      platform: 'win32',
      arch: 'x64',
      backend: 'psmux',
      binaryPath: 'C:\\Users\\dev\\.helmx\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe',
      binDir: 'C:\\Users\\dev\\.helmx\\terminal\\bin',
      configPath: 'C:\\Users\\dev\\.helmx\\terminal\\psmux.conf',
      dataDir: 'C:\\Users\\dev\\.helmx\\terminal\\psmux-data',
      defaultShell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      osBuild: 26_300,
      resolvedBinaries: {
        claude: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd',
        codex: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.exe',
      },
    })
    // The JSON line is located even when PowerShell prints noise around it.
    const noisy = parseWindowsProbeJson(`#< CLIXML\n${probeJson()}\n`)
    assert.equal(noisy.status, 'ready')
  })

  it('reports missing / incompatible with an install hint that keeps the file name psmux.exe', () => {
    const missing = parseWindowsProbeJson(probeJson({ candidates: [] }))
    assert.equal(missing.status, 'missing')
    assert.equal(missing.available, false)
    assert.equal(missing.errorCode, 'terminal_psmux_unavailable')
    assert.equal(missing.runtimeContext, undefined)
    assert.equal(missing.installHint, `Place an approved psmux.exe at C:\\Users\\dev\\.helmx\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe (the file name must stay psmux.exe; version and arch go in the parent directory), then re-run the probe.`)

    const incompatible = parseWindowsProbeJson(
      probeJson({
        candidates: [
          {
            path: 'C:\\Program Files\\psmux\\psmux.exe',
            source: 'path',
            exists: true,
            versionOutput: approvedVersionOutput('20aa1d7', '2026-12-13'),
            exitCode: 0,
            error: null,
          },
        ],
      }),
    )
    assert.equal(incompatible.status, 'incompatible')
    assert.equal(incompatible.errorCode, 'terminal_psmux_incompatible')
    assert.equal(incompatible.buildCommit, '20aa1d7')
    assert.match(incompatible.errorMessage ?? '', /20aa1d7/)
    assert.match(incompatible.errorMessage ?? '', /bfa1503/)
    assert.ok(incompatible.installHint?.includes('\\psmux-bfa1503-x64\\psmux.exe'))
    assert.ok(!incompatible.installHint?.includes('psmux-bfa1503-x64.exe'))

    const overrideMissing = parseWindowsProbeJson(probeJson({ envOverridePath: 'D:\\gone\\psmux.exe', candidates: [] }))
    assert.equal(overrideMissing.status, 'missing')
    assert.match(overrideMissing.errorMessage ?? '', /HELMX_PSMUX_PATH/)
    assert.match(overrideMissing.errorMessage ?? '', /No other location was probed/)
  })

  it('selects the best candidate itself and reports arm64, config errors and malformed output', () => {
    // A newer approved release on PATH beats the managed 3.4.0 build.
    const newer = parseWindowsProbeJson(
      probeJson({
        arch: 'ARM64',
        candidates: [
          { path: 'C:\\Users\\dev\\.helmx\\terminal\\bin\\psmux-bfa1503-x64\\psmux.exe', source: 'managed', exists: true, versionOutput: approvedVersionOutput(), exitCode: 0, error: null },
          { path: 'C:\\Program Files\\psmux\\psmux.exe', source: 'path', exists: true, versionOutput: 'tmux 3.4.1\npsmux 3.4.1 (abc1234 2026-12-20)', exitCode: 0, error: null },
        ],
      }),
    )
    assert.equal(newer.status, 'ready')
    assert.equal(newer.arch, 'arm64')
    assert.equal(newer.version, 'psmux 3.4.1 (abc1234 2026-12-20)')
    assert.equal(newer.runtimeContext?.binaryPath, 'C:\\Program Files\\psmux\\psmux.exe')
    assert.equal(newer.runtimeContext?.arch, 'arm64')

    const configFailed = parseWindowsProbeJson(probeJson({ configError: 'Access denied' }))
    assert.equal(configFailed.status, 'error')
    assert.equal(configFailed.available, false)
    assert.equal(configFailed.errorCode, 'terminal_psmux_config_failed')
    assert.match(configFailed.errorMessage ?? '', /Access denied/)
    assert.equal(configFailed.runtimeContext, undefined)

    const noShell = parseWindowsProbeJson(probeJson({ defaultShell: null }))
    assert.equal(noShell.status, 'error')
    assert.equal(noShell.errorCode, 'terminal_probe_failed')

    const malformed = parseWindowsProbeJson('not json')
    assert.equal(malformed.status, 'error')
    assert.equal(malformed.errorCode, 'terminal_probe_failed')
    const invalid = parseWindowsProbeJson('{ broken }')
    assert.equal(invalid.status, 'error')
    assert.match(invalid.errorMessage ?? '', /invalid JSON/)
  })

  it('refuses unknown / unsupported architectures instead of defaulting to x64 (#30)', () => {
    // Only AMD64 and ARM64 are supported. Anything else must not produce a ready runtimeContext or an
    // x64 install hint for a machine that cannot run that binary.
    const x86 = parseWindowsProbeJson(probeJson({ arch: 'x86' }))
    assert.equal(x86.status, 'error')
    assert.equal(x86.available, false)
    assert.equal(x86.errorCode, 'terminal_platform_unsupported')
    assert.equal(x86.arch, undefined, 'no architecture may be invented')
    assert.equal(x86.runtimeContext, undefined)
    assert.equal(x86.installHint, undefined, 'no x64 install hint for an unsupported machine')
    assert.match(x86.errorMessage ?? '', /x86/)

    for (const bad of ['', '   ', 'ia64', 'wow64', 'UNKNOWN', 'null', 'x64_']) {
      const result = parseWindowsProbeJson(probeJson({ arch: bad }))
      assert.equal(result.status, 'error', `arch ${JSON.stringify(bad)}`)
      assert.equal(result.errorCode, 'terminal_platform_unsupported', `arch ${JSON.stringify(bad)}`)
      assert.equal(result.arch, undefined, `arch ${JSON.stringify(bad)}`)
      assert.equal(result.runtimeContext, undefined, `arch ${JSON.stringify(bad)}`)
      assert.equal(result.installHint, undefined, `arch ${JSON.stringify(bad)}`)
    }
    // A missing / non-string field is refused the same way (a corrupted payload never becomes x64).
    for (const bad of [undefined, null, 42, {}, []]) {
      const result = parseWindowsProbeJson(probeJson({ arch: bad }))
      assert.equal(result.status, 'error')
      assert.equal(result.errorCode, 'terminal_platform_unsupported')
      assert.equal(result.arch, undefined)
    }
    // Supported spellings are mapped explicitly, case-insensitively.
    assert.equal(parseWindowsProbeJson(probeJson({ arch: 'AMD64' })).arch, 'x64')
    assert.equal(parseWindowsProbeJson(probeJson({ arch: 'x64' })).arch, 'x64')
    assert.equal(parseWindowsProbeJson(probeJson({ arch: 'amd64' })).status, 'ready')
    assert.equal(parseWindowsProbeJson(probeJson({ arch: 'ARM64' })).arch, 'arm64')
    assert.equal(parseWindowsProbeJson(probeJson({ arch: 'arm64' })).status, 'ready')
    // The probe script itself only maps AMD64 / ARM64 and leaves everything else empty.
    const { script } = buildWindowsProbeScript([])
    assert.ok(script.includes("if ($rawArch -eq 'AMD64') { $arch = 'x64' }"), 'explicit AMD64 mapping')
    assert.ok(script.includes("if ($rawArch -eq 'ARM64') { $arch = 'arm64' }"), 'explicit ARM64 mapping')
    assert.ok(script.includes('$arch = ""'), 'no x64 default in the probe script')
    assert.ok(!script.includes("else { $arch = 'x64' }"), 'no silent x64 fallback')
  })

  it('rejects a HELMX_PSMUX_PATH override whose image name is not exactly psmux.exe (#29)', () => {
    // Spike red line #1: psmux finds its own server by image name, so `psmux-custom.exe` can never work.
    const cases: Array<[string, string]> = [
      ['C:\\tools\\psmux-custom.exe', 'psmux-custom.exe'],
      ['C:\\tools\\PSMUX-BFA1503-X64.EXE', 'PSMUX-BFA1503-X64.EXE'],
      ['C:\\tools\\psmux.exe.bak', 'psmux.exe.bak'],
      ['C:\\tools\\tmux.exe', 'tmux.exe'],
      ['D:\\psmux', 'psmux'],
    ]
    for (const [override, basename] of cases) {
      // Node-side rejection (the probe script reports overrideRejected) ...
      const viaNode = parseWindowsProbeJson(
        probeJson({ envOverridePath: override, overrideRejected: true, overrideRejectedPath: override, candidates: [] }),
      )
      assert.equal(viaNode.status, 'incompatible', `${basename} must be rejected`)
      assert.equal(viaNode.available, false)
      assert.equal(viaNode.errorCode, 'terminal_psmux_incompatible')
      assert.equal(viaNode.runtimeContext, undefined)
      assert.match(viaNode.errorMessage ?? '', /must point at a binary named exactly 'psmux\.exe'/)
      assert.ok((viaNode.errorMessage ?? '').includes(basename), 'diagnostic names the offending path')
      assert.match(viaNode.errorMessage ?? '', /No other location was probed/)

      // ... and Hub-side defence in depth: a payload that claims the override was accepted is still
      // refused, because the parser re-checks the basename itself.
      const viaHub = parseWindowsProbeJson(
        probeJson({
          envOverridePath: override,
          candidates: [
            {
              path: override,
              source: 'override',
              exists: true,
              versionOutput: approvedVersionOutput(),
              exitCode: 0,
              error: null,
            },
          ],
        }),
      )
      assert.equal(viaHub.status, 'incompatible', `${basename} must be rejected even when the node reported it ready`)
      assert.equal(viaHub.runtimeContext, undefined, `${basename} must never reach a runtimeContext`)
    }
    // An override with the correct image name (any casing / separator) is still accepted.
    for (const ok of ['C:\\tools\\psmux.exe', 'C:\\Tools\\PSMUX.EXE', 'C:/tools/psmux.exe', 'D:\\psmux dir\\psmux.exe']) {
      const result = parseWindowsProbeJson(
        probeJson({
          envOverridePath: ok,
          candidates: [
            { path: ok, source: 'override', exists: true, versionOutput: approvedVersionOutput(), exitCode: 0, error: null },
          ],
        }),
      )
      assert.equal(result.status, 'ready', `${ok} should be accepted`)
      assert.equal(result.runtimeContext?.binaryPath, ok)
    }
    // The probe script enforces the same rule before ever running the binary.
    const { script } = buildWindowsProbeScript([])
    assert.ok(script.includes('$overrideName = Split-Path -Leaf $envOverridePath'), 'override basename is inspected')
    assert.ok(script.includes('(-not $overrideIsAbsolute) -or ($overrideName -ne $psmuxExeName)'), 'absolute + basename are both required')
    assert.ok(script.includes("$psmuxExeName = 'psmux.exe'"), 'the expected image name is psmux.exe')
    assert.ok(script.includes('overrideRejected = $overrideRejected'), 'rejection is reported to the Hub')
  })

  it('rejects relative and drive-relative HELMX_PSMUX_PATH overrides (they would resolve against the session cwd)', () => {
    // The probe validates the override once, but later psmux commands run with the terminal session cwd.
    // A relative / drive-relative value would therefore name a different file at launch time.
    const relativeCases: Array<[string, string]> = [
      ['.\\tools\\psmux.exe', 'relative with backslash'],
      ['./tools/psmux.exe', 'relative with slash'],
      ['..\\psmux.exe', 'parent-relative'],
      ['psmux.exe', 'bare image name'],
      ['C:psmux.exe', 'drive-relative'],
      ['C:tools\\psmux.exe', 'drive-relative with directory'],
      ['\\psmux.exe', 'rooted but driveless'],
      ['\\\\?\\C:\\tools\\psmux.exe', 'NT extended-length prefix'],
      ['\\\\.\\C:\\tools\\psmux.exe', 'NT device prefix'],
    ]
    for (const [override, label] of relativeCases) {
      const viaHub = parseWindowsProbeJson(
        probeJson({
          envOverridePath: override,
          candidates: [
            { path: override, source: 'override', exists: true, versionOutput: approvedVersionOutput(), exitCode: 0, error: null },
          ],
        }),
      )
      assert.equal(viaHub.status, 'incompatible', `${label} (${override}) must be rejected`)
      assert.equal(viaHub.available, false, label)
      assert.equal(viaHub.errorCode, 'terminal_psmux_incompatible', label)
      assert.equal(viaHub.runtimeContext, undefined, `${label} must never reach a runtimeContext`)
      const message = viaHub.errorMessage ?? ''
      assert.ok((viaHub.errorMessage ?? '').includes(override), `${label}: diagnostic names the offending path`)
      if (override.startsWith('\\\\?\\') || override.startsWith('\\\\.\\')) {
        // NT prefixes are refused for their own reason, not misreported as a relative path.
        assert.match(message, /NT device \/ extended-length prefix/, label)
      } else {
        assert.match(message, /must be an absolute Windows path/, label)
        assert.match(message, /session's working/, `${label}: explains the cwd hazard`)
      }

      // The pure validator agrees with the parser for every spelling.
      assert.equal(isValidPsmuxOverridePath(override), false, `${label} must fail the shared validator`)
    }
    // Absolute drive and UNC spellings with the right image name are accepted by both layers.
    for (const ok of ['C:\\tools\\psmux.exe', 'c:/TOOLS/PSMUX.exe', '\\\\srv\\share\\tools\\psmux.exe', '\\\\srv\\share\\psmux.exe']) {
      assert.equal(isValidPsmuxOverridePath(ok), true, `${ok} should be a valid override`)
      assert.equal(
        parseWindowsProbeJson(
          probeJson({
            envOverridePath: ok,
            candidates: [
              { path: ok, source: 'override', exists: true, versionOutput: approvedVersionOutput(), exitCode: 0, error: null },
            ],
          }),
        ).status,
        'ready',
        `${ok} should be accepted`,
      )
    }
    // The node script refuses non-absolute values before running `-V`.
    const { script } = buildWindowsProbeScript([])
    assert.ok(script.includes('$overrideIsAbsolute = $false'), 'absolute check defaults to false')
    assert.ok(script.includes("$envOverridePath -match '^[a-zA-Z]:[\\\\/]'"), 'drive-absolute pattern is checked')
    assert.ok(script.includes("$envOverridePath -match '^\\\\\\\\[^\\\\/]+[\\\\/]'"), 'UNC pattern is checked')
    assert.ok(script.includes("$envOverridePath -match '^\\\\\\\\[?.]'"), 'NT prefixes are rejected')
    assert.ok(script.includes('if ((-not $overrideIsAbsolute) -or ($overrideName -ne $psmuxExeName)) {'), 'both conditions gate the override')

    // The gate and its body must be contiguous: an array elision (a stray `,,`) would make `join('\n')`
    // insert a blank line in the middle of the PowerShell statement block.
    const lines = script.split('\n')
    const gateIdx = lines.findIndex((l) => l.includes('(-not $overrideIsAbsolute) -or'))
    assert.ok(gateIdx > 0, 'override gate line present')
    assert.deepEqual(lines.slice(gateIdx, gateIdx + 6), [
      '  if ((-not $overrideIsAbsolute) -or ($overrideName -ne $psmuxExeName)) {',
      '    $envOverridePath = $null',
      '    $overrideRejected = $true',
      '    $overrideRejectedPath = $env:HELMX_PSMUX_PATH',
      '  } else {',
      "    Add-Candidate $envOverridePath 'override'",
    ])
    // No adjacent blank lines anywhere: the intentional `''` section separators are always single.
    for (let i = 1; i < lines.length; i += 1) {
      assert.ok(!(lines[i] === '' && lines[i - 1] === ''), `adjacent blank lines at ${i} (array elision?)`)
    }
  })
})

// ===========================================================================
// 5. Windows preset command resolution
// ===========================================================================

describe('resolveWindowsCommand', () => {
  it('passes .exe / .cmd / .bat absolute paths straight through', () => {
    assert.deepEqual(resolveWindowsCommand('codex', ['--model', 'gpt-5.4'], PSMUX_CTX), {
      kind: 'resolved',
      command: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.exe',
      args: ['--model', 'gpt-5.4'],
    })
    assert.deepEqual(resolveWindowsCommand('claude', [], PSMUX_CTX), {
      kind: 'resolved',
      command: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd',
      args: [],
    })
    // Already absolute commands are kept, and lookups are case-insensitive.
    assert.deepEqual(resolveWindowsCommand('C:\\tools\\x.bat', ['a'], PSMUX_CTX), { kind: 'resolved', command: 'C:\\tools\\x.bat', args: ['a'] })
    assert.deepEqual(resolveWindowsCommand('CLAUDE', [], PSMUX_CTX), { kind: 'resolved', command: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd', args: [] })
    // Either separator and UNC paths count as absolute.
    assert.equal(resolveWindowsCommand('c:/tools/x.cmd', [], PSMUX_CTX).kind, 'resolved')
    assert.equal(resolveWindowsCommand('\\\\srv\\share\\claude.exe', [], PSMUX_CTX).kind, 'resolved')
    assert.equal(resolveWindowsCommand('C:\\Tools\\Script.PS1', [], PSMUX_CTX).kind, 'resolved')
  })

  it('wraps .ps1 shims with powershell -NoProfile -ExecutionPolicy Bypass -File', () => {
    assert.deepEqual(resolveWindowsCommand('agy', ['--resume'], PSMUX_CTX), {
      kind: 'resolved',
      command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Users\\dev\\tools\\agy.ps1', '--resume'],
    })
    assert.deepEqual(resolveWindowsCommand('C:\\Tools\\Script.PS1', [], { platform: 'win32', backend: 'psmux', binaryPath: 'x' }), {
      kind: 'resolved',
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Tools\\Script.PS1'],
    })
  })

  it('fails closed on bare names, relative paths and non-launchable targets (psmux never searches PATH)', () => {
    // Spike #6: a bare name or PATH lookup cannot be started by psmux, so it must never reach the argv.
    for (const bad of [
      'unknown-cli', // not in resolvedBinaries
      'agy.ps1', // bare name even with a launchable extension
      'codex.exe', // bare name with an extension is still a bare name
      './claude.cmd',
      '..\\claude.exe',
      'tools\\claude.cmd',
      'C:claude.exe', // drive-relative
      'C:\\tools\\', // directory
      'C:\\tools\\claude', // absolute but no launchable extension
      'C:\\tools\\claude.sh', // absolute but not a Windows shim
      'C:\\tools\\claude.exe.txt',
      '\\\\?\\C:\\tools\\claude.exe', // NT extended-length prefix
      '\\\\.\\C:\\tools\\claude.exe', // NT device prefix
      '',
    ]) {
      const resolved = resolveWindowsCommand(bad, ['x'], PSMUX_CTX)
      assert.equal(resolved.kind, 'unresolved', `${JSON.stringify(bad)} must not resolve`)
      assert.ok(resolved.kind === 'unresolved' && resolved.reason.length > 0)
    }
    // A probe-resolved path that is itself not launchable is reported, not silently used.
    const brokenCtx: NodeTerminalRuntimeContext = {
      platform: 'win32',
      backend: 'psmux',
      binaryPath: 'x',
      resolvedBinaries: { claude: 'claude' },
    }
    const broken = resolveWindowsCommand('claude', [], brokenCtx)
    assert.equal(broken.kind, 'unresolved')
    assert.ok(broken.kind === 'unresolved' && /not an absolute .exe/.test(broken.reason))
  })

  it('rejects unlaunchable preset commands at the adapter boundary with 400 validation_error', () => {
    // A bare name on a node that does not have it must fail BEFORE spawning, never reach psmux.
    assert.throws(
      () => PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work', command: 'unknown-cli' }),
      isHelmxError('validation_error', 400),
    )
    assert.throws(
      () =>
          PsmuxAdapter.buildRespawnPaneArgs(PSMUX_CTX, { ownerId: OWNER, target: 'term_01', cwd: 'C:\\work', command: '.\\claude.cmd' }),
      isHelmxError('validation_error', 400),
    )
    assert.throws(
      () => PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work', command: 'C:\\tools\\claude' }),
      isHelmxError('validation_error', 400),
    )
    // The diagnostic explains that PATH is never searched, so the user knows to use an absolute path.
    assert.throws(
      () => PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work', command: 'nope' }),
      (err: unknown) => err instanceof HelmxError && /never searches PATH/.test(err.message),
    )
  })

  it('still creates a shell session when no preset command is requested', () => {
    // `command: undefined` means "just the default shell" and must not be affected by the fail-closed gate.
    const argv = PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work' })
    assert.equal(argv.includes('--'), false)
    assert.deepEqual(argv.slice(-3), ['-P', '-F', '#{pane_id}'])
    const respawn = PsmuxAdapter.buildRespawnPaneArgs(PSMUX_CTX, { ownerId: OWNER, target: 'term_01', cwd: 'C:\\work' })
    assert.equal(respawn.includes('--'), false)
    // An empty-string command is treated as "no command", not as a bare name to reject.
    const emptyCmd = PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_02', cwd: 'C:\\work', command: '' })
    assert.equal(emptyCmd.includes('--'), false)
  })
})

// ===========================================================================
// 6. UTF-8 code point & VT sequence aware chunking
// ===========================================================================

function assertChunksAreWellFormed(chunks: Uint8Array[], input: Uint8Array, maxBytes: number, label: string): void {
  assert.equal(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('binary'), Buffer.from(input).toString('binary'), `${label}: concatenation must round-trip`)
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0 && chunk.length <= maxBytes, `${label}: chunk size ${chunk.length} <= ${maxBytes}`)
    assert.ok(!isContinuation(chunk[0]), `${label}: chunk must not start inside a UTF-8 continuation`)
    let next = chunk[chunk.length - 1]!
    assert.ok(!(next >= 0xf0 || next >= 0xe0 || next >= 0xc0), `${label}: chunk must not end on a UTF-8 lead byte`)
    assert.ok(!(chunk[chunk.length - 2] === 0x1b), `${label}: chunk must not end right after a bare ESC`)
  }
}

function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80
}

function unitBoundaries(chunks: Uint8Array[]): number {
  // Count complete VT sequences / code points split across chunk boundaries (should be 0).
  let split = 0
  for (let i = 1; i < chunks.length; i += 1) {
    const prev = chunks[i - 1]!
    const cur = chunks[i]!
    if (isContinuation(cur[0])) split += 1
    if (prev[prev.length - 1] === 0x1b) split += 1
  }
  return split
}

describe('splitLiteralChunks', () => {
  it('keeps short and empty input as single chunks and honours the chunk limit', () => {
    assert.deepEqual(splitLiteralChunks(''), [])
    assert.equal(splitLiteralChunks('abc')[0]!.length, 3)
    const long = 'a'.repeat(600)
    const chunks = splitLiteralChunks(long)
    assert.deepEqual(chunks.map((c) => c.length), [256, 256, 88])
    assert.deepEqual(splitLiteralChunks(long, 64).map((c) => c.length), [64, 64, 64, 64, 64, 64, 64, 64, 64, 24])
    // The limit is clamped to [16, 256].
    assert.equal(splitLiteralChunks('a'.repeat(40), 4)[0]!.length, 16)
    assert.equal(splitLiteralChunks('a'.repeat(600), 10_000)[0]!.length, 256)
  })

  it('never splits a 3-byte or 4-byte UTF-8 code point across the 256-byte boundary', () => {
    // 254 ASCII bytes + a 3-byte CJK char: the boundary at 256 would cut the code point.
    const three = utf8Encoder.encode(`${'a'.repeat(254)}中b`)
    const threeChunks = splitLiteralChunks(three)
    assert.deepEqual(threeChunks.map((c) => c.length), [254, 4])
    assertChunksAreWellFormed(threeChunks, three, 256, '3-byte boundary')
    assert.equal(utf8Decoder.decode(threeChunks[1]), '中b')

    // 253 ASCII bytes + a 4-byte emoji.
    const four = utf8Encoder.encode(`${'a'.repeat(253)}🚀b`)
    const fourChunks = splitLiteralChunks(four)
    assert.deepEqual(fourChunks.map((c) => c.length), [253, 5])
    assertChunksAreWellFormed(fourChunks, four, 256, '4-byte boundary')
    assert.equal(utf8Decoder.decode(fourChunks[1]), '🚀b')

    // Dense Chinese / emoji text every chunk decodes cleanly on its own.
    const mixed = utf8Encoder.encode(`${'中文测试'.repeat(60)}${'🚀'.repeat(30)}mixed ascii 中英混排`.repeat(3))
    const mixedChunks = splitLiteralChunks(mixed)
    assert.ok(mixedChunks.length > 10)
    assertChunksAreWellFormed(mixedChunks, mixed, 256, 'mixed')
    for (const chunk of mixedChunks) assert.ok(!utf8Decoder.decode(chunk).includes('\ufffd'))
    assert.equal(unitBoundaries(mixedChunks), 0)
  })

  it('never splits a CSI, SS3 or OSC sequence that straddles the 256-byte boundary', () => {
    const cases: Array<[string, string]> = [
      ['CSI arrow', `${'a'.repeat(254)}${ESC}[Ab`],
      ['CSI bracketed paste', `${'a'.repeat(250)}${ESC}[200~x`],
      ['SS3 F1', `${'a'.repeat(253)}${ESC}OPq`],
      ['OSC title BEL', `${'a'.repeat(250)}${ESC}]0;title${BEL}z`],
      ['OSC title ST', `${'a'.repeat(250)}${ESC}]0;title${ESC}\\z`],
    ]
    for (const [label, text] of cases) {
      const bytes = utf8Encoder.encode(text)
      const chunks = splitLiteralChunks(bytes)
      assertChunksAreWellFormed(chunks, bytes, 256, label)
      assert.equal(unitBoundaries(chunks), 0, `${label}: sequence must stay in one chunk`)
      const joined = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')
      assert.equal(joined, text, `${label}: round-trip`)
      for (const chunk of chunks) {
        const text2 = Buffer.from(chunk).toString('utf8')
        // No chunk ends in the middle of an escape sequence.
        assert.ok(!/\x1b\[[0-9;?]*$/.test(text2), `${label}: dangling CSI parameter bytes`)
        assert.ok(!/\x1b[OPX]$/.test(text2), `${label}: dangling SS3`)
        assert.ok(!/\x1b\][^\x07\x1b]*$/.test(text2), `${label}: unterminated OSC`)
        assert.ok(!text2.endsWith(ESC), `${label}: dangling ESC`)
      }
    }
  })

  it('keeps an oversized sequence whole instead of emitting a broken fragment', () => {
    const hugeOsc = utf8Encoder.encode(`${ESC}]52;c;${'A'.repeat(400)}${BEL}`)
    const chunks = splitLiteralChunks(hugeOsc)
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0]!.length, hugeOsc.length)
    assert.ok(chunks[0]!.length > 256)
    const hugeCsi = utf8Encoder.encode(`${ESC}[${';1'.repeat(200)}A`)
    assert.equal(splitLiteralChunks(hugeCsi).length, 1)
  })

  it('treats a truncated / lone ESC safely', () => {
    const lone = splitLiteralChunks(utf8Encoder.encode(`${'a'.repeat(255)}${ESC}`))
    assert.deepEqual(lone.map((c) => c.length), [256])
    const truncated = splitLiteralChunks(utf8Encoder.encode(`${'a'.repeat(255)}${ESC}[`), 256)
    assert.deepEqual(truncated.map((c) => c.length), [255, 2])
  })
})

describe('buildControlSendLiteralCommands', () => {
  it('hex mode emits one pure-ASCII send-keys -H command per chunk', () => {
    const payload = `${'中文测试'.repeat(40)}${ESC}[200~x${ESC}[201~`
    const bytes = utf8Encoder.encode(payload)
    const commands = buildControlSendLiteralCommands('%0', payload, true)
    assert.ok(commands.length >= 2)
    const restored: number[] = []
    for (const command of commands) {
      assert.ok(command.startsWith('send-keys -t %0 -H '))
      assert.ok(/^[\x20-\x7e]+$/.test(command), 'control stdin must stay ASCII / UTF-8 safe')
      for (const token of command.slice('send-keys -t %0 -H '.length).split(' ')) restored.push(Number.parseInt(token, 16))
    }
    assert.equal(utf8Decoder.decode(new Uint8Array(restored)), payload)
    assert.equal(restored.length, bytes.length)
    // Every command carries at most 256 payload bytes.
    for (const command of commands) assert.ok(command.slice('send-keys -t %0 -H '.length).split(' ').length <= 256)
    assert.deepEqual(buildControlSendLiteralCommands('%0', '', true), [])
    assert.deepEqual(buildControlSendLiteralCommands('%0', new Uint8Array(0), true), [])
  })

  it('literal mode keeps VT sequences in -H and printable runs in -l without splitting either', () => {
    const payload = `${ESC}[200~${'中文测试'.repeat(40)}${ESC}[201~`
    const commands = buildControlSendLiteralCommands('%0', payload, false)
    assert.equal(commands[0], `send-keys -t %0 -H 1b 5b 32 30 30 7e`)
    assert.equal(commands[commands.length - 1], `send-keys -t %0 -H 1b 5b 32 30 31 7e`)
    const middle = commands.slice(1, -1)
    assert.ok(middle.length >= 2)
    for (const command of middle) {
      assert.ok(command.startsWith('send-keys -t %0 -l -- '))
      assert.ok(!command.includes('\ufffd'), 'UTF-8 codepoint must never be split')
      assert.ok(!command.includes(ESC), 'escape sequences never ride inside a -l literal')
    }
    assert.equal(middle.length, Math.ceil(utf8Encoder.encode('中文测试'.repeat(40)).length / 256))

    // A bracketed-paste marker straddling the 256-byte boundary stays one -H command.
    const straddle = `${'a'.repeat(254)}${ESC}[Ab`
    const straddleCommands = buildControlSendLiteralCommands('%1', straddle, false)
    assert.deepEqual(straddleCommands, [
      `send-keys -t %1 -l -- ${'a'.repeat(254)}`,
      'send-keys -t %1 -H 1b 5b 41',
      'send-keys -t %1 -l -- b',
    ])

    // Named keys are still validated by the allowlist and the interrupt is C-c.
    assert.throws(() => TmuxAdapter.buildControlSendNamedKeyCommand('%0', 'Enter; kill-server'), isHelmxError('validation_error', 400))
  })

  it('honours a custom chunk limit', () => {
    const commands = buildControlSendLiteralCommands('%0', 'a'.repeat(100), true, 32)
    assert.equal(commands.length, 4)
    for (const command of commands) assert.ok(command.slice('send-keys -t %0 -H '.length).split(' ').length <= 32)
  })
})

// ===========================================================================
// 7. Adapters
// ===========================================================================

describe('getAdapter', () => {
  it('routes win32 to psmux and every other platform to tmux', () => {
    assert.equal(getAdapter('win32'), PsmuxAdapter)
    assert.equal(getAdapter('linux'), TmuxAdapter)
    assert.equal(getAdapter('darwin'), TmuxAdapter)
    assert.equal(PsmuxAdapter.kind, 'psmux')
    assert.equal(TmuxAdapter.kind, 'tmux')
  })

  it('clear-history runs through the control pipe on tmux and through the CLI on psmux', () => {
    assert.equal(TmuxAdapter.clearHistoryMode, 'control')
    assert.equal(PsmuxAdapter.clearHistoryMode, 'exec')
    assert.equal(TmuxAdapter.buildControlClearHistoryCommand('%0'), 'clear-history -t %0')
    assert.equal(PsmuxAdapter.buildControlClearHistoryCommand('%0'), 'clear-history -t %0')
    // The CLI argv psmux needs (control mode rejects clear-history as an unknown command).
    assert.deepEqual(PsmuxAdapter.buildClearHistoryArgs(PSMUX_CTX, OWNER, 'term_01'), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'clear-history', '-t', 'term_01',
    ])
    assert.deepEqual(TmuxAdapter.buildClearHistoryArgs(PSMUX_CTX, OWNER, 'term_01'), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', 'clear-history', '-t', 'term_01',
    ])
  })
})

describe('TmuxAdapter', () => {
  it('keeps the existing tmux argv semantics (start-server, chained set-option, -f /dev/null)', () => {
    const argv = TmuxAdapter.buildNewSessionArgs(PSMUX_CTX, {
      ownerId: OWNER,
      sessionName: 'term_01',
      cwd: '/workspace/my app',
      cols: 100,
      rows: 40,
      env: { HELMX_TERMINAL_ID: 'term_01', FOO: 'bar; rm -rf /' },
      command: 'agy',
      args: ['--model', 'gemini; echo pwn'],
    })
    assert.deepEqual(argv.slice(0, 4), ['-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null'])
    const newSessionIdx = argv.indexOf('new-session')
    const historyLimitIdx = argv.indexOf('history-limit')
    assert.ok(historyLimitIdx > 0 && historyLimitIdx < newSessionIdx)
    assert.equal(argv[historyLimitIdx + 1], '10000')
    assert.deepEqual(argv.slice(newSessionIdx, newSessionIdx + 15), [
      'new-session', '-d', '-s', 'term_01', '-c', '/workspace/my app', '-x', '100', '-y', '40', '-e', 'HELMX_TERMINAL_ID=term_01', '-e', 'FOO=bar; rm -rf /', '-P',
    ])
    const sepIdx = argv.indexOf('--')
    assert.deepEqual(argv.slice(sepIdx), ['--', 'agy', '--model', 'gemini; echo pwn'])
  })

  it('builds set-option, respawn-pane, list / kill and control commands exactly as before', () => {
    assert.deepEqual(TmuxAdapter.buildSetOptionArgs(PSMUX_CTX, OWNER, 'term_01', 'remain-on-exit', 'on', 'window'), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', 'set-option', '-w', '-t', 'term_01', 'remain-on-exit', 'on',
    ])
    assert.deepEqual(TmuxAdapter.buildRespawnPaneArgs(PSMUX_CTX, { ownerId: OWNER, target: '%3', cwd: '/w', env: { A: '1' }, command: 'claude' }), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', 'respawn-pane', '-k', '-t', '%3', '-c', '/w', '-e', 'A=1', '--', 'claude',
    ])
    assert.deepEqual(TmuxAdapter.buildListSessionsArgs(PSMUX_CTX, OWNER), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', 'list-sessions', '-F', LIST_SESSIONS_FORMAT,
    ])
    assert.deepEqual(TmuxAdapter.buildKillSessionArgs(PSMUX_CTX, OWNER, 'term_01'), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', 'kill-session', '-t', 'term_01',
    ])
    assert.deepEqual(TmuxAdapter.buildControlAttachArgs(PSMUX_CTX, OWNER, 'term_01', { pauseAfterSec: 2 }), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', '/dev/null', '-C', 'attach-session', '-t', 'term_01', '-f', 'pause-after=2',
    ])
    assert.equal(TmuxAdapter.buildControlResizeCommand(120, 30), 'refresh-client -C 120x30')
    assert.equal(TmuxAdapter.buildControlCapturePaneCommand('%0', { ansi: true, startLine: '-', endLine: '-' }), 'capture-pane -p -e -S - -E - -t %0')
    assert.equal(TmuxAdapter.buildControlCapturePaneCommand('%0', { ansi: false }), 'capture-pane -p -t %0')
    assert.equal(TmuxAdapter.buildControlCapturePaneCommand('%0', { startLine: -2000 }), 'capture-pane -p -S -2000 -t %0')
    assert.equal(
      TmuxAdapter.buildControlHydrationQueryCommand('%0'),
      `display-message -p -t %0 "#{pane_id}\t#{alternate_on}\t#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{pane_width}\t#{pane_height}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_current_command}\t#{pane_title}\t#{@helmx_state}\t#{pane_pid}"`,
    )
    assert.equal(TmuxAdapter.buildControlSendNamedKeyCommand('%0', 'C-c'), 'send-keys -t %0 C-c')
    assert.equal(TmuxAdapter.buildControlInterruptCommand('%0'), 'send-keys -t %0 C-c')
    assert.deepEqual(TmuxAdapter.buildExecEnv(PSMUX_CTX, { A: '1' }), { env: { A: '1' }, unsetEnv: [] })
    // Dimensions are clamped through the shared helpers.
    assert.equal(TmuxAdapter.buildControlResizeCommand(0, 0), `refresh-client -C 10x4`)
    assert.equal(TmuxAdapter.buildControlResizeCommand(10_000, 10_000), 'refresh-client -C 500x200')
  })

  it('distinguishes ok / empty / error for tmux list-sessions', () => {
    assert.deepEqual(TmuxAdapter.parseListSessionsResult('term_01\t%0', '', 0), { kind: 'ok', stdout: 'term_01\t%0' })
    assert.deepEqual(TmuxAdapter.parseListSessionsResult('', 'no server running on /tmp/tmux-1000/helmx-a1b2c3d4e5f6', 1), { kind: 'empty' })
    assert.deepEqual(TmuxAdapter.parseListSessionsResult('', 'no sessions', 1), { kind: 'empty' })
    assert.deepEqual(TmuxAdapter.parseListSessionsResult('', 'error connecting to /tmp/x: No such file or directory', 1), { kind: 'empty' })
    assert.deepEqual(TmuxAdapter.parseListSessionsResult('', 'lost server', 1), { kind: 'error', message: 'lost server' })
    assert.deepEqual(TmuxAdapter.parseListSessionsResult('', '', 1), { kind: 'error', message: 'tmux list-sessions exited with code 1' })
    assert.deepEqual(TmuxAdapter.parseListSessionsResult('', 'some output', 2), { kind: 'error', message: 'some output' })
  })
})

describe('PsmuxAdapter', () => {
  it('forces PSMUX_DATA_DIR / PSMUX_NO_WARM and strips the psmux debug + nesting env vars', () => {
    const spec = PsmuxAdapter.buildExecEnv(PSMUX_CTX, { COLORTERM: 'truecolor', HELMX_TERMINAL_ID: 'term_01' })
    assert.deepEqual(spec, {
      env: {
        COLORTERM: 'truecolor',
        HELMX_TERMINAL_ID: 'term_01',
        PSMUX_DATA_DIR: 'C:\\Users\\dev\\.helmx\\terminal\\psmux-data',
        PSMUX_NO_WARM: '1',
      },
      unsetEnv: ['PSMUX_*_DEBUG', 'PSMUX_LATENCY_LOG', 'TMUX', 'PSMUX', 'SHELL'],
    })
    assert.deepEqual(PSMUX_DEFAULT_UNSET_ENV, ['PSMUX_*_DEBUG', 'PSMUX_LATENCY_LOG', 'TMUX', 'PSMUX', 'SHELL'])
    // Managed keys cannot be overridden, whatever the casing.
    const hostile = PsmuxAdapter.buildExecEnv(PSMUX_CTX, { psmux_data_dir: 'C:\\evil', PSMUX_NO_WARM: '0' })
    assert.equal(hostile.env['PSMUX_DATA_DIR'], 'C:\\Users\\dev\\.helmx\\terminal\\psmux-data')
    assert.equal(hostile.env['PSMUX_NO_WARM'], '1')
    assert.equal('psmux_data_dir' in hostile.env, false)
    // The caller's `PSMUX_NO_WARM=0` must not survive: the adapter always forces '1'.
    assert.ok(!Object.entries(hostile.env).some(([k, v]) => k.toUpperCase() === 'PSMUX_NO_WARM' && v !== '1'))
    // A runtime context without dataDir is a programming error, never a silent fallback.
    assert.throws(
      () => PsmuxAdapter.buildExecEnv({ platform: 'win32', backend: 'psmux', binaryPath: 'x' }, undefined),
      isHelmxError('terminal_psmux_unavailable', 500),
    )
  })

  it('filters caller env that matches PSMUX_DEFAULT_UNSET_ENV, because explicit env would override the node-side unsetEnv', () => {
    // The pipe merges inherited -> unsetEnv -> explicit env, so a caller-supplied `PSMUX_CC_DEBUG=1`
    // would re-enable the plaintext debug log that `unsetEnv` just removed. Both layers must hold.
    const spec = PsmuxAdapter.buildExecEnv(PSMUX_CTX, {
      PSMUX_CC_DEBUG: '1',
      psmux_cc_debug: '1',
      PSMUX_LATENCY_LOG: 'C:\\tmp\\latency.log',
      PSMUX_TCP_DEBUG: '1',
      TMUX: '/tmp/tmux-1000/default',
      tmux: '/tmp/tmux-1000/default',
      PSMUX: '/tmp/psmux-1000/default',
      SHELL: '/usr/bin/bash',
      Shell: 'C:\\Git\\bin\\bash.exe',
      COLORTERM: 'truecolor',
      HELMX_TERMINAL_ID: 'term_01',
      PSMUX_KEEP_ME: '1', // not matched by any unset pattern: preserved
    })
    assert.deepEqual(spec.env, {
      COLORTERM: 'truecolor',
      HELMX_TERMINAL_ID: 'term_01',
      PSMUX_KEEP_ME: '1',
      PSMUX_DATA_DIR: 'C:\\Users\\dev\\.helmx\\terminal\\psmux-data',
      PSMUX_NO_WARM: '1',
    })
    // The removal list is still handed to the pipe so inherited host variables are pruned too.
    assert.deepEqual(spec.unsetEnv, ['PSMUX_*_DEBUG', 'PSMUX_LATENCY_LOG', 'TMUX', 'PSMUX', 'SHELL'])
    // Regression for the reviewed hole: this exact entry used to survive into the explicit env.
    assert.equal('PSMUX_CC_DEBUG' in spec.env, false)
    assert.equal('psmux_cc_debug' in spec.env, false)
  })

  it('builds new-session with the managed config, split short flags and a resolved preset command', () => {
    const argv = PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, {
      ownerId: OWNER,
      sessionName: 'term_01',
      cwd: 'C:\\work\\my app',
      cols: 120,
      rows: 30,
      env: { HELMX_TERMINAL_ID: 'term_01' },
      command: 'claude',
      args: ['--model', 'opus'],
    })
    assert.deepEqual(argv, [
      '-L', 'helmx-a1b2c3d4e5f6',
      '-f', 'C:\\Users\\dev\\.helmx\\terminal\\psmux.conf',
      'new-session', '-d', '-s', 'term_01', '-c', 'C:\\work\\my app', '-x', '120', '-y', '30',
      '-e', 'HELMX_TERMINAL_ID=term_01',
      '-P', '-F', '#{pane_id}',
      '--', 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd', '--model', 'opus',
    ])
    assert.ok(!argv.includes(';'), 'psmux commands are never chained with ;')
    // A .ps1 preset is wrapped; no command means no `--`.
    const ps1 = PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_02', cwd: 'C:\\work', command: 'agy', args: ['x'] })
    assert.deepEqual(ps1.slice(ps1.indexOf('--')), [
      '--',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Users\\dev\\tools\\agy.ps1', 'x',
    ])
    const plain = PsmuxAdapter.buildNewSessionArgs(PSMUX_CTX, { ownerId: OWNER, sessionName: 'term_03', cwd: 'C:\\work' })
    assert.equal(plain.includes('--'), false)
    assert.deepEqual(plain.slice(-3), ['-P', '-F', '#{pane_id}'])
    assert.throws(
      () => PsmuxAdapter.buildNewSessionArgs({ platform: 'win32', backend: 'psmux', binaryPath: 'x' }, { ownerId: OWNER, sessionName: 'term_01', cwd: 'C:\\work' }),
      isHelmxError('terminal_psmux_unavailable', 500),
    )
  })

  it('emits split short flags and an explicit -t on every command', () => {
    assert.deepEqual(PsmuxAdapter.buildSetOptionArgs(PSMUX_CTX, OWNER, 'term_01', '@helmx_owner', OWNER, 'session'), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'set-option', '-t', 'term_01', '@helmx_owner', OWNER,
    ])
    assert.deepEqual(PsmuxAdapter.buildSetOptionArgs(PSMUX_CTX, OWNER, 'term_01', 'remain-on-exit', 'on', 'window'), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'set-option', '-w', '-t', 'term_01', 'remain-on-exit', 'on',
    ])
    assert.deepEqual(PsmuxAdapter.buildSetOptionArgs(PSMUX_CTX, OWNER, '%0', 'x', 'y', 'pane'), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'set-option', '-p', '-t', '%0', 'x', 'y',
    ])
    // No combined `-gw` / `-gw`-style flag anywhere.
    for (const args of [
      PsmuxAdapter.buildSetOptionArgs(PSMUX_CTX, OWNER, 'term_01', 'a', 'b', 'window'),
      PsmuxAdapter.buildRespawnPaneArgs(PSMUX_CTX, { ownerId: OWNER, target: 'term_01', cwd: 'C:\\work' }),
    ]) {
      assert.ok(!args.some((a) => /^-[a-z]{2,}$/.test(a)), `combined short flag found: ${args.join(' ')}`)
    }
    assert.deepEqual(PsmuxAdapter.buildRespawnPaneArgs(PSMUX_CTX, { ownerId: OWNER, target: 'term_01', cwd: 'C:\\work', env: { A: '1' }, command: 'codex', args: [] }), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'respawn-pane', '-k', '-t', 'term_01', '-c', 'C:\\work', '-e', 'A=1', '--', 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.exe',
    ])
    assert.deepEqual(PsmuxAdapter.buildListSessionsArgs(PSMUX_CTX, OWNER), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'list-sessions', '-F', LIST_SESSIONS_FORMAT,
    ])
    assert.deepEqual(PsmuxAdapter.buildKillSessionArgs(PSMUX_CTX, OWNER, 'term_01'), [
      '-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', 'kill-session', '-t', 'term_01',
    ])
  })

  it('attaches with -C (never -CC) on -f NUL and ignores pause-after', () => {
    const argv = PsmuxAdapter.buildControlAttachArgs(PSMUX_CTX, OWNER, 'term_01', { pauseAfterSec: 2 })
    assert.deepEqual(argv, ['-L', 'helmx-a1b2c3d4e5f6', '-f', 'NUL', '-C', 'attach-session', '-t', 'term_01'])
    assert.ok(!argv.includes('-CC'))
    assert.ok(!argv.some((a) => a.startsWith('pause-after')))
    assert.deepEqual(PsmuxAdapter.buildControlAttachArgs(PSMUX_CTX, OWNER, 'term_01'), argv)
  })

  it('uses the comma-separated resize size and the shared split-flag capture / hydration commands', () => {
    assert.equal(PsmuxAdapter.buildControlResizeCommand(120, 30), 'refresh-client -C 120,30')
    assert.equal(TmuxAdapter.buildControlResizeCommand(120, 30), 'refresh-client -C 120x30')
    assert.equal(PsmuxAdapter.buildControlResizeCommand(9999, 2), 'refresh-client -C 500,4')
    assert.equal(PsmuxAdapter.buildControlCapturePaneCommand('%0', { ansi: true, startLine: '-', endLine: '-' }), 'capture-pane -p -e -S - -E - -t %0')
    assert.equal(PsmuxAdapter.buildControlHydrationQueryCommand('%0'), TmuxAdapter.buildControlHydrationQueryCommand('%0'))
    assert.ok(PsmuxAdapter.buildControlHydrationQueryCommand('%0').startsWith('display-message -p -t %0 '))
    assert.equal(PsmuxAdapter.buildControlSendNamedKeyCommand('%0', 'Enter'), 'send-keys -t %0 Enter')
    assert.equal(PsmuxAdapter.buildControlInterruptCommand('%0'), 'send-keys -t %0 C-c')
    assert.ok(!PsmuxAdapter.buildControlInterruptCommand('%0').includes('-H 03'), 'C-c is the Spike-verified interrupt')
    assert.throws(() => PsmuxAdapter.buildControlSendNamedKeyCommand('%0', 'C-c; kill-server'), isHelmxError('validation_error', 400))
    assert.deepEqual(PsmuxAdapter.buildControlSendLiteralCommands('%0', '中'.repeat(200), true), TmuxAdapter.buildControlSendLiteralCommands('%0', '中'.repeat(200), true))
  })

  it('distinguishes ok / empty / error for psmux list-sessions (no server is empty, not an error)', () => {
    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('term_01\t%0', '', 0), { kind: 'ok', stdout: 'term_01\t%0' })
    assert.deepEqual(
      PsmuxAdapter.parseListSessionsResult('', 'no server running on C:\\Users\\dev\\.helmx\\terminal\\psmux-data (-L helmx-a1b2c3d4e5f6)', 1),
      { kind: 'empty' },
    )
    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('', 'no sessions', 1), { kind: 'empty' })
    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('', 'psmux: command not found', 127), { kind: 'error', message: 'psmux: command not found' })
    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('partial', '', 1), { kind: 'error', message: 'partial' })
    assert.deepEqual(PsmuxAdapter.parseListSessionsResult('', '', 1), { kind: 'error', message: 'psmux list-sessions exited with code 1' })
    // tmux's socket-file wording is not accepted as psmux "empty": a wrong backend never masks a failure.
    assert.equal(PsmuxAdapter.parseListSessionsResult('', 'error connecting: No such file or directory', 1).kind, 'error')
  })
})

// ===========================================================================
// 8. TmuxControlParser: blank lines from the psmux attach stream
// ===========================================================================

describe('TmuxControlParser blank-line tolerance (psmux attach stream)', () => {
  it('silently ignores the leading bare newline and blank lines between bare notifications', async () => {
    const notifications: string[] = []
    const errors: string[] = []
    const outputs: string[] = []
    const parser = new TmuxControlParser({
      onNotification: (ev) => notifications.push(ev.raw),
      onProtocolError: (ev) => errors.push(`${ev.code}: ${ev.message}`),
      onOutput: (ev) => outputs.push(utf8Decoder.decode(ev.data)),
    })
    const pending = parser.enqueueCommand()
    assert.equal(parser.pendingCommandCount, 1)
    parser.feed(utf8Encoder.encode('\n'))
    parser.feed(utf8Encoder.encode('%window-add %0\n'))
    parser.feed(utf8Encoder.encode('%sessions-changed 1\n\n'))
    parser.feed(utf8Encoder.encode('\r\n'))
    parser.feed(utf8Encoder.encode('%session-changed $1 term_01\n'))
    assert.equal(parser.pendingCommandCount, 1, 'blank lines must not consume the pending command')
    assert.deepEqual(errors, [])
    assert.deepEqual(notifications, ['%window-add %0', '%sessions-changed 1', '%session-changed $1 term_01'])
    assert.deepEqual(outputs, [])

    parser.feed(utf8Encoder.encode('%output %0 hello\\015\\012\n'))
    parser.feed(utf8Encoder.encode('\n'))
    parser.feed(utf8Encoder.encode('%begin 1700000000 1 1\n'))
    parser.feed(utf8Encoder.encode('capture line\n'))
    parser.feed(utf8Encoder.encode('\n'))
    parser.feed(utf8Encoder.encode('%end 1700000000 1 1\n'))
    const result = await pending
    // Blank lines *inside* a block are capture-pane payload and are preserved.
    assert.deepEqual(result.lines, ['capture line', ''])
    assert.equal(result.flags, 1)
    assert.deepEqual(outputs, ['hello\r\n'])
    assert.deepEqual(errors, [])
  })

  it('matches %begin / %end / %error with flags=1 after the bare attach notifications and keeps the queue intact', async () => {
    const unsolicited: number[] = []
    const notifications: string[] = []
    const errors: string[] = []
    const parser = new TmuxControlParser({
      onUnsolicitedCommand: (res) => unsolicited.push(res.commandNumber),
      onNotification: (ev) => notifications.push(ev.raw),
      onProtocolError: (ev) => errors.push(`${ev.code}: ${ev.message}`),
    })
    const ok = parser.enqueueCommand()
    const fail = parser.enqueueCommand()
    const trailing = parser.enqueueCommand()
    parser.feed(
      utf8Encoder.encode(
        [
          '',
          '%window-add %0',
          '%sessions-changed 1',
          '',
          '%begin 1700000000 1 1',
          '%0',
          '%end 1700000000 1 1',
          '',
          '%begin 1700000001 2 1',
          "can't find pane: %99",
          '%error 1700000001 2 1',
          '',
          '%begin 1700000002 3 1',
          'done',
          '%end 1700000002 3 1',
          '',
        ].join('\n'),
      ),
    )
    const okResult = await ok
    assert.deepEqual(okResult.lines, ['%0'])
    assert.equal(okResult.commandNumber, 1)
    assert.equal(okResult.flags, 1)
    await assert.rejects(fail, /can't find pane/)
    assert.deepEqual((await trailing).lines, ['done'])
    assert.deepEqual(unsolicited, [])
    assert.deepEqual(notifications, ['%window-add %0', '%sessions-changed 1'])
    assert.deepEqual(errors, [])
    assert.equal(parser.pendingCommandCount, 0)
  })

  it('does not treat a flags=0 block or a stray %end as a blank-line artefact', async () => {
    const unsolicited: number[] = []
    const errors: string[] = []
    const parser = new TmuxControlParser({
      onUnsolicitedCommand: (res) => unsolicited.push(res.commandNumber),
      onProtocolError: (ev) => errors.push(ev.code),
    })
    const pending = parser.enqueueCommand()
    parser.feed(utf8Encoder.encode('\n%begin 1 10 0\n%end 1 10 0\n\n%end 1 10 1\n'))
    assert.deepEqual(unsolicited, [10])
    assert.deepEqual(errors, ['unexpected_block_end'])
    assert.equal(parser.pendingCommandCount, 1)
    parser.feed(utf8Encoder.encode('%begin 1 11 1\nok\n%end 1 11 1\n'))
    assert.deepEqual((await pending).lines, ['ok'])
  })
})
