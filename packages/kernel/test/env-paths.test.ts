import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { DirReader, FileError, Result } from '@earendil-works/pi-durable/env'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { lstat as fsLstat, opendir as fsOpendir, readdir as fsReaddir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, parse } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, it } from 'vitest'
import assert from 'node:assert/strict'
import {
  buildManagedEnv, buildToolEnv, createEditTool, createReadTool, createWriteTool,
  isAbsoluteTargetPath, resolveTargetPath, targetPathShape,
} from '../src/runtime/tools.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import { composeExecutionEnv, createLocalExecutionEnv } from '@helmx/envfabric'
import type { ExecutionTargetPort } from '@helmx/kernel'
import type { DirScanIo, ShellProbeIo } from '@helmx/env-io'
import {
  makeMockToolApi as makeApi,
  makeRecordingFileEnv,
  makeTestToolDeps as makeDeps,
} from './helpers/runtime-fixture.js'

const makeRecordingEnv = (opts: { canonical: (p: string) => string; files?: Map<string, string> }) =>
  makeRecordingFileEnv({ id: 'remote:stub-node', canonical: opts.canonical, files: opts.files })

function makeStubFabric(env: ReturnType<typeof makeRecordingEnv>['env'], hubUrl?: string): ExecutionTargetPort {
  return {
    envFor: () => env as never,
    envForTarget: () => { throw new Error('unused') },
    isOnline: () => true,
    waitForOnline: () => Promise.resolve(true),
    getNodeHubUrl: () => hubUrl,
    hubPlatform: () => process.platform,
    nodePlatformOf: () => undefined,
    openTunnel: () => { throw new Error('unused') },
    inspectPathUsage: () => { throw new Error('unused') },
    evictConversation: () => undefined,
  } as never
}

let rootDir: string
beforeAll(() => { rootDir = mkdtempSync(join(tmpdir(), 'helmx-env-paths-')) })
afterAll(() => { rmSync(rootDir, { recursive: true, force: true }) })

function findRealHostShell(): string | undefined {
  if (process.platform !== 'win32') return existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'
  try {
    const out = execFileSync('where.exe', ['bash.exe'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    for (const line of out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      if (/\\(?:system32|sysnative)\\bash\.exe$/i.test(line) || /\\microsoft\\windowsapps\\bash\.exe$/i.test(line)) continue
      if (existsSync(line)) return line
    }
  } catch { /* unavailable */ }
  return undefined
}

async function drain(result: Result<DirReader, FileError>): Promise<{ ok: true; value: string[] } | { ok: false; code: string; message: string; path: string | undefined }> {
  if (!result.ok) return { ok: false, code: result.error.code, message: result.error.message, path: result.error.path }
  const rows: string[] = []
  let done = false
  while (!done) {
    const page = await result.value.next(256, BACKGROUND_CONTEXT)
    if (!page.ok) {
      await result.value.close(BACKGROUND_CONTEXT)
      return { ok: false, code: page.error.code, message: page.error.message, path: page.error.path }
    }
    rows.push(...page.value.entries.map((e) => `${e.name}|${e.path}|${e.kind}`))
    done = page.value.done
  }
  await result.value.close(BACKGROUND_CONTEXT)
  return { ok: true, value: rows.sort() }
}

describe('targetPathShape / isAbsoluteTargetPath / resolveTargetPath', () => {
  it('classifies path shapes and resolves Windows targets on Linux Hub without cwd sandbox', () => {
    for (const [p, shape, abs] of [
      ['/workspace/file.txt', 'posix', true],
      ['C:\\workspace\\file.txt', 'win32', true],
      ['c:/workspace/file.txt', 'win32', true],
      ['\\\\server\\share\\file.txt', 'win32', true],
      ['C:relative\\file.txt', undefined, false],
      ['relative/file.txt', undefined, false],
    ] as const) {
      assert.equal(targetPathShape(p), shape)
      assert.equal(isAbsoluteTargetPath(p), abs)
    }

    for (const [input, expected] of [
      ['file.txt', 'C:\\workspace\\file.txt'],
      ['C:\\workspace\\inner\\file.txt', 'C:\\workspace\\inner\\file.txt'],
      ['D:\\elsewhere\\file.txt', 'D:\\elsewhere\\file.txt'],
      ['..\\secret.txt', 'C:\\secret.txt'],
    ] as const) {
      const r = resolveTargetPath(input, 'C:\\workspace')
      assert.ok(r.ok && r.abs === expected)
    }
    assert.ok(!resolveTargetPath('C:relative\\file.txt', 'C:\\workspace').ok)
  })
})

describe('remote & local file tools cross-platform path semantics', () => {
  it('remote win32 read/write/edit, symlinks, cancellation propagation, root base, and offline node_offline', async () => {
    const files = new Map<string, string>([
      ['C:\\workspace\\note.md', '# remote content'],
      ['C:\\secret.txt', 'escaped-via-dotdot'],
      ['D:\\elsewhere\\secret.txt', 'absolute-other-drive'],
      ['C:\\workspace\\config.ts', 'const timeout = 1000'],
      ['C:\\workspace\\a.txt', 'a'],
    ])
    const rec = makeRecordingEnv({ canonical: (p) => p, files })
    const deps = await makeDeps(join(rootDir, 'rem1'), { envFabric: makeStubFabric(rec.env), nodeIdOf: () => 'win-node' })
    const readTool = createReadTool(deps)

    const r1 = await readTool.execute({ path: 'note.md' }, makeApi('C:\\workspace'), BACKGROUND_CONTEXT)
    assert.equal(!!r1.isError, false)
    assert.ok((r1.structuredOutput as { content: string }).content.includes('# remote content'))
    assert.ok(rec.calls.every((c) => c.path.startsWith('C:\\')))
    assert.ok(rec.calls.some((c) => c.path === 'C:\\workspace\\note.md'))

    const rDot = await readTool.execute({ path: '..\\secret.txt' }, makeApi('C:\\workspace'), BACKGROUND_CONTEXT)
    assert.ok(!rDot.isError && (rDot.structuredOutput as { content: string }).content.includes('escaped-via-dotdot'))
    const rOther = await readTool.execute({ path: 'D:\\elsewhere\\secret.txt' }, makeApi('C:\\workspace'), BACKGROUND_CONTEXT)
    assert.ok(!rOther.isError && (rOther.structuredOutput as { content: string }).content.includes('absolute-other-drive'))

    const beforeDenied = rec.calls.length
    const rDenied = await readTool.execute({ path: 'C:relative.txt' }, makeApi('C:\\workspace'), BACKGROUND_CONTEXT)
    assert.equal(rDenied.isError, true)
    assert.ok((rDenied.output as Array<{ text: string }>)[0]!.text.includes('invalid_path'))
    assert.equal(rec.calls.length, beforeDenied)

    const writeTool = createWriteTool(deps)
    assert.equal(!!(await writeTool.execute({ path: 'src\\new-file.ts', content: 'export {}' }, makeApi('C:\\workspace'), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(files.get('C:\\workspace\\src\\new-file.ts'), 'export {}')
    assert.ok(rec.calls.some((c) => c.path === 'C:\\workspace\\src'))
    assert.equal(!!(await writeTool.execute({ path: '..\\escape.txt', content: 'x' }, makeApi('C:\\workspace'), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(files.get('C:\\escape.txt'), 'x')

    assert.equal(!!(await createEditTool(deps).execute({ path: 'config.ts', oldText: '1000', newText: '2000' }, makeApi('C:\\workspace'), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(files.get('C:\\workspace\\config.ts'), 'const timeout = 2000')

    // AbortSignal propagation
    const ac = new AbortController()
    await readTool.execute({ path: 'a.txt' }, makeApi('C:\\workspace'), withAbortSignal(ac.signal, BACKGROUND_CONTEXT))
    const openCall = rec.calls.findLast((c) => c.method === 'openBinaryReader' && c.path === 'C:\\workspace\\a.txt')
    assert.equal(openCall?.context.abortSignal, ac.signal)

    // Symlink canonical target write
    const symRec = makeRecordingEnv({ canonical: (p) => (p === 'C:\\workspace\\link.txt' ? 'D:\\outside\\real.txt' : p), files: new Map() })
    const symDeps = await makeDeps(join(rootDir, 'rem-sym'), { envFabric: makeStubFabric(symRec.env), nodeIdOf: () => 'win-node' })
    assert.equal(!!(await createWriteTool(symDeps).execute({ path: 'link.txt', content: 'x' }, makeApi('C:\\workspace'), BACKGROUND_CONTEXT)).isError, false)
    assert.ok(symRec.calls.some((c) => c.method === 'writeFile' && c.path === 'D:\\outside\\real.txt'))

    // Root base relative write
    const rootRec = makeRecordingEnv({ canonical: (p) => p })
    const rootDeps = await makeDeps(join(rootDir, 'rem-root'), { envFabric: makeStubFabric(rootRec.env), nodeIdOf: () => 'root-node' })
    assert.equal(!!(await createWriteTool(rootDeps).execute({ path: 'etc/new.conf', content: 'k=v' }, makeApi('/'), BACKGROUND_CONTEXT)).isError, false)
    assert.ok(rootRec.calls.some((c) => c.path === '/etc/new.conf'))

    // Offline remote node fails with node_offline without touching local disk
    const offDir = join(rootDir, 'm1')
    const offDeps = await makeDeps(offDir, { nodeIdOf: () => 'remote-x' })
    const wOff = await createWriteTool(offDeps).execute({ path: 'sentinel.txt', content: 'nope' }, makeApi(offDir), BACKGROUND_CONTEXT)
    assert.ok(wOff.isError && (wOff.output as Array<{ text: string }>)[0]!.text.includes('node_offline'))
    const rOff = await createReadTool(offDeps).execute({ path: 'sentinel.txt' }, makeApi(offDir), BACKGROUND_CONTEXT)
    assert.ok(rOff.isError && (rOff.output as Array<{ text: string }>)[0]!.text.includes('node_offline'))
    assert.equal(existsSync(join(offDir, 'sentinel.txt')), false)
  })

  it('local POSIX read/write/edit, ../ traversal, external/root paths, and drive-relative rejection', async () => {
    const outer = join(rootDir, 'local-outer')
    const inner = join(outer, 'work')
    mkdirSync(join(inner, 'sub'), { recursive: true })
    writeFileSync(join(inner, 'note.md'), '# hello')
    writeFileSync(join(outer, 'secret.txt'), 'outside')
    const deps = await makeDeps(inner)
    const read = createReadTool(deps)

    assert.ok(((await read.execute({ path: 'note.md' }, makeApi(inner), BACKGROUND_CONTEXT)).structuredOutput as { content: string }).content.includes('# hello'))
    assert.equal(!!(await createWriteTool(deps).execute({ path: 'sub/deep/file.txt', content: 'content' }, makeApi(inner), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(readFileSync(join(inner, 'sub', 'deep', 'file.txt'), 'utf8'), 'content')
    assert.equal(!!(await createEditTool(deps).execute({ path: 'note.md', oldText: 'hello', newText: 'world' }, makeApi(inner), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(readFileSync(join(inner, 'note.md'), 'utf8'), '# world')

    for (const p of ['../secret.txt', join(outer, 'secret.txt')]) {
      const r = await read.execute({ path: p }, makeApi(inner), BACKGROUND_CONTEXT)
      assert.ok(!r.isError && (r.structuredOutput as { content: string }).content.includes('outside'))
    }
    const denied = await read.execute({ path: 'C:relative.txt' }, makeApi(inner), BACKGROUND_CONTEXT)
    assert.ok(denied.isError && (denied.output as Array<{ text: string }>)[0]!.text.includes('invalid_path'))

    const rootRead = await read.execute({ path: join(outer, 'secret.txt') }, makeApi(parse(rootDir).root), BACKGROUND_CONTEXT)
    assert.ok(!rootRead.isError && (rootRead.structuredOutput as { content: string }).content.includes('outside'))
  })
})

describe('env composition, Windows Path preservation, anti-WSL shell probe, and tolerant dir readers', () => {
  it('buildToolEnv / buildManagedEnv remote semantics and composeExecutionEnv(win32) Path casing', () => {
    const makeEnvDeps = (hubUrl?: string): HelmxToolDeps => ({
      dataDir: '/hub-data', defaultCwd: '/hub', hubUrl: 'http://127.0.0.1:3202', redact: (t) => t, artifacts: null as never,
      envFabric: makeStubFabric(makeRecordingEnv({ canonical: (p) => p }).env, hubUrl),
    })
    const remoteEnv = buildToolEnv(makeEnvDeps('http://10.0.0.5:3202'), 'C:\\workspace', 9, undefined, 'win-node')
    assert.equal(remoteEnv['PATH'], undefined)
    assert.equal(remoteEnv['HELMX_HUB_URL'], 'http://10.0.0.5:3202')
    assert.equal(remoteEnv['HELMX_CWD'], 'C:\\workspace')
    assert.equal(remoteEnv['HELMX_NODE_ID'], 'win-node')
    assert.equal('HELMX_DATA_DIR' in remoteEnv, false)

    const managed = buildManagedEnv(makeEnvDeps(undefined), 'C:\\workspace', 3, 'node-no-url')
    assert.equal('HELMX_HUB_URL' in managed, false)

    const composed = composeExecutionEnv('local', { HELMX_CONVERSATION_ID: '12', HELMX_TOKEN: 'managed-tok' }, {}, {
      platform: 'win32',
      cliBinDir: 'C:\\Users\\me\\.helmx\\bin',
      hostEnv: { Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs', helmx_token: 'stale', HELMX_HUB_URL: 'http://stale' },
    })
    assert.deepEqual(Object.keys(composed).filter((k) => k.toUpperCase() === 'PATH'), ['Path'])
    assert.equal(composed['Path'], 'C:\\Users\\me\\.helmx\\bin;C:\\Windows\\System32;C:\\Program Files\\nodejs')
    assert.equal('helmx_token' in composed, false)
    assert.equal(composed['HELMX_TOKEN'], 'managed-tok')
    assert.equal('HELMX_HUB_URL' in composed, false)
  })

  it('createLocalExecutionEnv rejects WSL-only bash.exe and executes real bash after skipping WSL', async (t) => {
    const wslOnlyIo: ShellProbeIo = {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', USERPROFILE: 'C:\\Users\\me' },
      homedir: () => 'C:\\Users\\me',
      pathExists: async (p) => p.toLowerCase() === 'c:\\windows\\system32\\bash.exe',
      realpath: async () => null,
      execProbe: async (_cmd, args) => args[0] === 'bash.exe' ? { stdout: 'C:\\Windows\\System32\\bash.exe\r\n', status: 0 } : { stdout: '', status: 1 },
    }
    const blocked = await createLocalExecutionEnv({ cwd: process.cwd(), shellProbeIo: wslOnlyIo }).exec('echo hi', undefined, BACKGROUND_CONTEXT)
    assert.equal(blocked.ok, false)
    if (!blocked.ok) {
      assert.equal(blocked.error.code, 'shell_unavailable')
      assert.match(blocked.error.message, /Skipped WSL launcher\(s\): C:\\Windows\\System32\\bash\.exe/)
    }

    const realShell = findRealHostShell()
    if (!realShell) {
      t.skip('no real bash on this host; live execution cannot be verified')
      return
    }
    let output = ''
    const ran = await createLocalExecutionEnv({
      cwd: process.cwd(),
      shellProbeIo: {
        ...wslOnlyIo,
        pathExists: async (p) => p === realShell || p.toLowerCase() === 'c:\\windows\\system32\\bash.exe',
        execProbe: async (_cmd, args) => args[0] === 'bash.exe' ? { stdout: `C:\\Windows\\System32\\bash.exe\r\n${realShell}\r\n`, status: 0 } : { stdout: '', status: 1 },
      },
    }).exec('printf ok', { onOutput: (chunk) => { output += chunk } }, BACKGROUND_CONTEXT)
    assert.ok(ran.ok && ran.value.exitCode === 0 && output === 'ok')
  })

  it('createLocalExecutionEnv dir readers match SDK path resolution/errors and tolerate per-entry lstat EINVAL/EACCES', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'helmx-env-paths-dirs-'))
    t.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, 'child', 'grandchild'), { recursive: true })
    writeFileSync(join(root, 'file.txt'), 'x')

    const sdk = new NodeExecutionEnv({ cwd: root })
    const local = createLocalExecutionEnv({ cwd: root })
    for (const target of [
      root, 'child', join('child', 'grandchild'), '~', pathToFileURL(join(root, 'child')).href,
      'file.txt', join(root, 'missing'), '~/.helmx-env-paths-missing-' + process.pid, 'file:///helmx-env-paths-malformed %',
    ]) {
      assert.deepEqual(await local.listDir(target, BACKGROUND_CONTEXT), await sdk.listDir(target, BACKGROUND_CONTEXT))
      assert.deepEqual(await drain(await local.openDirReader(target, BACKGROUND_CONTEXT)), await drain(await sdk.openDirReader(target, BACKGROUND_CONTEXT)))
    }

    mkdirSync(join(root, 'locked'))
    writeFileSync(join(root, 'DumpStack.log.tmp'), '')
    const errno = (code: string, target: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: lstat '${target}'`), { code, path: target })
    const dirScanIo: DirScanIo = {
      opendir: (target) => fsOpendir(target),
      readdir: (target) => fsReaddir(target, { withFileTypes: true }),
      lstat: async (target) => {
        if (basename(target) === 'DumpStack.log.tmp') throw errno('EINVAL', target)
        if (basename(target) === 'locked') throw errno('EACCES', target)
        return fsLstat(target)
      },
    }
    const tol = createLocalExecutionEnv({ cwd: root, dirScanIo })
    const listed = await tol.listDir(root, BACKGROUND_CONTEXT)
    assert.ok(listed.ok)
    assert.deepEqual(listed.value.map((e) => [e.name, e.kind, e.path]).sort(), [
      ['child', 'directory', join(root, 'child')],
      ['file.txt', 'file', join(root, 'file.txt')],
    ])
    const rows = await drain(await tol.openDirReader(root, BACKGROUND_CONTEXT))
    assert.ok(rows.ok)
    assert.deepEqual(rows.value, [`child|${join(root, 'child')}|directory`, `file.txt|${join(root, 'file.txt')}|file`])

    const missing = await tol.openDirReader(join(root, 'missing'), BACKGROUND_CONTEXT)
    const sdkMissing = await sdk.openDirReader(join(root, 'missing'), BACKGROUND_CONTEXT)
    assert.ok(!missing.ok && !sdkMissing.ok)
    assert.deepEqual(
      { code: missing.error.code, message: missing.error.message, path: missing.error.path },
      { code: sdkMissing.error.code, message: sdkMissing.error.message, path: sdkMissing.error.path },
    )
  })
})
