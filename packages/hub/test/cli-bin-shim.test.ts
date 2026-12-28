/**
 * helmx CLI shim wrapper tests (Hub `installCliBinDir` + cli-shim pure helpers).
 */
import { resolveHostShellConfig } from '@helmx/env-io'
import type { CliBinDirectoryPort } from '@helmx/kernel'
import { useTempDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test, type TestContext } from 'vitest'
import { installCliBinDir } from '../src/cli-bin-installer.js'
import { buildPosixHostShim, buildWindowsCmdWrapper, buildWindowsPosixShim, shQuote, type CliShimPlan } from '../src/cli-shim.js'

const makeDir = useTempDir
const run = promisify(execFile)
const isWindows = process.platform === 'win32'
const MSYS_SYSTEM_ENV = ['SystemRoot', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'ProgramFiles', 'ProgramData'] as const

const posixSh = await (async () => {
  if (!isWindows) return '/bin/sh'
  const resolved = await resolveHostShellConfig()
  if (!resolved.ok) return undefined
  const bashDir = dirname(resolved.value.shell)
  for (const c of [join(bashDir, '..', 'usr', 'bin', 'sh.exe'), join(bashDir, 'sh.exe'), resolved.value.shell]) {
    if (await access(c).then(() => true, () => false)) return c
  }
  return undefined
})()

const scriptEnv = (path: string, record?: string) => {
  const env: Record<string, string> = { PATH: path, ...(record ? { HELMX_SHIM_RECORD: record } : {}) }
  if (isWindows) for (const k of MSYS_SYSTEM_ENV) if (process.env[k] !== undefined) env[k] = process.env[k]!
  return env
}
const runShScript = (script: string, args: readonly string[], env: Record<string, string>) =>
  isWindows ? run(posixSh!, [script, ...args], { env }) : run(script, [...args], { env })
const assertExecutable = async (p: string) => { if (!isWindows) assert.equal((await stat(p)).mode & 0o777, 0o755) }

async function install(dataDir: string, override: { platform?: NodeJS.Platform; execPath?: string } = {}) {
  const warnings: Array<{ title: string; body: string }> = []
  const dir = await installCliBinDir({ dataDir, onWarning: (title, body) => { warnings.push({ title, body }) }, ...override })
  return { dir, warnings }
}

function currentRepoPlan(override: Partial<CliShimPlan> = {}): CliShimPlan {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  return {
    execPath: override.execPath ?? process.execPath,
    entryArgs: override.entryArgs ?? [
      join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      '--tsconfig', join(repoRoot, 'tsconfig.dev.json'),
      join(repoRoot, 'packages', 'cli', 'src', 'index.ts'),
    ],
  }
}

async function writeTool(dir: string, name: string, body: string) {
  const p = join(dir, name)
  await writeFile(p, `#!/bin/sh\n${body}\n`, 'utf8')
  await chmod(p, 0o755)
}
const pathToolBody = (name: 'wslpath' | 'cygpath', emit?: string) =>
  [`printf 'tool ${name}\\n' >> "$HELMX_SHIM_RECORD"`, 'for a in "$@"; do printf \'recv-tool %s\\n\' "$a" >> "$HELMX_SHIM_RECORD"; done', ...(emit === undefined ? [] : [`printf '%s\\n' '${emit}'`])].join('\n')
const FAKE_NODE_BODY = ['printf \'exec %s\\n\' "$0" >> "$HELMX_SHIM_RECORD"', 'for a in "$@"; do printf \'recv-node %s\\n\' "$a" >> "$HELMX_SHIM_RECORD"; done'].join('\n')

async function prepareWin32Shim(t: TestContext, execPath: string) {
  const dir = makeDir(t, 'helmx-cli-shim-')
  const installed = await install(dir, { platform: 'win32', execPath })
  assert.equal(installed.dir, join(dir, 'bin'))
  return { dir, helmx: join(dir, 'bin', 'helmx'), plan: currentRepoPlan({ execPath }) }
}

async function runExpectingExit(script: string, args: readonly string[], env: Record<string, string>) {
  try { await runShScript(script, args, env) } catch (e) {
    const err = e as { code?: number | string; stderr?: string }
    return { code: err.code ?? 'none', stderr: err.stderr ?? '' }
  }
  return assert.fail('shim must exit non-zero')
}

test('POSIX & simulated win32 hosts: shim byte parity, % escaping, stale overwrite, and idempotency', async (t) => {
  // POSIX
  const posixDir = useTempDir(t, 'helmx-cli-posix-')
  const installed = await install(posixDir, { platform: 'linux' })
  const plan = currentRepoPlan()
  for (const entry of plan.entryArgs.filter((arg) => arg !== '--tsconfig')) await access(entry)
  const content = await readFile(join(posixDir, 'bin', 'helmx'), 'utf8')
  assert.equal(content, `#!/bin/sh\nexec ${[plan.execPath, ...plan.entryArgs].map(shQuote).join(' ')} "$@"\n`)
  assert.equal(content, buildPosixHostShim(plan))
  await assertExecutable(join(posixDir, 'bin', 'helmx'))
  assert.deepEqual([installed.dir, installed.warnings], [join(posixDir, 'bin'), []])
  await assert.rejects(readFile(join(posixDir, 'bin', 'helmx.cmd')))

  // win32 + % doubling
  const execPath = 'C:\\Program Files\\helmx space\\node.exe'
  const winDir = useTempDir(t, 'helmx-cli-win32-')
  await install(winDir, { platform: 'win32', execPath })
  const winPlan = currentRepoPlan({ execPath })
  const helmx = await readFile(join(winDir, 'bin', 'helmx'), 'utf8')
  assert.equal(helmx, buildWindowsPosixShim(winPlan))
  for (const needle of ['#!/bin/sh\n', `helmx_node_win=${shQuote(execPath)}`, 'wslpath -u "$helmx_node_win"', 'cygpath -u "$helmx_node_win"', 'exec "$helmx_node"', '"$@"', 'exit 127', ...winPlan.entryArgs.map(shQuote)]) {
    assert.ok(helmx.includes(needle), `missing ${needle}`)
  }
  assert.ok(!helmx.includes('\nexec node ') && !helmx.includes('exec /usr/bin/env node'))
  await assertExecutable(join(winDir, 'bin', 'helmx'))
  const cmd = await readFile(join(winDir, 'bin', 'helmx.cmd'), 'utf8')
  assert.equal(cmd, `@echo off\r\n${[execPath, ...winPlan.entryArgs].map((v) => `"${v.replaceAll('%', '%%')}"`).join(' ')} %*\r\n`)
  assert.equal(cmd, buildWindowsCmdWrapper(winPlan))

  const pctExec = 'C:\\tools 100%\\node.exe'
  const pctDir = useTempDir(t, 'helmx-cli-cmd-escape-')
  await install(pctDir, { platform: 'win32', execPath: pctExec })
  const pctCmd = await readFile(join(pctDir, 'bin', 'helmx.cmd'), 'utf8')
  assert.ok(pctCmd.includes('"C:\\tools 100%%\\node.exe"') && pctCmd === buildWindowsCmdWrapper(currentRepoPlan({ execPath: pctExec })))

  // stale overwrite + idempotent
  const rwExec = 'C:\\Program Files\\nodejs\\node.exe'
  const rwDir = useTempDir(t, 'helmx-cli-rewrite-')
  await mkdir(join(rwDir, 'bin'), { recursive: true })
  await writeFile(join(rwDir, 'bin', 'helmx'), `#!/bin/sh\nexec 'C:\\\\Old Node\\node.exe' 'C:\\\\Old\\cli\\index.js' "$@"\n`, 'utf8')
  await writeFile(join(rwDir, 'bin', 'helmx.cmd'), '@echo off\r\nstale\r\n', 'utf8')
  await install(rwDir, { platform: 'win32', execPath: rwExec })
  const rwPlan = currentRepoPlan({ execPath: rwExec })
  const rwHelmx = await readFile(join(rwDir, 'bin', 'helmx'), 'utf8')
  assert.ok(rwHelmx === buildWindowsPosixShim(rwPlan) && !rwHelmx.includes('Old Node'))
  assert.equal(await readFile(join(rwDir, 'bin', 'helmx.cmd'), 'utf8'), buildWindowsCmdWrapper(rwPlan))
  await assertExecutable(join(rwDir, 'bin', 'helmx'))
  await install(rwDir, { platform: 'win32', execPath: rwExec })
  assert.equal(await readFile(join(rwDir, 'bin', 'helmx'), 'utf8'), buildWindowsPosixShim(rwPlan))

  const rwPosix = useTempDir(t, 'helmx-cli-rewrite-posix-')
  await mkdir(join(rwPosix, 'bin'), { recursive: true })
  await writeFile(join(rwPosix, 'bin', 'helmx'), '#!/bin/sh\nexec /stale/helmx "$@"\n', 'utf8')
  await chmod(join(rwPosix, 'bin', 'helmx'), 0o644)
  await install(rwPosix, { platform: 'linux' })
  assert.equal(await readFile(join(rwPosix, 'bin', 'helmx'), 'utf8'), buildPosixHostShim(currentRepoPlan()))
  await assertExecutable(join(rwPosix, 'bin', 'helmx'))
})

test('shQuote & win32 helmx shim live execution (wslpath, cygpath fallback, missing/invalid converter 127)', async (t) => {
  if (posixSh === undefined) t.skip('no POSIX sh on this Windows host (Git for Windows / MSYS2 not installed)')
  const qDir = useTempDir(t, 'helmx-cli-quote-')
  const qScript = join(qDir, 'roundtrip.sh')
  for (const val of ['C:\\Program Files\\helmx\\node.exe', "it's", 'a"b', 'back\\slash', '$HOME `cmd` $(pwd)', 'semi;colon|pipe&bg&', 'line1\nline2', '100%']) {
    await writeFile(qScript, `printf '%s\\n' ${shQuote(val)}\n`, 'utf8')
    assert.equal((await run(posixSh!, [qScript])).stdout, `${val}\n`)
  }

  // wslpath happy path
  const exec1 = 'C:\\Program Files\\helmx space\\node.exe'
  const s1 = await prepareWin32Shim(t, exec1)
  const tools1 = join(s1.dir, 'tools')
  await mkdir(tools1, { recursive: true })
  const fakeNode1 = join(s1.dir, 'fake-node')
  await writeTool(s1.dir, 'fake-node', FAKE_NODE_BODY)
  await writeTool(tools1, 'wslpath', pathToolBody('wslpath', fakeNode1))
  const rec1 = join(s1.dir, 'record.log')
  await runShScript(s1.helmx, ['--version', 'arg with space'], scriptEnv(tools1, rec1))
  const lines1 = (await readFile(rec1, 'utf8')).split('\n')
  for (const line of ['tool wslpath', `recv-tool ${exec1}`, `exec ${fakeNode1}`, ...s1.plan.entryArgs.map((arg) => `recv-node ${arg}`), 'recv-node --version', 'recv-node arg with space']) {
    assert.ok(lines1.includes(line), `missing ${line}`)
  }
  assert.ok(!lines1.includes('tool cygpath'))

  // cygpath fallback
  const exec2 = 'C:\\Program Files\\nodejs\\node.exe'
  const s2 = await prepareWin32Shim(t, exec2)
  const tools2 = join(s2.dir, 'tools')
  await mkdir(tools2, { recursive: true })
  const fakeNode2 = join(s2.dir, 'fake-node')
  await writeTool(s2.dir, 'fake-node', FAKE_NODE_BODY)
  await writeTool(tools2, 'cygpath', pathToolBody('cygpath', fakeNode2))
  const rec2 = join(s2.dir, 'record.log')
  await runShScript(s2.helmx, ['--version'], scriptEnv(tools2, rec2))
  const lines2 = (await readFile(rec2, 'utf8')).split('\n')
  assert.ok(lines2.includes('tool cygpath') && lines2.includes(`exec ${fakeNode2}`) && !lines2.includes('tool wslpath'))

  // both missing -> 127
  const s3 = await prepareWin32Shim(t, exec2)
  const emptyDir = join(s3.dir, 'empty-path')
  await mkdir(emptyDir, { recursive: true })
  const r3 = await runExpectingExit(s3.helmx, ['--version'], scriptEnv(emptyDir))
  assert.ok(r3.code === 127 && r3.stderr.includes(exec2) && r3.stderr.includes('wslpath') && r3.stderr.includes('cygpath'))

  // empty stdout & non-executable -> 127
  for (const nonExec of [false, true]) {
    const s = await prepareWin32Shim(t, exec2)
    const td = join(s.dir, 'tools')
    await mkdir(td, { recursive: true })
    let emit: string | undefined
    if (nonExec) { emit = join(td, 'plain.txt'); await writeFile(emit, 'not executable\n', 'utf8'); await chmod(emit, 0o644) }
    await writeTool(td, 'wslpath', pathToolBody('wslpath', emit))
    const r = await runExpectingExit(s.helmx, ['--version'], scriptEnv(td, join(s.dir, 'record.log')))
    assert.ok(r.code === 127 && r.stderr.length > 0 && (!nonExec || r.stderr.includes('plain.txt')))
  }
})

test('env injection, live ELECTRON_RUN_AS_NODE, HELMX_CLI_ENTRY, and write failure contract', async (t) => {
  const base: CliShimPlan = { execPath: '/opt/electron/helmx', entryArgs: ['/release/cli/dist/index.js'] }
  const withEnv: CliShimPlan = { ...base, env: { ELECTRON_RUN_AS_NODE: '1' } }
  assert.equal(buildPosixHostShim(withEnv), `#!/bin/sh\nexec env 'ELECTRON_RUN_AS_NODE=1' '/opt/electron/helmx' '/release/cli/dist/index.js' "$@"\n`)
  assert.equal(buildPosixHostShim(base), `#!/bin/sh\nexec '/opt/electron/helmx' '/release/cli/dist/index.js' "$@"\n`)
  assert.equal(buildWindowsCmdWrapper(withEnv), `@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"/opt/electron/helmx" "/release/cli/dist/index.js" %*\r\n`)
  assert.equal(buildWindowsCmdWrapper(base), `@echo off\r\n"/opt/electron/helmx" "/release/cli/dist/index.js" %*\r\n`)
  assert.ok(buildWindowsPosixShim(withEnv).includes(`exec env 'ELECTRON_RUN_AS_NODE=1' "$helmx_node"`) && !buildWindowsPosixShim(base).includes('exec env '))

  if (posixSh !== undefined) {
    const dir = useTempDir(t, 'helmx-cli-env-real-')
    const shim = join(dir, 'helmx')
    await writeFile(shim, buildPosixHostShim({ execPath: process.execPath, entryArgs: ['-e', 'process.stdout.write(process.env.ELECTRON_RUN_AS_NODE ?? "<unset>")'], env: { ELECTRON_RUN_AS_NODE: '1' } }), 'utf8')
    await chmod(shim, 0o755)
    assert.equal((await runShScript(shim, [], { ...process.env, ELECTRON_RUN_AS_NODE: 'polluted' } as Record<string, string>)).stdout, '1')
  }

  // HELMX_CLI_ENTRY
  const entryDir = useTempDir(t, 'helmx-cli-explicit-entry-')
  const entry = '/opt/helmx-release/cli/dist/index.js'
  const prev = process.env.HELMX_CLI_ENTRY
  try {
    process.env.HELMX_CLI_ENTRY = entry
    await install(entryDir, { platform: 'linux' })
    const content = await readFile(join(entryDir, 'bin', 'helmx'), 'utf8')
    assert.ok(content.includes(shQuote(entry)) && !content.includes('tsx') && !content.includes('src/index.ts'))
    assert.equal(content, buildPosixHostShim({ execPath: process.execPath, entryArgs: [entry] }))
  } finally {
    if (prev === undefined) delete process.env.HELMX_CLI_ENTRY
    else process.env.HELMX_CLI_ENTRY = prev
  }

  // CliBinDirectoryPort + write failure
  const cliBinPort: CliBinDirectoryPort = installCliBinDir
  assert.equal(typeof cliBinPort, 'function')
  const failDir = useTempDir(t, 'helmx-cli-write-fail-')
  await writeFile(join(failDir, 'bin'), 'not a directory', 'utf8')
  const failed = await install(failDir, { platform: 'linux' })
  assert.deepEqual([failed.dir, failed.warnings.length, failed.warnings[0]?.title], [undefined, 1, 'Failed to generate helmx CLI wrapper script'])
  assert.ok(failed.warnings[0]?.body.includes(join(failDir, 'bin')))
  assert.equal(await readFile(join(failDir, 'bin'), 'utf8'), 'not a directory')
})
