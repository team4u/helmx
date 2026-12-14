/**
 * Windows (win32) hardening of the pure `builtin:terminal` layers that need no Windows host:
 * path safety pre-checks & boundary containment (`presets.ts`), cross-separator workspace
 * titles, `.exe` / PowerShell / cmd process-name normalization (`state-machine.ts`), and the
 * CRLF tolerance of the byte-safe control-mode parser (`tmux-protocol.ts`).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import {
  BUILTIN_TERMINAL_PRESETS,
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

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8')

// Control characters are built from char codes so the test source stays unambiguous about backslashes.
const NUL = String.fromCharCode(0)
const TAB = '\t'
const ESC = String.fromCharCode(0x1b)
const VT = String.fromCharCode(0x0b)
const DEL = String.fromCharCode(0x7f)

function isHelmxError(code: string, status: number): (err: unknown) => boolean {
  return (err: unknown) => err instanceof HelmxError && err.code === code && err.status === status
}

// ===========================================================================
// 1. Windows path safety pre-check (caller input) & real-path normalization
// ===========================================================================

describe('terminal Windows path safety pre-check', () => {
  it('accepts drive-absolute, UNC and POSIX-view (Git Bash / WSL / UNC-slash) spellings', () => {
    for (const ok of [
      'C:\\work',
      'c:\\WORK\\Sub',
      'C:/work/sub/',
      'C:\\work\\..cache',
      'C:\\work\\console-app',
      'C:\\work\\NULx',
      'C:\\work\\COM10',
      'C:\\work\\LPT0',
      'C:\\work\\aux_tools',
      '\\\\srv\\share\\sub',
      '//server/share/sub',
      '/c/work/sub',
      '/mnt/c/work/sub',
      'C:\\',
    ]) {
      assert.equal(assertValidWindowsPathInput(ok), ok, `expected ${ok} to be accepted`)
    }
  })

  it('rejects NUL / control characters', () => {
    for (const bad of [`C:\\wo\\x${NUL}rk`, `C:\\work\\x${ESC}[31m`, `C:\\work\\x\n`, `C:\\work\\x${VT}t`, `C:\\work\\x${TAB}y`, `C:\\work\\x${DEL}`]) {
      assert.throws(() => assertValidWindowsPathInput(bad), /control characters/, JSON.stringify(bad))
    }
  })

  it('rejects NT device / extended-length prefixes on input, in every casing and separator form', () => {
    for (const bad of [
      '\\\\.\\C:\\work',
      '\\\\.\\PhysicalDrive0',
      '\\\\?\\C:\\work',
      '\\\\?\\UNC\\srv\\share',
      '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1',
    ]) {
      assert.throws(() => assertValidWindowsPathInput(bad), /NT device \/ extended-length/, bad)
    }
  })

  it('rejects drive-relative paths but keeps drive-absolute ones', () => {
    for (const bad of ['C:foo', 'D:work\\sub', 'z:']) {
      assert.throws(() => assertValidWindowsPathInput(bad), /drive-relative/, bad)
    }
    assert.equal(assertValidWindowsPathInput('C:\\foo'), 'C:\\foo')
    assert.equal(assertValidWindowsPathInput('C:/foo'), 'C:/foo')
  })

  it('rejects Alternate Data Streams anywhere after the drive letter', () => {
    for (const bad of ['C:\\work:ads', 'C:\\work\\file.txt:hidden', 'c:\\work\\sub:$DATA', 'C:ads']) {
      assert.throws(() => assertValidWindowsPathInput(bad), isHelmxError('validation_error', 400), bad)
    }
    assert.throws(() => assertValidWindowsPathInput('C:\\work:ads'), /Alternate Data Stream/)
  })

  it('rejects reserved DOS device names in any segment, casing, extension or trailing dot / space variant', () => {
    for (const bad of [
      'C:\\work\\CON',
      'C:\\work\\con',
      'C:\\work\\NUL.txt',
      'C:\\work\\nul.txt',
      'C:\\work\\con.log',
      'C:\\work\\PRN',
      'C:\\work\\aux',
      'C:\\work\\AUX\\sub',
      'C:\\work\\COM1',
      'C:\\work\\com9.data',
      'C:\\work\\LPT9.log',
      'C:\\work\\NUL.',
      'C:\\work\\NUL.txt.',
      'C:\\work\\CON ',
      'C:\\work\\con ...',
      'NUL',
      'CON',
      'COM1',
      'LPT9.log',
      '\\\\srv\\share\\NUL.txt',
    ]) {
      assert.throws(() => assertValidWindowsPathInput(bad), /reserved device name/, bad)
    }
  })
})

describe('terminal Windows real-path normalization (remote realpath results)', () => {
  it('strips Win32 extended-length prefixes from drive and UNC paths', () => {
    assert.equal(normalizeWindowsRealPath('\\\\?\\C:\\work\\sub'), 'C:\\work\\sub')
    assert.equal(normalizeWindowsRealPath('\\\\?\\c:\\work'), 'c:\\work')
    assert.equal(normalizeWindowsRealPath('\\\\?\\C:\\'), 'C:\\')
    assert.equal(normalizeWindowsRealPath('\\\\?\\UNC\\srv\\share\\sub'), '\\\\srv\\share\\sub')
    assert.equal(normalizeWindowsRealPath('\\\\?\\UNC\\srv\\share'), '\\\\srv\\share')
  })

  it('passes through already-plain absolute paths unchanged', () => {
    for (const plain of ['C:\\work\\sub', 'C:\\', '\\\\srv\\share\\sub', '\\\\srv\\share\\']) {
      assert.equal(normalizeWindowsRealPath(plain), plain)
    }
  })

  it('refuses anything that is not a complete drive-absolute or standard UNC path', () => {
    for (const bad of [
      '\\\\?\\UNC\\srv',
      '\\\\?\\UNC\\',
      '\\\\?\\',
      '\\\\.\\C:\\work',
      '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1',
      '\\\\srv\\share\\..\\..\\x',
      'C:foo',
      'C:',
      '\\work',
      'work\\sub',
      'C:/work/sub',
      '',
    ]) {
      assert.throws(() => normalizeWindowsRealPath(bad), isHelmxError('validation_error', 400), bad)
    }
  })

  it('re-applies segment hazards (control chars / ADS / device names / dot segments) after prefix stripping', () => {
    for (const bad of [
      '\\\\?\\C:\\work\\NUL.txt',
      '\\\\?\\C:\\work:stream',
      '\\\\?\\UNC\\srv\\share\\CON',
      `\\?\\C:\\work\\x${TAB}ty`,
      `\\?\\C:\\work\\..\\..\\x`,
      `\\?\\C:\\work\\.`,
    ]) {
      assert.throws(() => normalizeWindowsRealPath(bad), isHelmxError('validation_error', 400), bad)
    }
  })
})

// ===========================================================================
// 2. Windows boundary containment (lexical, host-platform independent)
// ===========================================================================

describe('terminal Windows directory containment matrix', () => {
  it('matches drive-absolute paths case-insensitively with segment boundaries', () => {
    assert.equal(isEqualOrInsideDirectory('C:\\Work\\Sub', 'c:\\work', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('C:\\Work', 'c:\\work', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('C:\\Work\\Sub\\', 'C:\\Work\\', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('C:\\work\\..cache', 'C:\\work', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('C:\\work\\console-app\\x', 'C:\\work', 'win32'), true)
    // Prefix欺骗 / cross-drive / parent escapes
    assert.equal(isEqualOrInsideDirectory('C:\\work2', 'C:\\work', 'win32'), false)
    assert.equal(isEqualOrInsideDirectory('C:\\work2\\sub', 'C:\\work', 'win32'), false)
    assert.equal(isEqualOrInsideDirectory('C:\\WORK-evil', 'c:\\work', 'win32'), false)
    assert.equal(isEqualOrInsideDirectory('D:\\work', 'C:\\work', 'win32'), false)
    assert.equal(isEqualOrInsideDirectory('d:\\work\\sub', 'C:\\work', 'win32'), false)
    assert.equal(isEqualOrInsideDirectory('C:\\work\\..\\secret', 'C:\\work', 'win32'), false)
  })

  it('treats drive roots, drive-less roots and UNC share roots as complete roots', () => {
    assert.equal(isEqualOrInsideDirectory('C:\\', 'C:\\', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('C:\\Windows', 'C:\\', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('c:\\windows\\system32', 'C:\\', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('D:\\Windows', 'C:\\', 'win32'), false)
    assert.equal(isEqualOrInsideDirectory('\\', '\\', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('\\Windows', '\\', 'win32'), true)
    // UNC: share root keeps its trailing separator, other shares / servers are outside
    assert.equal(isEqualOrInsideDirectory('\\\\srv\\share', '\\\\srv\\share\\', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('\\\\SRV\\SHARE\\Sub', '\\\\srv\\share\\', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('\\\\srv\\share\\sub\\deep', '\\\\srv\\share', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('\\\\srv\\other', '\\\\srv\\share\\', 'win32'), false)
    assert.equal(isEqualOrInsideDirectory('\\\\srv\\other\\sub', '\\\\srv\\share', 'win32'), false)
    assert.equal(isEqualOrInsideDirectory('\\\\other\\share', '\\\\srv\\share\\', 'win32'), false)
    assert.equal(isEqualOrInsideDirectory('\\\\srv\\share2', '\\\\srv\\share', 'win32'), false)
  })

  it('keeps POSIX semantics case-sensitive with zero regression', () => {
    assert.equal(isEqualOrInsideDirectory('/workspace/proj', '/workspace/proj', 'posix'), true)
    assert.equal(isEqualOrInsideDirectory('/workspace/proj/packages/app/', '/workspace/proj/', 'posix'), true)
    assert.equal(isEqualOrInsideDirectory('/workspace/proj-evil', '/workspace/proj', 'posix'), false)
    assert.equal(isEqualOrInsideDirectory('/workspace/proj-evil', '/workspace/proj/', 'posix'), false)
    assert.equal(isEqualOrInsideDirectory('/etc', '/', 'posix'), true)
    assert.equal(isEqualOrInsideDirectory('/Workspace/Proj', '/workspace/proj', 'posix'), false)
    assert.equal(isEqualOrInsideDirectory('/workspace/proj/.cache', '/workspace/proj', 'posix'), true)
  })

  it('never treats a trailing literal backslash as a POSIX separator (restrictToCwd bypass guard)', () => {
    // POSIX: `proj\` is a different directory that merely shares a prefix with `proj`.
    assert.equal(isEqualOrInsideDirectory('/workspace/proj\\', '/workspace/proj', 'posix'), false)
    assert.equal(isEqualOrInsideDirectory('/workspace/proj', '/workspace/proj\\', 'posix'), false)
    assert.equal(isEqualOrInsideDirectory('/workspace/proj\\', '/workspace/proj\\', 'posix'), true)
    assert.equal(isEqualOrInsideDirectory('/workspace/proj\\/sub', '/workspace/proj', 'posix'), false)
    assert.equal(isEqualOrInsideDirectory('/workspace/proj/sub\\', '/workspace/proj', 'posix'), true)
    // A backslash elsewhere in the name is also just a character, not a boundary.
    assert.equal(isEqualOrInsideDirectory('/workspace/proj\\evil', '/workspace/proj', 'posix'), false)
    assert.equal(isEqualOrInsideDirectory('/workspace/proj/..\\cache', '/workspace/proj', 'posix'), true)
    // The drive-less root `\` is NOT a POSIX root; only `/` is.
    assert.equal(isEqualOrInsideDirectory('/etc', '\\', 'posix'), false)
    assert.equal(isEqualOrInsideDirectory('\\etc', '/', 'posix'), false)
    // Windows keeps treating both separators as boundaries (mixed-separator spellings stay equal).
    assert.equal(isEqualOrInsideDirectory('C:\\work\\sub/', 'C:\\work', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('C:/work/sub\\', 'c:\\work\\', 'win32'), true)
    assert.equal(isEqualOrInsideDirectory('C:\\work2\\', 'C:\\work', 'win32'), false)
  })
})

describe('terminal Profile.restrictToCwd on win32 nodes', () => {
  const winScope = {
    restricted: true,
    conversationNodeId: 'node-win',
    conversationCwd: 'C:\\work',
    platform: 'win32' as const,
    canonicalizePath: async (_nodeId: string, p: string) =>
      p.toLowerCase().endsWith('\\junction-out') ? 'D:\\outside' : `\\\\?\\${p}`,
  }

  it('allows the conversation cwd, subdirectories, `..cache`, and POSIX-view spellings', async () => {
    for (const ok of [
      'C:\\work',
      'c:\\WORK\\Sub',
      'C:/work/sub/',
      'C:\\work\\..cache',
      'C:\\work\\a\\..\\b',
      '/c/work/sub',
      'C:\\work\\junction-in',
    ]) {
      await assertCreateAllowedByScope({ scope: winScope, nodeId: 'node-win', cwd: ok, presets: BUILTIN_TERMINAL_PRESETS })
    }
  })

  it('rejects escapes, prefix tricks, cross-drive, NT prefixes, ADS, device names and control chars', async () => {
    for (const bad of [
      'C:\\work2',
      'C:\\work-evil',
      'D:\\work',
      'C:\\work\\..\\secret',
      'C:\\work\\junction-out',
      `C:\\work\\x${NUL}y`,
      `C:\\work\\x${TAB}y`,
      'C:\\work:ads',
      'C:\\work\\NUL.txt',
      '/c/work/CON',
      'C:\\work\\x\x00y',
      'C:\\work\\x\ty',
      '~/work',
      'work\\sub',
    ]) {
      await assert.rejects(
        assertCreateAllowedByScope({ scope: winScope, nodeId: 'node-win', cwd: bad, presets: BUILTIN_TERMINAL_PRESETS }),
        isHelmxError('path_outside_workspace', 403),
        `expected ${bad} to be rejected`,
      )
    }
  })

  it('rejects a different node and arbitrary command overrides like POSIX', async () => {
    await assert.rejects(
      assertCreateAllowedByScope({ scope: winScope, nodeId: 'node-posix', cwd: 'C:\\work', presets: BUILTIN_TERMINAL_PRESETS }),
      isHelmxError('path_outside_workspace', 403),
    )
    await assert.rejects(
      assertCreateAllowedByScope({ scope: winScope, nodeId: 'node-win', cwd: 'C:\\work', commandOverride: 'cmd.exe', presets: BUILTIN_TERMINAL_PRESETS }),
      isHelmxError('path_outside_workspace', 403),
    )
    await assertCreateAllowedByScope({ scope: winScope, nodeId: 'node-win', cwd: 'C:\\work', commandOverride: 'claude', presets: BUILTIN_TERMINAL_PRESETS })
  })

  it('strips `\\\\?\\` from canonical results before the canonical containment check and fails closed on bad real paths', async () => {
    const canonicalCalls: string[] = []
    const scope = {
      ...winScope,
      canonicalizePath: async (_nodeId: string, p: string) => {
        canonicalCalls.push(p)
        return p.toLowerCase() === 'c:\\work\\escape' ? '\\\\?\\D:\\outside' : `\\\\?\\${p}`
      },
    }
    await assert.rejects(
      assertCreateAllowedByScope({ scope, nodeId: 'node-win', cwd: 'C:\\work\\escape', presets: BUILTIN_TERMINAL_PRESETS }),
      isHelmxError('path_outside_workspace', 403),
    )
    // Normalized lexical paths (uppercase drive, backslashes) are what get canonicalized.
    assert.deepEqual(canonicalCalls, ['C:\\work', 'C:\\work\\escape'])

    const badReal = {
      ...winScope,
      canonicalizePath: async () => 'C:relative-junk',
    }
    await assert.rejects(
      assertCreateAllowedByScope({ scope: badReal, nodeId: 'node-win', cwd: 'C:\\work', presets: BUILTIN_TERMINAL_PRESETS }),
      isHelmxError('path_outside_workspace', 403),
    )
  })

  it('applies the same lexical guard to target-scoped actions and list filtering', () => {
    assertTerminalAccessAllowedByScope(winScope, { id: 't-in', nodeId: 'node-win', cwd: 'c:\\WORK\\Sub' })
    for (const denied of [
      { id: 't-out', nodeId: 'node-win', cwd: 'C:\\work2' },
      { id: 't-drive', nodeId: 'node-win', cwd: 'D:\\work' },
      { id: 't-unc', nodeId: 'node-win', cwd: '\\\\srv\\share' },
      { id: 't-ads', nodeId: 'node-win', cwd: 'C:\\work:ads' },
      { id: 't-node', nodeId: 'node-posix', cwd: 'C:\\work' },
    ]) {
      assert.throws(() => assertTerminalAccessAllowedByScope(winScope, denied), isHelmxError('path_outside_workspace', 403))
    }
    const kept = filterTerminalsByScope(winScope, [
      { id: 't-in', nodeId: 'node-win', cwd: 'C:\\work\\sub' },
      { id: 't-out', nodeId: 'node-win', cwd: 'C:\\work2' },
    ])
    assert.deepEqual(kept.map((t) => t.id), ['t-in'])
  })

  it('keeps POSIX scope behaviour unchanged (no win32 pre-check leaks into posix)', async () => {
    const posixScope = {
      restricted: true,
      conversationNodeId: 'node-a',
      conversationCwd: '/workspace/proj',
      platform: 'posix' as const,
    }
    await assertCreateAllowedByScope({ scope: posixScope, nodeId: 'node-a', cwd: '/workspace/proj/packages/app', presets: BUILTIN_TERMINAL_PRESETS })
    await assert.rejects(
      assertCreateAllowedByScope({ scope: posixScope, nodeId: 'node-a', cwd: '/workspace/proj2', presets: BUILTIN_TERMINAL_PRESETS }),
      isHelmxError('path_outside_workspace', 403),
    )
    // A literal backslash is an ordinary character in POSIX names, not a separator.
    await assertCreateAllowedByScope({ scope: posixScope, nodeId: 'node-a', cwd: '/workspace/proj/a\\b', presets: BUILTIN_TERMINAL_PRESETS })
    // `proj\` is a sibling directory, never the conversation cwd itself (trailing-backslash bypass guard).
    await assert.rejects(
      assertCreateAllowedByScope({ scope: posixScope, nodeId: 'node-a', cwd: '/workspace/proj\\', presets: BUILTIN_TERMINAL_PRESETS }),
      isHelmxError('path_outside_workspace', 403),
    )
    await assert.rejects(
      assertCreateAllowedByScope({ scope: posixScope, nodeId: 'node-a', cwd: '/workspace/proj\\evil', presets: BUILTIN_TERMINAL_PRESETS }),
      isHelmxError('path_outside_workspace', 403),
    )
  })
})

// ===========================================================================
// 3. Workspace cwd normalization & folder-name extraction across separators
// ===========================================================================

describe('terminal workspace cwd normalization & folder extraction', () => {
  it('normalizes POSIX paths exactly as before', () => {
    assert.equal(normalizeWorkspaceCwd('/work/proj///'), '/work/proj')
    assert.equal(normalizeWorkspaceCwd('/'), '/')
    assert.equal(normalizeWorkspaceCwd('//'), '/')
    assert.equal(normalizeWorkspaceCwd('  /work/proj  '), '/work/proj')
    assert.equal(extractTerminalFolderName('/work/proj/'), 'proj')
    assert.equal(extractTerminalFolderName('/'), '/')
    assert.equal(extractTerminalFolderName(''), '/')
    assert.equal(extractTerminalFolderName('/work/Proj Name/'), 'Proj Name')
    // A backslash is an ordinary POSIX character, never a separator.
    assert.equal(normalizeWorkspaceCwd('/work/a\\b\\'), '/work/a\\b\\')
    assert.equal(extractTerminalFolderName('/work/a\\b'), 'a\\b')
  })

  it('keeps drive roots and UNC share roots intact while trimming other trailing separators', () => {
    assert.equal(normalizeWorkspaceCwd('C:\\'), 'C:\\')
    assert.equal(normalizeWorkspaceCwd('c:\\\\\\\\'), 'c:\\')
    assert.equal(normalizeWorkspaceCwd('\\\\srv\\share\\'), '\\\\srv\\share\\')
    assert.equal(normalizeWorkspaceCwd('\\\\srv\\share\\\\\\\\'), '\\\\srv\\share\\')
    assert.equal(normalizeWorkspaceCwd('C:\\Users\\dev\\repo\\\\'), 'C:\\Users\\dev\\repo')
    assert.equal(normalizeWorkspaceCwd('C:/Users/dev/repo/'), 'C:/Users/dev/repo')
    assert.equal(normalizeWorkspaceCwd('C:\\Users\\dev\\repo/'), 'C:\\Users\\dev\\repo')
    assert.equal(normalizeWorkspaceCwd('  C:\\Users\\dev\\repo  '), 'C:\\Users\\dev\\repo')
    // Drive-relative input is never silently promoted to a root.
    assert.equal(normalizeWorkspaceCwd('C:'), 'C:')
  })

  it('extracts folder names from Windows drive, mixed-separator and UNC paths', () => {
    assert.equal(extractTerminalFolderName('C:\\Users\\dev\\repo'), 'repo')
    assert.equal(extractTerminalFolderName('c:\\users\\dev\\repo\\'), 'repo')
    assert.equal(extractTerminalFolderName('C:/Users/dev/repo/'), 'repo')
    assert.equal(extractTerminalFolderName('C:\\Users\\dev\\repo/'), 'repo')
    assert.equal(extractTerminalFolderName('C:\\'), 'C:\\')
    assert.equal(extractTerminalFolderName('\\\\srv\\share\\sub'), 'sub')
    assert.equal(extractTerminalFolderName('\\\\srv\\share\\'), 'share')
    assert.equal(extractTerminalFolderName('\\\\srv\\share'), 'share')
    assert.equal(extractTerminalFolderName('C:\\work\\a\\b\\'), 'b')
  })

  it('drives auto-title allocation for Windows cwds', async () => {
    const { allocateUniqueAutoTerminalTitle } = await import('../src/terminal/presets.js')
    const first = allocateUniqueAutoTerminalTitle({ presetName: 'Shell', cwd: 'C:\\Users\\dev\\repo', existingTitles: new Set() })
    assert.equal(first, 'Shell (repo)')
    const second = allocateUniqueAutoTerminalTitle({ presetName: 'Shell', cwd: 'c:\\users\\dev\\repo\\', existingTitles: new Set([first]) })
    assert.equal(second, 'Shell #2 (repo)')
    assert.equal(allocateUniqueAutoTerminalTitle({ presetName: 'Shell', cwd: 'C:\\', existingTitles: new Set() }), 'Shell (C:\\)')
  })
})

// ===========================================================================
// 4. State machine: Windows shell / `.exe` / shim normalization
// ===========================================================================

describe('terminal state-machine Windows command normalization', () => {
  it('strips .exe / .cmd / .bat suffixes case-insensitively together with dash and path prefixes', () => {
    assert.equal(normalizeCommandName('pwsh.exe'), 'pwsh')
    assert.equal(normalizeCommandName('POWERSHELL.EXE'), 'powershell')
    assert.equal(normalizeCommandName('cmd.exe'), 'cmd')
    assert.equal(normalizeCommandName('Cmd.EXE'), 'cmd')
    assert.equal(normalizeCommandName('claude.exe'), 'claude')
    assert.equal(normalizeCommandName('codex.cmd'), 'codex')
    assert.equal(normalizeCommandName('agy.BAT'), 'agy')
    assert.equal(normalizeCommandName('C:\\Program Files\\PowerShell\\7\\pwsh.exe'), 'pwsh')
    assert.equal(normalizeCommandName('C:/Program Files/PowerShell/7/pwsh.exe'), 'pwsh')
    assert.equal(normalizeCommandName('/usr/local/bin/claude.exe'), 'claude')
    assert.equal(normalizeCommandName('-pwsh.exe'), 'pwsh')
    assert.equal(normalizeCommandName('-powershell'), 'powershell')
    // Only the listed Windows suffixes go; POSIX names and other extensions keep their identity.
    assert.equal(normalizeCommandName('node'), 'node')
    assert.equal(normalizeCommandName('/bin/bash'), 'bash')
    assert.equal(normalizeCommandName('-zsh'), 'zsh')
    assert.equal(normalizeCommandName('vim'), 'vim')
    assert.equal(normalizeCommandName('script.py'), 'script.py')
    assert.equal(normalizeCommandName('tool.executable'), 'tool.executable')
    assert.equal(normalizeCommandName('x.exe.exe'), 'x.exe')
    assert.equal(normalizeCommandName(''), '')
    assert.equal(normalizeCommandName(undefined), '')
  })

  it('recognizes PowerShell and cmd as interactive shells while CLIs stay non-interactive', () => {
    assert.equal(INTERACTIVE_SHELL_COMMANDS.has('powershell'), true)
    assert.equal(INTERACTIVE_SHELL_COMMANDS.has('cmd'), true)
    for (const sh of ['pwsh.exe', 'powershell.exe', 'cmd.exe', 'CMD', '-cmd', 'C:\\Windows\\System32\\cmd.exe', 'powershell']) {
      assert.equal(isInteractiveShellCommand(sh), true, `expected ${sh} to be interactive shell`)
    }
    for (const proc of ['claude.exe', 'codex.cmd', 'agy.exe', 'vim.exe', 'node.exe', 'pnpm.cmd']) {
      assert.equal(isInteractiveShellCommand(proc), false, `expected ${proc} NOT to be interactive shell`)
    }
  })

  it('detects agents from Windows executable and shim spellings', () => {
    assert.equal(detectAgentKindFromCommand('claude.exe'), 'claude')
    assert.equal(detectAgentKindFromCommand('CLAUDE.EXE'), 'claude')
    assert.equal(detectAgentKindFromCommand('C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd'), 'claude')
    assert.equal(detectAgentKindFromCommand('codex.exe'), 'codex')
    assert.equal(detectAgentKindFromCommand('codex.cmd'), 'codex')
    assert.equal(detectAgentKindFromCommand('agy.bat'), 'agy')
    assert.equal(detectAgentKindFromCommand('pwsh.exe'), null)
    assert.equal(detectAgentKindFromCommand('cmd.exe'), null)
  })

  it('exposes a normalized activeProcess for .exe foreground commands inside the state machine', () => {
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

// ===========================================================================
// 5. Control-mode parser: CRLF control lines & cross-frame UTF-8
// ===========================================================================

describe('TmuxControlParser CRLF tolerance (Windows control clients)', () => {
  it('strips the trailing CR of `%output` / `%extended-output` lines but keeps octal-escaped pane CRs', () => {
    const outputs: Array<{ paneId: string; data: Uint8Array }> = []
    const errors: string[] = []
    const parser = new TmuxControlParser({
      onOutput: (ev) => outputs.push(ev),
      onProtocolError: (ev) => errors.push(`${ev.code}: ${ev.message}`),
    })
    parser.feed(
      utf8Encoder.encode(
        [
          '%output %0 hello\\015\\012world\r', // pane CR+LF escaped as \\015\\012, then a protocol CR
          '%output %0 plain\r',
          '%extended-output %3 12 : 终端输出\\015\\012\r',
          '%extended-output %3 12 : tail\r',
          '%output %0 no-trailing-cr',
        ].join('\n') + '\n',
      ),
    )
    assert.deepEqual(errors, [])
    assert.equal(outputs.length, 5)
    assert.deepEqual(
      outputs.map((o) => [o.paneId, utf8Decoder.decode(o.data)]),
      [
        ['%0', 'hello\r\nworld'],
        ['%0', 'plain'],
        ['%3', '终端输出\r\n'],
        ['%3', 'tail'],
        ['%0', 'no-trailing-cr'],
      ],
    )
    // The pane's own CR byte must survive as a real 0x0d in the decoded payload.
    assert.equal(outputs[0]!.data[5], 0x0d)
    assert.equal(outputs[0]!.data[6], 0x0a)
  })

  it('handles `\\r\\n`-terminated `%begin` / `%end` / `%error` / notifications without leaking CR', async () => {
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
    parser.feed(
      utf8Encoder.encode(
        [
          '%begin 1700000000 10 0\r',
          '%end 1700000000 10 0\r',
          '%begin 1700000000 11 1\r',
          'line 1\r',
          '%output %0 literal text inside capture\r',
          '%end 1700000000 11 1\r',
          '%begin 1700000001 12 1\r',
          "can't find pane: %99\r",
          '%error 1700000001 12 1\r',
          '%subscription-changed helmx_meta $0 @0 0 %0 : agy\tTitle\r',
          '%layout-change layout1 @0 80x24,0x0,1\r',
          '%exit server exited\r',
          '',
        ].join('\n'),
      ),
    )
    assert.deepEqual(errors, [])
    const res = await ok
    assert.deepEqual(res.lines, ['line 1', '%output %0 literal text inside capture'])
    assert.equal(res.rawLines[0]!.length, 'line 1'.length)
    await assert.rejects(fail, /can't find pane/)
    assert.deepEqual(unsolicited, [10])
    assert.deepEqual(exits, ['server exited'])
    assert.ok(notifications.includes('%layout-change layout1 @0 80x24,0x0,1'), 'notification CR must be stripped')
    assert.ok(!notifications.some((n) => n.endsWith('\r')))
  })

  it('keeps CR bytes that are real payload inside a capture block', async () => {
    const parser = new TmuxControlParser({})
    const pending = parser.enqueueCommand()
    parser.feed(utf8Encoder.encode('%begin 1 1 1\r\nline with\\015 escape\r\n%end 1 1 1\r\n'))
    const res = await pending
    assert.deepEqual(res.lines, ['line with\\015 escape'])
  })

  it('decodes a 3-byte UTF-8 character split across two frames with no corruption', () => {
    const outputs: Array<{ paneId: string; data: Uint8Array }> = []
    const parser = new TmuxControlParser({ onOutput: (ev) => outputs.push(ev) })
    // '中' = E4 B8 AD split 1 + 2 bytes across two %output lines; each line ends with CRLF.
    const wire = utf8Encoder.encode('%output %0 \\344\r\n%output %0 \\270\\255\r\n%output %0 文\r\n')
    for (let i = 0; i < wire.length; i += 1) parser.feed(wire.subarray(i, i + 1))
    assert.equal(outputs.length, 3)
    assert.equal(outputs[0]!.paneId, '%0')
    assert.deepEqual(Array.from(outputs[0]!.data), [0xe4])
    assert.deepEqual(Array.from(outputs[1]!.data), [0xb8, 0xad])
    assert.deepEqual(Array.from(outputs[2]!.data), [0xe6, 0x96, 0x87])
    const joined = new Uint8Array(outputs.flatMap((o) => Array.from(o.data)))
    // Stream-decoding the concatenated frames yields the intact characters.
    assert.equal(utf8Decoder.decode(joined), '中文')
    assert.equal(utf8Decoder.decode(decodeTmuxOctalBytes(utf8Encoder.encode('\\344\\270\\255'))), '中')
  })
})
