import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { useTempDir, waitFor } from '@helmx/test-kit/node'
import {
  createNodeShellProbeIo, isLegacyWslBashPath, isWslBashLauncherPath,
  resolveShellConfigWithIo, type ShellProbeIo,
} from '../src/index.js'
import { isPosix, killPidBestEffort } from './helpers/fs-fixtures.js'

interface FakeIoOptions {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  homedir?: string
  existingPaths?: string[]
  realpaths?: Record<string, string>
  probes?: Record<string, { stdout: string; status: number | null }>
}

function makeFakeIo(opts: FakeIoOptions) {
  const platform = opts.platform ?? 'win32'
  const norm = (p: string) => (platform === 'win32' ? p.replaceAll('/', '\\').toLowerCase() : p)
  const existing = new Set((opts.existingPaths ?? []).map(norm))
  const realpaths = new Map(Object.entries(opts.realpaths ?? {}).map(([k, v]) => [norm(k), v]))
  const probeCalls: Array<{ cmd: string; args: string[] }> = []
  const io: ShellProbeIo = {
    platform,
    env: opts.env ?? {
      SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', USERPROFILE: 'C:\\Users\\me',
    },
    homedir: () => opts.homedir ?? 'C:\\Users\\me',
    pathExists: async (p) => existing.has(norm(p)),
    realpath: async (p) => realpaths.get(norm(p)) ?? null,
    execProbe: async (cmd, args) => {
      probeCalls.push({ cmd, args: [...args] })
      return opts.probes?.[`${cmd} ${args.join(' ')}`] ?? opts.probes?.[args.join(' ')] ?? { stdout: '', status: 1 }
    },
  }
  return { io, probeCalls }
}

const argvShell = (shell: string) => ({ ok: true as const, value: { shell, args: ['-c'], commandTransport: 'argv' as const } })

describe('shell-config: Windows Git Bash detection and WSL filtering', () => {
  it('finds Git Bash under %ProgramW6432%, %LOCALAPPDATA%, %USERPROFILE%\\scoop, and %SCOOP%', async () => {
    const cases: Array<[FakeIoOptions, string]> = [
      [{ env: { SystemRoot: 'C:\\Windows', ProgramW6432: 'D:\\Programs' }, existingPaths: ['D:\\Programs\\Git\\bin\\bash.exe'] }, 'D:\\Programs\\Git\\bin\\bash.exe'],
      [{ existingPaths: ['C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'] }, 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'],
      [{ existingPaths: ['C:\\Users\\me\\scoop\\apps\\git\\current\\bin\\bash.exe'] }, 'C:\\Users\\me\\scoop\\apps\\git\\current\\bin\\bash.exe'],
      [{ env: { SystemRoot: 'C:\\Windows', SCOOP: 'E:\\ScoopRoot', USERPROFILE: 'C:\\Users\\me' }, existingPaths: ['E:\\ScoopRoot\\apps\\git\\current\\bin\\bash.exe'] }, 'E:\\ScoopRoot\\apps\\git\\current\\bin\\bash.exe'],
    ]
    for (const [opts, expected] of cases) {
      assert.deepEqual(await resolveShellConfigWithIo(undefined, makeFakeIo(opts).io), argvShell(expected))
    }
  })

  it('derives D:\\Git, mingw64, and Scoop shim paths via where.exe git.exe when defaults are absent', async () => {
    const first = makeFakeIo({
      existingPaths: ['C:\\Windows\\System32\\where.exe', 'D:\\Git\\bin\\bash.exe'],
      probes: { 'git.exe': { stdout: 'D:\\Git\\cmd\\git.exe\r\n', status: 0 } },
    })
    assert.deepEqual(await resolveShellConfigWithIo(undefined, first.io), argvShell('D:\\Git\\bin\\bash.exe'))
    assert.deepEqual(first.probeCalls[0], { cmd: 'C:\\Windows\\System32\\where.exe', args: ['git.exe'] })

    for (const [gitStdout, expectedBash] of [
      ['E:\\Tools\\Git\\mingw64\\bin\\git.exe\n', 'E:\\Tools\\Git\\bin\\bash.exe'],
      ['D:\\Scoop\\shims\\git.exe\n', 'D:\\Scoop\\apps\\git\\current\\bin\\bash.exe'],
    ] as const) {
      const { io } = makeFakeIo({ existingPaths: [expectedBash], probes: { 'git.exe': { stdout: gitStdout, status: 0 } } })
      assert.deepEqual(await resolveShellConfigWithIo(undefined, io), argvShell(expectedBash))
    }
  })

  it('skips System32 and WindowsApps WSL launchers from where.exe bash.exe and picks MSYS2 bash.exe', async () => {
    const msysBash = 'C:\\msys64\\usr\\bin\\bash.exe'
    const wslSys = 'C:\\Windows\\System32\\bash.exe'
    const wslApps = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe'
    const { io } = makeFakeIo({
      existingPaths: ['C:\\Windows\\System32\\where.exe', wslSys, wslApps, msysBash],
      probes: { 'git.exe': { stdout: '', status: 1 }, 'bash.exe': { stdout: [wslSys, wslApps, msysBash].join('\r\n'), status: 0 } },
    })
    assert.deepEqual(await resolveShellConfigWithIo(undefined, io), argvShell(msysBash))
  })

  it('fails explicitly when only WSL launchers exist and no native Windows Bash is found', async () => {
    const wslSys = 'C:\\Windows\\System32\\bash.exe'
    const wslApps = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe'
    const { io } = makeFakeIo({
      existingPaths: [wslSys, 'C:\\Windows\\Sysnative\\bash.exe', wslApps],
      probes: { 'git.exe': { stdout: '', status: 1 }, 'bash.exe': { stdout: `${wslSys}\r\n${wslApps}`, status: 0 } },
    })
    const res = await resolveShellConfigWithIo(undefined, io)
    assert.equal(res.ok, false)
    if (!res.ok) {
      for (const pattern of [/No bash shell found/, /Skipped WSL launcher\(s\):/, /C:\\Windows\\System32\\bash\.exe/, /WindowsApps\\bash\.exe/]) {
        assert.match(res.message, pattern)
      }
    }
  })

  it('honors explicit customShellPath=System32\\bash.exe with stdin mode; fails when missing', async () => {
    const wsl = 'C:\\Windows\\System32\\bash.exe'
    assert.equal(isLegacyWslBashPath(wsl, { SystemRoot: 'C:\\Windows' }), true)
    assert.equal(isWslBashLauncherPath('D:\\Custom\\Microsoft\\WindowsApps\\bash.exe', {}), true)
    const { io } = makeFakeIo({ existingPaths: [wsl] })
    assert.deepEqual(await resolveShellConfigWithIo(wsl, io), { ok: true, value: { shell: wsl, args: ['-s'], commandTransport: 'stdin' } })
    assert.deepEqual(await resolveShellConfigWithIo('D:\\missing\\bash.exe', io), { ok: false, message: 'Custom shell path not found: D:\\missing\\bash.exe' })
  })

  it('preserves /bin/bash -> which bash -> sh fallback on linux', async () => {
    const cases: Array<[FakeIoOptions, string]> = [
      [{ platform: 'linux', existingPaths: ['/bin/bash'] }, '/bin/bash'],
      [{ platform: 'linux', existingPaths: ['/usr/local/bin/bash'], probes: { bash: { stdout: '/usr/local/bin/bash\n', status: 0 } } }, '/usr/local/bin/bash'],
      [{ platform: 'linux', existingPaths: [] }, 'sh'],
    ]
    for (const [opts, expected] of cases) {
      assert.deepEqual(await resolveShellConfigWithIo(undefined, makeFakeIo(opts).io), argvShell(expected))
    }
  })

  it('execProbe settles on timeout even when detached grandchild holds stdout and bounds stdout accumulation', async (t) => {
    const dir = useTempDir(t, 'helmx-shell-probe-')
    const { execProbe } = createNodeShellProbeIo()

    const noisy = await execProbe(process.execPath, ['-e', "process.stdout.write('first' + 'A'.repeat(120 * 1024))"], 5_000)
    assert.deepEqual([noisy.status, noisy.stdout.length], [0, 64 * 1024])
    assert.ok(noisy.stdout.startsWith('first'))

    if (isPosix) {
      const grandPidFile = path.join(dir, 'grand.pid')
      let grandPid: number | undefined
      t.onTestFinished(() => killPidBestEffort(grandPid))

      const script = `const fs=require('node:fs'),{spawn}=require('node:child_process');const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:['ignore','inherit','ignore']});g.unref();fs.writeFileSync(${JSON.stringify(grandPidFile)},String(g.pid));setInterval(()=>{},1000);`
      const startedAt = Date.now()
      const timedOut = await execProbe(process.execPath, ['-e', script], 200)
      const elapsed = Date.now() - startedAt
      await waitFor(async () => {
        const parsed = Number((await fsp.readFile(grandPidFile, 'utf8').catch(() => '')).trim())
        if (!Number.isInteger(parsed) || parsed <= 0) return false
        grandPid = parsed
        return true
      }, { timeoutMs: 2_000 }).catch(() => { grandPid = undefined })

      assert.deepEqual([timedOut.status, timedOut.stdout], [null, ''])
      assert.ok(elapsed < 3_000, `elapsed=${elapsed}ms`)
    }
  })
})
