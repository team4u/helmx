import { test } from 'vitest'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { HelmxError, type OpenPipeProcessInput, type PipeProcessExit, type PipeProcessHandle } from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import { testRegistryOf } from '@helmx/envfabric/testing'
import { PluginHost } from '../src/plugins/index.js'
import { deferred } from '@helmx/test-kit'
import { createPluginHostBackendFixture, MemoryDocStore, useTempDir } from './helpers.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

function makeFakePipeHandle(pipeId: string) {
  const exitDef = deferred<PipeProcessExit>()
  let closed = 0
  const handle: PipeProcessHandle = {
    pipeId,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exited: exitDef.promise,
    kill: () => undefined,
    close: () => { closed += 1; exitDef.resolve({ exitCode: null, signal: 'SIGTERM' }) },
  }
  return { handle, resolveExit: exitDef.resolve, closedCount: () => closed }
}

test('PluginHost ctx.host.openPipeProcess: unwired 501, blocking liveTasks vs detachable hostReleases', async (t) => {
  const dir = useTempDir(t, 'helmx-kernel-pipe-host-')

  // 1. Unwired host throws 501 node_capability_unsupported
  const unwiredHost = new PluginHost({ dataDir: dir, docs: new MemoryDocStore(), host: Object.assign(createPluginHostBackendFixture(), { emitEvent: () => undefined }) })
  t.onTestFinished(() => unwiredHost.dispose())
  let unwiredOpen!: (nodeId: string, input: OpenPipeProcessInput) => Promise<PipeProcessHandle>
  await unwiredHost.register(makeTestPlugin('test:unwired', (ctx) => { unwiredOpen = (nodeId, input) => ctx.host.openPipeProcess(nodeId, input) }))
  await assert.rejects(
    async () => unwiredOpen('local', { command: 'echo', cwd: dir }),
    (err: unknown) => err instanceof HelmxError && err.code === 'node_capability_unsupported' && err.status === 501,
  )

  // 2. Wired host: blocking pipe holds liveTasks; detachable releases after handshake & closes on disable
  const fakeBlocking = makeFakePipeHandle('p-blk')
  const fakeDetachable = makeFakePipeHandle('p-det')
  const wiredHost = new PluginHost({
    dataDir: dir,
    docs: new MemoryDocStore(),
    host: Object.assign(createPluginHostBackendFixture(), {
      emitEvent: () => undefined,
      openPipeProcess: async (_nodeId: string, input: OpenPipeProcessInput) => (input.detachable ? fakeDetachable.handle : fakeBlocking.handle),
    }),
  })
  t.onTestFinished(() => wiredHost.dispose())
  let wiredOpen!: (nodeId: string, input: OpenPipeProcessInput) => Promise<PipeProcessHandle>
  await wiredHost.register(makeTestPlugin('test:wired', (ctx) => { wiredOpen = (nodeId, input) => ctx.host.openPipeProcess(nodeId, input) }))

  const blk = await wiredOpen('local', { command: 'sleep', cwd: dir, detachable: false })
  assert.equal(blk.pipeId, 'p-blk')
  await assert.rejects(
    wiredHost.disable('test:wired', { force: true }),
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_has_live_tasks' && err.status === 409,
  )
  fakeBlocking.resolveExit({ exitCode: 0, signal: null })
  await blk.exited
  await Promise.resolve()

  const det = await wiredOpen('local', { command: 'tmux', cwd: dir, detachable: true })
  assert.equal(det.pipeId, 'p-det')
  await wiredHost.disable('test:wired')
  assert.equal(fakeDetachable.closedCount(), 1)
})

test('KernelRuntime.describeNodeBusy checks hasBlockingPipes (blocks on blocking pipe, ignores detachable pipe)', async (t) => {
  let fabricRef: ReturnType<typeof createEnvFabric> | undefined
  const runtime = await openTestRuntime(t, {
    prefix: 'helmx-kernel-pipe-busy-',
    execution: (opts) => (fabricRef = createEnvFabric(opts)),
  })
  assert.ok(fabricRef)
  const registry = testRegistryOf(fabricRef)
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1, CLOSED: 3, readyState: 1,
    close(this: { readyState: number } & EventEmitter) { this.readyState = 3; this.emit('close') },
  })
  t.onTestFinished(() => socket.close())

  const issued = await runtime.nodes.issueNodeToken('busy-node')
  let pipeId = ''
  const outcome = await registry.register(
    socket as unknown as import('ws').WebSocket,
    { nodeId: 'busy-node', token: issued.token, hostname: 'h', platform: 'linux', capabilities: { upgrades: true, pipeProcess: true } },
    () => ({ $close() {}, nodePipeOpen: async (input: { pipeId: string }) => { pipeId = input.pipeId; return { ok: true, value: null } } }) as never,
  )
  assert.equal(outcome.accepted, true)
  assert.equal(runtime.describeNodeBusy('busy-node'), undefined)

  const openPipe = async (command: string, detachable: boolean) => {
    const p = fabricRef!.execution.openPipeProcess('busy-node', { command, cwd: runtime.dataDir, detachable })
    await Promise.resolve()
    const stream = new PassThrough()
    registry.grantPipe(pipeId, stream)
    return { stream, handle: await p }
  }

  const det = await openPipe('tmux', true)
  assert.equal(runtime.describeNodeBusy('busy-node'), undefined)

  const blk = await openPipe('cat', false)
  const busyReason = runtime.describeNodeBusy('busy-node')
  assert.ok(typeof busyReason === 'string' && /pipe/i.test(busyReason))

  blk.stream.destroy()
  await blk.handle.exited.catch(() => undefined)
  assert.equal(runtime.describeNodeBusy('busy-node'), undefined)

  det.stream.destroy()
  await det.handle.exited.catch(() => undefined)
})
