/**
 * Windows (win32) hardening of pure `builtin:terminal` layers (no Windows host required):
 * path safety & boundary containment, workspace titles, Windows command normalization,
 * and CRLF tolerance of the byte-safe control-mode parser.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import {
  BUILTIN_TERMINAL_PRESETS,
  allocateUniqueAutoTerminalTitle,
  assertCreateAllowedByScope,
  assertTerminalAccessAllowedByScope,
  assertValidWindowsPathInput,
  extractTerminalFolderName,
  filterTerminalsByScope,
  isEqualOrInsideDirectory,
  normalizeWindowsRealPath,
  normalizeWorkspaceCwd,
} from '../src/terminal/presets.js'
import {
  INTERACTIVE_SHELL_COMMANDS,
  TerminalStateMachine,
  detectAgentKindFromCommand,
  isInteractiveShellCommand,
  normalizeCommandName,
} from '../src/terminal/state-machine.js'
import { TmuxControlParser, decodeTmuxOctalBytes } from '../src/terminal/tmux-protocol.js'

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8')
const [NUL, TAB, ESC, VT, DEL] = [String.fromCharCode(0), '\t', String.fromCharCode(0x1b), String.fromCharCode(0x0b), String.fromCharCode(0x7f)]
const isHelmxErr = (code: string, status: number) => (err: unknown) => err instanceof HelmxError && err.code === code && err.status === status

describe('terminal Windows path safety & real-path normalization', () => {
  it('validates caller path inputs (accepts valid forms; rejects control chars, NT prefixes, drive-relative, ADS, DOS devices)', () => {
    for (const ok of [
      'C:\\work', 'c:\\WORK\\Sub', 'C:/work/sub/', 'C:\\work\\..cache', 'C:\\work\\console-app',
      'C:\\work\\NULx', 'C:\\work\\COM10', 'C:\\work\\LPT0', 'C:\\work\\aux_tools',
      '\\\\srv\\share\\sub', '//server/share/sub', '/c/work/sub', '/mnt/c/work/sub', 'C:\\', 'C:\\foo', 'C:/foo',
    ]) assert.equal(assertValidWindowsPathInput(ok), ok, ok)

    const rejectGroups: Array<[RegExp | ((err: unknown) => boolean), string[]]> = [
      [/control characters/, [`C:\\wo\\x${NUL}rk`, `C:\\work\\x${ESC}[31m`, 'C:\\work\\x\n', `C:\\work\\x${VT}t`, `C:\\work\\x${TAB}y`, `C:\\work\\x${DEL}`]],
      [/NT device \/ extended-length/, ['\\\\.\\C:\\work', '\\\\.\\PhysicalDrive0', '\\\\?\\C:\\work', '\\\\?\\UNC\\srv\\share', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1']],
      [/drive-relative/, ['C:foo', 'D:work\\sub', 'z:']],
      [isHelmxErr('validation_error', 400), ['C:\\work:ads', 'C:\\work\\file.txt:hidden', 'c:\\work\\sub:$DATA', 'C:ads']],
      [/Alternate Data Stream/, ['C:\\work:ads']],
      [/reserved device name/, [
        'C:\\work\\CON', 'C:\\work\\con', 'C:\\work\\NUL.txt', 'C:\\work\\nul.txt', 'C:\\work\\con.log',
        'C:\\work\\PRN', 'C:\\work\\aux', 'C:\\work\\AUX\\sub', 'C:\\work\\COM1', 'C:\\work\\com9.data',
        'C:\\work\\LPT9.log', 'C:\\work\\NUL.', 'C:\\work\\NUL.txt.', 'C:\\work\\CON ', 'C:\\work\\con ...',
        'NUL', 'CON', 'COM1', 'LPT9.log', '\\\\srv\\share\\NUL.txt',
      ]],
    ]
    for (const [matcher, cases] of rejectGroups) {
      for (const bad of cases) assert.throws(() => assertValidWindowsPathInput(bad), matcher, JSON.stringify(bad))
    }
  })

  it('normalizes Win32 extended-length real paths and rejects incomplete or hazardous results', () => {
    const validPairs: Array<[string, string]> = [
      ['\\\\?\\C:\\work\\sub', 'C:\\work\\sub'], ['\\\\?\\c:\\work', 'c:\\work'], ['\\\\?\\C:\\', 'C:\\'],
      ['\\\\?\\UNC\\srv\\share\\sub', '\\\\srv\\share\\sub'], ['\\\\?\\UNC\\srv\\share', '\\\\srv\\share'],
      ['C:\\work\\sub', 'C:\\work\\sub'], ['C:\\', 'C:\\'], ['\\\\srv\\share\\sub', '\\\\srv\\share\\sub'], ['\\\\srv\\share\\', '\\\\srv\\share\\'],
    ]
    for (const [input, expected] of validPairs) assert.equal(normalizeWindowsRealPath(input), expected, input)

    for (const bad of [
      '\\\\?\\UNC\\srv', '\\\\?\\UNC\\', '\\\\?\\', '\\\\.\\C:\\work', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1',
      '\\\\srv\\share\\..\\..\\x', 'C:foo', 'C:', '\\work', 'work\\sub', 'C:/work/sub', '',
      '\\\\?\\C:\\work\\NUL.txt', '\\\\?\\C:\\work:stream', '\\\\?\\UNC\\srv\\share\\CON',
      `\\?\\C:\\work\\x${TAB}ty`, '\\?\\C:\\work\\..\\..\\x', '\\?\\C:\\work\\.',
    ]) assert.throws(() => normalizeWindowsRealPath(bad), isHelmxErr('validation_error', 400), bad)
  })
})

describe('terminal directory containment & Profile.restrictToCwd', () => {
  it('enforces win32 (drive/UNC/mixed-sep) and POSIX (case-sensitive, literal backslash) containment', () => {
    const cases: Array<[string, string, 'win32' | 'posix', boolean]> = [
      // win32 drive & segment boundaries
      ['C:\\Work\\Sub', 'c:\\work', 'win32', true], ['C:\\Work', 'c:\\work', 'win32', true],
      ['C:\\Work\\Sub\\', 'C:\\Work\\', 'win32', true], ['C:\\work\\..cache', 'C:\\work', 'win32', true],
      ['C:\\work\\console-app\\x', 'C:\\work', 'win32', true], ['C:\\work\\sub/', 'C:\\work', 'win32', true],
      ['C:/work/sub\\', 'c:\\work\\', 'win32', true], ['C:\\work2', 'C:\\work', 'win32', false],
      ['C:\\work2\\sub', 'C:\\work', 'win32', false], ['C:\\work2\\', 'C:\\work', 'win32', false],
      ['C:\\WORK-evil', 'c:\\work', 'win32', false], ['D:\\work', 'C:\\work', 'win32', false],
      ['d:\\work\\sub', 'C:\\work', 'win32', false], ['C:\\work\\..\\secret', 'C:\\work', 'win32', false],
      // win32 roots & UNC
      ['C:\\', 'C:\\', 'win32', true], ['C:\\Windows', 'C:\\', 'win32', true], ['c:\\windows\\system32', 'C:\\', 'win32', true],
      ['D:\\Windows', 'C:\\', 'win32', false], ['\\', '\\', 'win32', true], ['\\Windows', '\\', 'win32', true],
      ['\\\\srv\\share', '\\\\srv\\share\\', 'win32', true], ['\\\\SRV\\SHARE\\Sub', '\\\\srv\\share\\', 'win32', true],
      ['\\\\srv\\share\\sub\\deep', '\\\\srv\\share', 'win32', true], ['\\\\srv\\other', '\\\\srv\\share\\', 'win32', false],
      ['\\\\srv\\other\\sub', '\\\\srv\\share\\', 'win32', false], ['\\\\other\\share', '\\\\srv\\share\\', 'win32', false],
      ['\\\\srv\\share2', '\\\\srv\\share', 'win32', false],
      // POSIX case sensitivity & literal backslash guard
      ['/workspace/proj', '/workspace/proj', 'posix', true], ['/workspace/proj/packages/app/', '/workspace/proj/', 'posix', true],
      ['/workspace/proj-evil', '/workspace/proj', 'posix', false], ['/workspace/proj-evil', '/workspace/proj/', 'posix', false],
      ['/etc', '/', 'posix', true], ['/Workspace/Proj', '/workspace/proj', 'posix', false],
      ['/workspace/proj/.cache', '/workspace/proj', 'posix', true], ['/workspace/proj\\', '/workspace/proj', 'posix', false],
      ['/workspace/proj', '/workspace/proj\\', 'posix', false], ['/workspace/proj\\', '/workspace/proj\\', 'posix', true],
      ['/workspace/proj\\/sub', '/workspace/proj', 'posix', false], ['/workspace/proj/sub\\', '/workspace/proj', 'posix', true],
      ['/workspace/proj\\evil', '/workspace/proj', 'posix', false], ['/workspace/proj/..\\cache', '/workspace/proj', 'posix', true],
      ['/etc', '\\', 'posix', false], ['\\etc', '/', 'posix', false],
    ]
    for (const [target, base, platform, expected] of cases) {
      assert.equal(isEqualOrInsideDirectory(target, base, platform), expected, `${platform}: ${target} in ${base}`)
    }
  })

  const winScope = {
    restricted: true,
    conversationNodeId: 'node-win',
    conversationCwd: 'C:\\work',
    platform: 'win32' as const,
    canonicalizePath: async (_nodeId: string, p: string) =>
      p.toLowerCase().endsWith('\\junction-out') ? 'D:\\outside' : `\\\\?\\${p}`,
  }

  it('enforces restrictToCwd on win32 (allow/reject cwds, node/command overrides, canonical realpath, access & list filter)', async () => {
    for (const ok of ['C:\\work', 'c:\\WORK\\Sub', 'C:/work/sub/', 'C:\\work\\..cache', 'C:\\work\\a\\..\\b', '/c/work/sub', 'C:\\work\\junction-in']) {
      await assertCreateAllowedByScope({ scope: winScope, nodeId: 'node-win', cwd: ok, presets: BUILTIN_TERMINAL_PRESETS })
    }
    for (const bad of [
      'C:\\work2', 'C:\\work-evil', 'D:\\work', 'C:\\work\\..\\secret', 'C:\\work\\junction-out',
      `C:\\work\\x${NUL}y`, `C:\\work\\x${TAB}y`, 'C:\\work:ads', 'C:\\work\\NUL.txt', '/c/work/CON',
      'C:\\work\\x\x00y', 'C:\\work\\x\ty', '~/work', 'work\\sub',
    ]) {
      await assert.rejects(
        assertCreateAllowedByScope({ scope: winScope, nodeId: 'node-win', cwd: bad, presets: BUILTIN_TERMINAL_PRESETS }),
        isHelmxErr('path_outside_workspace', 403),
        bad,
      )
    }

    await assert.rejects(
      assertCreateAllowedByScope({ scope: winScope, nodeId: 'node-posix', cwd: 'C:\\work', presets: BUILTIN_TERMINAL_PRESETS }),
      isHelmxErr('path_outside_workspace', 403),
    )
    await assert.rejects(
      assertCreateAllowedByScope({ scope: winScope, nodeId: 'node-win', cwd: 'C:\\work', commandOverride: 'cmd.exe', presets: BUILTIN_TERMINAL_PRESETS }),
      isHelmxErr('path_outside_workspace', 403),
    )
    await assertCreateAllowedByScope({ scope: winScope, nodeId: 'node-win', cwd: 'C:\\work', commandOverride: 'claude', presets: BUILTIN_TERMINAL_PRESETS })

    // Canonical path stripping & fail-closed on invalid realpath
    const canonicalCalls: string[] = []
    await assert.rejects(
      assertCreateAllowedByScope({
        scope: {
          ...winScope,
          canonicalizePath: async (_n, p) => {
            canonicalCalls.push(p)
            return p.toLowerCase() === 'c:\\work\\escape' ? '\\\\?\\D:\\outside' : `\\\\?\\${p}`
          },
        },
        nodeId: 'node-win',
        cwd: 'C:\\work\\escape',
        presets: BUILTIN_TERMINAL_PRESETS,
      }),
      isHelmxErr('path_outside_workspace', 403),
    )
    assert.deepEqual(canonicalCalls, ['C:\\work', 'C:\\work\\escape'])

    await assert.rejects(
      assertCreateAllowedByScope({
        scope: { ...winScope, canonicalizePath: async () => 'C:relative-junk' },
        nodeId: 'node-win',
        cwd: 'C:\\work',
        presets: BUILTIN_TERMINAL_PRESETS,
      }),
      isHelmxErr('path_outside_workspace', 403),
    )

    // Target access & list filter
    assertTerminalAccessAllowedByScope(winScope, { id: 't-in', nodeId: 'node-win', cwd: 'c:\\WORK\\Sub' })
    for (const denied of [
      { id: 't-out', nodeId: 'node-win', cwd: 'C:\\work2' },
      { id: 't-drive', nodeId: 'node-win', cwd: 'D:\\work' },
      { id: 't-unc', nodeId: 'node-win', cwd: '\\\\srv\\share' },
      { id: 't-ads', nodeId: 'node-win', cwd: 'C:\\work:ads' },
      { id: 't-node', nodeId: 'node-posix', cwd: 'C:\\work' },
    ]) assert.throws(() => assertTerminalAccessAllowedByScope(winScope, denied), isHelmxErr('path_outside_workspace', 403))

    assert.deepEqual(
      filterTerminalsByScope(winScope, [
        { id: 't-in', nodeId: 'node-win', cwd: 'C:\\work\\sub' },
        { id: 't-out', nodeId: 'node-win', cwd: 'C:\\work2' },
      ]).map((t) => t.id),
      ['t-in'],
    )
  })

  it('keeps POSIX restrictToCwd behavior unchanged with backslash bypass guards', async () => {
    const posixScope = { restricted: true, conversationNodeId: 'node-a', conversationCwd: '/workspace/proj', platform: 'posix' as const }
    for (const ok of ['/workspace/proj/packages/app', '/workspace/proj/a\\b']) {
      await assertCreateAllowedByScope({ scope: posixScope, nodeId: 'node-a', cwd: ok, presets: BUILTIN_TERMINAL_PRESETS })
    }
    for (const bad of ['/workspace/proj2', '/workspace/proj\\', '/workspace/proj\\evil']) {
      await assert.rejects(
        assertCreateAllowedByScope({ scope: posixScope, nodeId: 'node-a', cwd: bad, presets: BUILTIN_TERMINAL_PRESETS }),
        isHelmxErr('path_outside_workspace', 403),
      )
    }
  })
})

describe('terminal workspace cwd normalization, folder extraction & Windows command normalization', () => {
  it('normalizes POSIX/Windows cwds, extracts folder names, and allocates Windows auto titles', () => {
    for (const [raw, exp] of [
      ['/work/proj///', '/work/proj'], ['/', '/'], ['//', '/'], ['  /work/proj  ', '/work/proj'], ['/work/a\\b\\', '/work/a\\b\\'],
      ['C:\\', 'C:\\'], ['c:\\\\\\\\', 'c:\\'], ['\\\\srv\\share\\', '\\\\srv\\share\\'], ['\\\\srv\\share\\\\\\\\', '\\\\srv\\share\\'],
      ['C:\\Users\\dev\\repo\\\\', 'C:\\Users\\dev\\repo'], ['C:/Users/dev/repo/', 'C:/Users/dev/repo'],
      ['C:\\Users\\dev\\repo/', 'C:\\Users\\dev\\repo'], ['  C:\\Users\\dev\\repo  ', 'C:\\Users\\dev\\repo'], ['C:', 'C:'],
    ] as const) assert.equal(normalizeWorkspaceCwd(raw), exp, raw)

    for (const [raw, exp] of [
      ['/work/proj/', 'proj'], ['/', '/'], ['', '/'], ['/work/Proj Name/', 'Proj Name'], ['/work/a\\b', 'a\\b'],
      ['C:\\Users\\dev\\repo', 'repo'], ['c:\\users\\dev\\repo\\', 'repo'], ['C:/Users/dev/repo/', 'repo'],
      ['C:\\Users\\dev\\repo/', 'repo'], ['C:\\', 'C:\\'], ['\\\\srv\\share\\sub', 'sub'],
      ['\\\\srv\\share\\', 'share'], ['\\\\srv\\share', 'share'], ['C:\\work\\a\\b\\', 'b'],
    ] as const) assert.equal(extractTerminalFolderName(raw), exp, raw)

    const first = allocateUniqueAutoTerminalTitle({ presetName: 'Shell', cwd: 'C:\\Users\\dev\\repo', existingTitles: new Set() })
    assert.equal(first, 'Shell (repo)')
    assert.equal(allocateUniqueAutoTerminalTitle({ presetName: 'Shell', cwd: 'c:\\users\\dev\\repo\\', existingTitles: new Set([first]) }), 'Shell #2 (repo)')
    assert.equal(allocateUniqueAutoTerminalTitle({ presetName: 'Shell', cwd: 'C:\\', existingTitles: new Set() }), 'Shell (C:\\)')
  })

  it('normalizes Windows commands, detects shells/agents, and updates state-machine activeProcess', () => {
    for (const [raw, exp] of [
      ['pwsh.exe', 'pwsh'], ['POWERSHELL.EXE', 'powershell'], ['cmd.exe', 'cmd'], ['Cmd.EXE', 'cmd'],
      ['claude.exe', 'claude'], ['codex.cmd', 'codex'], ['agy.BAT', 'agy'],
      ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'pwsh'], ['C:/Program Files/PowerShell/7/pwsh.exe', 'pwsh'],
      ['/usr/local/bin/claude.exe', 'claude'], ['-pwsh.exe', 'pwsh'], ['-powershell', 'powershell'],
      ['node', 'node'], ['/bin/bash', 'bash'], ['-zsh', 'zsh'], ['vim', 'vim'],
      ['script.py', 'script.py'], ['tool.executable', 'tool.executable'], ['x.exe.exe', 'x.exe'],
      ['', ''], [undefined, ''],
    ] as const) assert.equal(normalizeCommandName(raw), exp, String(raw))

    assert.equal(INTERACTIVE_SHELL_COMMANDS.has('powershell'), true)
    assert.equal(INTERACTIVE_SHELL_COMMANDS.has('cmd'), true)
    for (const sh of ['pwsh.exe', 'powershell.exe', 'cmd.exe', 'CMD', '-cmd', 'C:\\Windows\\System32\\cmd.exe', 'powershell']) {
      assert.equal(isInteractiveShellCommand(sh), true, sh)
    }
    for (const proc of ['claude.exe', 'codex.cmd', 'agy.exe', 'vim.exe', 'node.exe', 'pnpm.cmd', '/usr/bin/xonsh']) {
      assert.equal(isInteractiveShellCommand(proc), false, proc)
    }
    for (const [cmd, exp] of [
      ['claude.exe', 'claude'], ['CLAUDE.EXE', 'claude'], ['C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd', 'claude'],
      ['codex.exe', 'codex'], ['codex.cmd', 'codex'], ['agy.bat', 'agy'], ['pwsh.exe', null], ['cmd.exe', null],
    ] as const) assert.equal(detectAgentKindFromCommand(cmd), exp, cmd)

    const sm = new TerminalStateMachine({ presetId: 'shell', getTailLines: () => [] })
    sm.setProcessState('running')
    sm.onTmuxMetadata({ foregroundCommand: 'pwsh.exe' })
    assert.equal(sm.activeProcess, 'shell')
    sm.onTmuxMetadata({ foregroundCommand: 'C:\\Program Files\\nodejs\\node.exe' })
    assert.equal(sm.activeProcess, 'node')
    sm.onTmuxMetadata({ foregroundCommand: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd' })
    assert.equal(sm.activeProcess, 'claude')
    assert.equal(sm.activeAgentKind, 'claude')
    sm.onTmuxMetadata({ foregroundCommand: 'cmd.exe' })
    assert.equal(sm.activeProcess, 'shell')
    sm.dispose()
  })
})

describe('TmuxControlParser CRLF tolerance (Windows control clients)', () => {
  it('strips protocol CR on %output/%extended-output while preserving octal-escaped pane CRs and split UTF-8', () => {
    const outputs: Array<{ paneId: string; data: Uint8Array }> = []
    const errors: string[] = []
    const parser = new TmuxControlParser({
      onOutput: (ev) => outputs.push(ev),
      onProtocolError: (ev) => errors.push(`${ev.code}: ${ev.message}`),
    })
    parser.feed(enc.encode([
      '%output %0 hello\\015\\012world\r',
      '%output %0 plain\r',
      '%extended-output %3 12 : 终端输出\\015\\012\r',
      '%extended-output %3 12 : tail\r',
      '%output %0 no-trailing-cr',
    ].join('\n') + '\n'))
    assert.deepEqual(errors, [])
    assert.deepEqual(
      outputs.map((o) => [o.paneId, dec.decode(o.data)]),
      [['%0', 'hello\r\nworld'], ['%0', 'plain'], ['%3', '终端输出\r\n'], ['%3', 'tail'], ['%0', 'no-trailing-cr']],
    )
    assert.equal(outputs[0]!.data[5], 0x0d)
    assert.equal(outputs[0]!.data[6], 0x0a)

    // 3-byte UTF-8 character ('中' = E4 B8 AD) split across CRLF frames fed byte-by-byte
    const splitOutputs: Array<{ paneId: string; data: Uint8Array }> = []
    const splitParser = new TmuxControlParser({ onOutput: (ev) => splitOutputs.push(ev) })
    const wire = enc.encode('%output %0 \\344\r\n%output %0 \\270\\255\r\n%output %0 文\r\n')
    for (let i = 0; i < wire.length; i += 1) splitParser.feed(wire.subarray(i, i + 1))
    assert.deepEqual(splitOutputs.map((o) => Array.from(o.data)), [[0xe4], [0xb8, 0xad], [0xe6, 0x96, 0x87]])
    assert.equal(dec.decode(new Uint8Array(splitOutputs.flatMap((o) => Array.from(o.data)))), '中文')
    assert.equal(dec.decode(decodeTmuxOctalBytes(enc.encode('\\344\\270\\255'))), '中')
  })

  it('handles CRLF %begin/%end/%error/notifications and keeps escaped CR inside capture blocks', async () => {
    const unsolicited: number[] = []
    const notifications: string[] = []
    const exits: Array<string | undefined> = []
    const errors: string[] = []
    const parser = new TmuxControlParser({
      onUnsolicitedCommand: (res) => unsolicited.push(res.commandNumber),
      onNotification: (ev) => notifications.push(ev.raw),
      onExit: (ev) => exits.push(ev.reason),
      onProtocolError: (ev) => errors.push(`${ev.code}: ${ev.message}`),
    })
    const ok = parser.enqueueCommand()
    const fail = parser.enqueueCommand()
    const cap = parser.enqueueCommand()
    parser.feed(enc.encode([
      '%begin 1700000000 10 0\r', '%end 1700000000 10 0\r',
      '%begin 1700000000 11 1\r', 'line 1\r', '%output %0 literal text inside capture\r', '%end 1700000000 11 1\r',
      '%begin 1700000001 12 1\r', "can't find pane: %99\r", '%error 1700000001 12 1\r',
      '%subscription-changed helmx_meta $0 @0 0 %0 : agy\tTitle\r',
      '%layout-change layout1 @0 80x24,0x0,1\r',
      '%begin 1 13 1\r', 'line with\\015 escape\r', '%end 1 13 1\r',
      '%exit server exited\r', '',
    ].join('\n')))
    assert.deepEqual(errors, [])
    const res = await ok
    assert.deepEqual(res.lines, ['line 1', '%output %0 literal text inside capture'])
    assert.equal(res.rawLines[0]!.length, 'line 1'.length)
    await assert.rejects(fail, /can't find pane/)
    assert.deepEqual((await cap).lines, ['line with\\015 escape'])
    assert.deepEqual(unsolicited, [10])
    assert.deepEqual(exits, ['server exited'])
    assert.ok(notifications.includes('%layout-change layout1 @0 80x24,0x0,1'))
    assert.ok(!notifications.some((n) => n.endsWith('\r')))
  })
})
