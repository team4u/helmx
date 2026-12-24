import { beforeAll, afterAll, describe, it } from 'vitest'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { createBirpc } from 'birpc'
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { HelmxError, type NodeRegisterInput, type NodeRegisterResult } from '@helmx/protocol'
import { attachNodeWsGateway, createEnvFabric, type HubConnectionLocal } from '@helmx/envfabric'
import type { ExecutionTargetPort } from '@helmx/kernel'
import { createReadTool, createEditTool, createWriteTool, resolveTargetPath, runShell } from '../src/runtime/tools.js'
import { normalizePathForTarget, targetPlatformForNode } from '../src/runtime/target-platform.js'
import { NodeManager } from '../src/runtime/node-manager.js'
import { testRegistryOf } from '@helmx/envfabric/testing'
import {
  makeMockToolApi as makeApi,
  makeRecordingFileEnv as makeSharedRecordingFileEnv,
  makeTestToolDeps,
} from './helpers/runtime-fixture.js'

let rootDir: string
beforeAll(() => { rootDir = mkdtempSync(join(tmpdir(), 'helmx-target-platform-')) })
afterAll(() => { rmSync(rootDir, { recursive: true, force: true }) })

function makeRecordingShellEnv() {
  const execCalls: Array<{ command: string | readonly string[]; cwd?: string }> = []
  return {
    execCalls,
    env: {
      id: 'remote:rec-node',
      async exec(command: string | readonly string[], options: { cwd?: string } | undefined, _ctx: Context) {
        execCalls.push({ command, cwd: options?.cwd })
        return { ok: true as const, value: { exitCode: 0 } }
      },
    },
  }
}

const makeRecordingFileEnv = (files: Map<string, string>) => makeSharedRecordingFileEnv({ files, missingFileInfoAsNotFound: true })

function makePlatformFabric(opts: { platform?: string; hubPlatform?: string; online?: boolean; env?: unknown }): ExecutionTargetPort {
  const online = opts.online ?? true
  return {
    hubPlatform: () => opts.hubPlatform ?? process.platform,
    envFor: () => opts.env as never,
    envForTarget: () => opts.env as never,
    isOnline: () => online,
    waitForOnline: () => Promise.resolve(online),
    getNodeHubUrl: () => undefined,
    nodePlatformOf: (nodeId: string) => (nodeId === 'local' ? process.platform : opts.platform),
    openTunnel: () => { throw new Error('unused') },
    inspectPathUsage: () => { throw new Error('unused') },
    evictConversation: () => undefined,
  } as never
}

const makeDeps = (sub: string, envFabric?: ExecutionTargetPort, nodeIdOf?: (id: number) => string) =>
  makeTestToolDeps(join(rootDir, sub), { envFabric, nodeIdOf })

describe('targetPlatformForNode & resolveTargetPath', () => {
  it('selects local/injected/remote platforms and refuses to guess when unknown', () => {
    const local = targetPlatformForNode(undefined, 'local')
    assert.ok(local.known && local.platform === (process.platform === 'win32' ? 'win32' : 'posix') && local.reported === process.platform)
    const injected = targetPlatformForNode({ hubPlatform: () => 'linux' }, 'local')
    assert.ok(injected.known && injected.platform === 'posix' && injected.reported === 'linux')

    for (const [reported, expected] of [['win32', 'win32'], ['linux', 'posix'], ['darwin', 'posix']] as const) {
      const info = targetPlatformForNode({ nodePlatformOf: () => reported }, 'n1')
      assert.ok(info.known && info.platform === expected)
    }
    for (const source of [undefined, { nodePlatformOf: () => undefined }, { nodePlatformOf: () => '' }, {}]) {
      const info = targetPlatformForNode(source as never, 'n1')
      assert.ok(!info.known)
      assert.match(info.reason, /refusing to guess or fall back/)
    }
    const n = normalizePathForTarget('/mnt/d/proj', { known: false, reason: 'unknown' })
    assert.ok(n.ok && n.path === '/mnt/d/proj')
  })

  it('resolveTargetPath handles win32 POSIX-views, rejections, and shape-based unknown platform', () => {
    for (const [input, base, plat, expected] of [
      ['src\\main.ts', '/mnt/d/proj', 'win32', 'D:\\proj\\src\\main.ts'],
      ['..\\secret.txt', '/d/proj', 'win32', 'D:\\secret.txt'],
      ['/mnt/c/x/y.txt', 'D:\\proj', 'win32', 'C:\\x\\y.txt'],
      ['/e/z.txt', 'D:\\proj', 'win32', 'E:\\z.txt'],
      ['note.md', 'C:\\workspace', undefined, 'C:\\workspace\\note.md'],
      ['note.md', '/mnt/d/proj', undefined, '/mnt/d/proj/note.md'],
    ] as const) {
      const r = resolveTargetPath(input, base, plat)
      assert.ok(r.ok && r.abs === expected, `${input} @ ${base}`)
    }
    const home = resolveTargetPath('/home/u/f.txt', 'D:\\proj', 'win32')
    assert.ok(!home.ok && /\/home\/u\/f\.txt/.test(home.reason))
    assert.ok(!resolveTargetPath('/mnt/cd/rom', 'D:\\proj', 'win32').ok)
    assert.ok(!resolveTargetPath('C:relative\\f.txt', 'D:\\proj', 'win32').ok)
  })
})

describe('runShell & file tools: platform-aware path normalization and parity', () => {
  it.each([
    { name: 'win32 /mnt/d', sub: 'rs1', fabric: { platform: 'win32' }, nodeId: 'win-node', cwd: '/mnt/d/proj', ok: true, expectedCwd: 'D:\\proj' },
    { name: 'win32 /d', sub: 'rs2', fabric: { platform: 'win32' }, nodeId: 'win-node', cwd: '/d/proj', ok: true, expectedCwd: 'D:\\proj' },
    { name: 'win32 /home invalid', sub: 'rs3', fabric: { platform: 'win32' }, nodeId: 'win-node', cwd: '/home/user/x', ok: false, errPattern: /invalid_path[\s\S]*\/home\/user\/x/ },
    { name: 'remote posix /mnt/d', sub: 'rs4', fabric: { platform: 'linux' }, nodeId: 'posix-node', cwd: '/mnt/d/proj', ok: true, expectedCwd: '/mnt/d/proj' },
    { name: 'remote unknown', sub: 'rs5', fabric: { platform: undefined }, nodeId: 'mystery-node', cwd: '/mnt/d/proj', ok: true, expectedCwd: '/mnt/d/proj' },
    { name: 'remote offline', sub: 'rs6', fabric: { platform: undefined, online: false }, nodeId: 'off-node', cwd: '/mnt/d/proj', ok: false, errPattern: /node_offline/ },
  ])('runShell: $name', async ({ sub, fabric, nodeId, cwd, ok, expectedCwd, errPattern }) => {
    const shell = makeRecordingShellEnv()
    const deps = await makeDeps(sub, makePlatformFabric({ ...fabric, env: shell.env }))
    const res = await runShell(deps, 'pwd', { nodeId, cwd })
    assert.equal(res.ok, ok)
    if (ok) assert.deepEqual(shell.execCalls.map((c) => c.cwd), [expectedCwd])
    else {
      assert.match(res.output, errPattern!)
      assert.equal(shell.execCalls.length, 0)
    }
  })

  it('runShell local POSIX passes cwd unchanged; read/write/edit share normalization parity with bash', async () => {
    const localShell = makeRecordingShellEnv()
    const localDeps = await makeDeps('rs7', makePlatformFabric({ hubPlatform: 'linux', env: localShell.env }))
    const dir = join(rootDir, 'rs7-local')
    assert.equal((await runShell(localDeps, 'pwd', { cwd: dir })).ok, true)
    assert.deepEqual(localShell.execCalls.map((c) => c.cwd), [dir])

    // Read + bash parity + write + edit on win32 target
    const files = new Map<string, string>([['D:\\proj\\note.md', '# win'], ['D:\\other\\abs.md', '# abs'], ['D:\\proj\\config.ts', 'timeout = 1000']])
    const rec = makeRecordingFileEnv(files)
    const shell = makeRecordingShellEnv()
    const deps = await makeDeps('rw-win', makePlatformFabric({ platform: 'win32', env: { ...rec.env, exec: shell.env.exec } }), () => 'win-node')

    assert.equal((await runShell(deps, 'pwd', { nodeId: 'win-node', cwd: '/mnt/d/proj', conversationId: 1 })).ok, true)
    assert.deepEqual(shell.execCalls.map((c) => c.cwd), ['D:\\proj'])
    const readTool = createReadTool(deps)
    assert.equal(!!(await readTool.execute({ path: 'note.md' }, makeApi('/mnt/d/proj'), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(!!(await readTool.execute({ path: '/mnt/d/other/abs.md' }, makeApi('/mnt/d/proj'), BACKGROUND_CONTEXT)).isError, false)
    assert.ok(rec.calls.some((c) => c.method === 'openBinaryReader' && c.path === 'D:\\proj\\note.md' && c.path.startsWith(`${shell.execCalls[0]!.cwd}\\`)))
    assert.ok(rec.calls.some((c) => c.method === 'openBinaryReader' && c.path === 'D:\\other\\abs.md'))

    assert.equal(!!(await createWriteTool(deps).execute({ path: 'src\\new-file.ts', content: 'export {}' }, makeApi('/mnt/d/proj'), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(files.get('D:\\proj\\src\\new-file.ts'), 'export {}')
    assert.ok(rec.calls.some((c) => c.method === 'createDir' && c.path === 'D:\\proj\\src'))
    assert.equal(!!(await createEditTool(deps).execute({ path: 'config.ts', oldText: '1000', newText: '2000' }, makeApi('/mnt/d/proj'), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(files.get('D:\\proj\\config.ts'), 'timeout = 2000')

    // /home rejections across read/write/edit make zero remote calls
    const beforeCalls = rec.calls.length
    for (const res of [
      await readTool.execute({ path: 'file.txt' }, makeApi('/home/user/proj'), BACKGROUND_CONTEXT),
      await readTool.execute({ path: '/home/user/secret.txt' }, makeApi('/mnt/d/proj'), BACKGROUND_CONTEXT),
      await createWriteTool(deps).execute({ path: '/home/user/out.txt', content: 'x' }, makeApi('/mnt/d/proj'), BACKGROUND_CONTEXT),
      await createEditTool(deps).execute({ path: '/home/user/out.txt', oldText: 'a', newText: 'b' }, makeApi('/mnt/d/proj'), BACKGROUND_CONTEXT),
    ]) {
      assert.equal(res.isError, true)
      assert.match((res.output as Array<{ text: string }>)[0]!.text, /invalid_path/)
    }
    assert.equal(rec.calls.length, beforeCalls)

    // Remote POSIX preserves /mnt/d verbatim; unknown remote uses path shape
    const posixRec = makeRecordingFileEnv(new Map([['/mnt/d/proj/note.md', '# posix']]))
    const posixDeps = await makeDeps('rw-posix', makePlatformFabric({ platform: 'linux', env: posixRec.env }), () => 'posix-node')
    assert.equal(!!(await createReadTool(posixDeps).execute({ path: 'note.md' }, makeApi('/mnt/d/proj'), BACKGROUND_CONTEXT)).isError, false)
    assert.ok(posixRec.calls.some((c) => c.method === 'openBinaryReader' && c.path === '/mnt/d/proj/note.md'))

    const unkRec = makeRecordingFileEnv(new Map([['C:\\workspace\\note.md', '# shape']]))
    const unkDeps = await makeDeps('rw-unk', makePlatformFabric({ platform: undefined, env: unkRec.env }), () => 'mystery-node')
    assert.equal(!!(await createReadTool(unkDeps).execute({ path: 'note.md' }, makeApi('C:\\workspace'), BACKGROUND_CONTEXT)).isError, false)
    assert.ok(unkRec.calls.some((c) => c.method === 'openBinaryReader' && c.path === 'C:\\workspace\\note.md'))
  })
})

describe('NodeManager.resolveExecTarget & live WS EnvFabric.nodePlatformOf', () => {
  const makeManager = (fabric: ExecutionTargetPort, convOf: () => { cwd: string; nodeId?: string } = () => ({ cwd: '/conv/cwd' })) =>
    new NodeManager({
      dataDir: join(rootDir, 'nm'), envFabric: fabric, nodeControl: {} as never, nodeCredentials: {} as never,
      toolDeps: { defaultCwd: '/hub/cwd' } as never, events: { publish: () => undefined } as never, nodeUpgradeTimeoutMs: 5_000, convOf,
    })

  it('resolveExecTarget normalizes win32/conv-inherited paths, rejects bare POSIX/offline, and passes through posix/unknown/local', () => {
    assert.deepEqual(makeManager(makePlatformFabric({ platform: 'win32' })).resolveExecTarget({ nodeId: 'win-node', cwd: '/mnt/d/proj' }), { nodeId: 'win-node', cwd: 'D:\\proj' })
    assert.deepEqual(makeManager(makePlatformFabric({ platform: 'win32' }), () => ({ cwd: '/mnt/c/conv', nodeId: 'win-node' })).resolveExecTarget({ conversationId: 7, command: 'pwd' } as never), { nodeId: 'win-node', cwd: 'C:\\conv' })
    assert.deepEqual(makeManager(makePlatformFabric({ platform: undefined })).resolveExecTarget({ nodeId: 'mystery-node', cwd: '/mnt/d/proj' }), { nodeId: 'mystery-node', cwd: '/mnt/d/proj' })
    assert.deepEqual(makeManager(makePlatformFabric({ platform: 'linux' })).resolveExecTarget({ nodeId: 'posix-node', cwd: '/mnt/d/proj' }), { nodeId: 'posix-node', cwd: '/mnt/d/proj' })
    assert.deepEqual(makeManager(makePlatformFabric({ hubPlatform: 'linux' })).resolveExecTarget({}), { nodeId: 'local', cwd: '/hub/cwd' })

    assert.throws(
      () => makeManager(makePlatformFabric({ platform: 'win32' })).resolveExecTarget({ nodeId: 'win-node', cwd: '/home/user/x' }),
      (e: unknown) => {
        assert.ok(e instanceof HelmxError && e.code === 'validation_error' && e.status === 400 && /\/home\/user\/x/.test(e.message))
        const details = e.details as { cwd?: string; pathCode?: string }
        assert.equal(details.cwd, '/home/user/x')
        assert.equal(details.pathCode, 'invalid_path')
        return true
      },
    )
    assert.throws(
      () => makeManager(makePlatformFabric({ platform: undefined, online: false })).resolveExecTarget({ nodeId: 'off-node', cwd: '/mnt/d/proj' }),
      (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
    )
  })

  it('EnvFabric.nodePlatformOf reflects live WS registration and clears on disconnect', async () => {
    const TOKEN = 'fake:secret'
    const fabric = createEnvFabric({ authenticate: (_id, tok) => tok === TOKEN, heartbeatIntervalMs: 60_000, heartbeatTimeoutMs: 60_000 })
    const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const gateway = attachNodeWsGateway(server, { registry: testRegistryOf(fabric) })

    const registerFakeNode = async (input: NodeRegisterInput): Promise<WebSocket> => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/node?nodeId=${input.nodeId}`)
      await new Promise<void>((resolve) => ws.once('open', () => resolve()))
      const rpc = createBirpc<{ register(i: NodeRegisterInput): Promise<NodeRegisterResult> }, HubConnectionLocal>(
        { onEnvExecOutput: () => undefined, onEnvWatchEvent: () => undefined },
        {
          post: (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(d)) },
          on: (cb) => { ws.on('message', (raw) => { try { cb(JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')) as never) } catch { /* noop */ } }) },
          serialize: (d) => d, deserialize: (d) => d as never, timeout: 10_000,
        },
      )
      assert.equal((await rpc.register(input)).ok, true)
      return ws
    }

    try {
      const winWs = await registerFakeNode({ nodeId: 'fake-win', token: TOKEN, hostname: 'h1', platform: 'win32' })
      const posixWs = await registerFakeNode({ nodeId: 'fake-posix', token: TOKEN, hostname: 'h2', platform: 'linux' })
      try {
        assert.equal(fabric.execution.nodePlatformOf('fake-win'), 'win32')
        assert.equal(fabric.execution.nodePlatformOf('fake-posix'), 'linux')
        assert.equal(fabric.execution.nodePlatformOf('local'), process.platform)
        assert.equal(fabric.execution.nodePlatformOf('never-registered'), undefined)
        const win = targetPlatformForNode(fabric.execution, 'fake-win')
        const posix = targetPlatformForNode(fabric.execution, 'fake-posix')
        assert.ok(win.known && win.platform === 'win32')
        assert.ok(posix.known && posix.platform === 'posix')
      } finally {
        winWs.close()
        posixWs.close()
      }
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(fabric.execution.isOnline('fake-win'), false)
      assert.equal(fabric.execution.nodePlatformOf('fake-win'), undefined)
      assert.ok(!targetPlatformForNode(fabric.execution, 'fake-win').known)
    } finally {
      await gateway.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await fabric.dispose()
    }
  })
})
