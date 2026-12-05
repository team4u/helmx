/**
 * Kernel-side tests for Mechanism 1 (`openPipeProcess` plugin host wiring + `hasBlockingPipes` in `describeNodeBusy`):
 * - `PluginHost` `ctx.host.openPipeProcess`:
 *   - Unwired host throws `501 node_capability_unsupported`;
 *   - Non-detachable pipe is tracked in `liveTasks` (hard-blocking disable with `409 plugin_has_live_tasks`)
 *     until `exited` settles;
 *   - `detachable: true` pipe releases `liveTasks` after handshake (allowing `disable` / `disable --force`
 *     to enter `stop()`) while STILL registering `hostReleases` so disable closes any unclosed pipe;
 * - `KernelRuntime.describeNodeBusy(nodeId)` reports busy when `nodeControl.hasBlockingPipes(nodeId)` is true
 *   and returns `undefined` when only `detachable: true` pipes exist.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import {
  HelmxError,
  type OpenPipeProcessInput,
  type PipeProcessExit,
  type PipeProcessHandle,
} from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import { testRegistryOf } from '@helmx/envfabric/testing'
import { PluginHost, type PluginDocStore, type PluginHostBackend } from '../src/plugins/index.js'
import { makeTempDir } from '@helmx/test-kit/node'
import { deferred } from '@helmx/test-kit'
import { createPlatform } from '@helmx/platform'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { KernelRuntime } from '../src/runtime/runtime.js'
import type { EventEmitter } from 'node:events'

function createMemoryPluginDocStore(): PluginDocStore {
  const data = new Map<string, string>()
  return {
    get: <T>(key: string, initial: T): T => {
      const raw = data.get(key)
      return raw === undefined ? initial : (JSON.parse(raw) as T)
    },
    set: <T>(key: string, value: T): void => {
      data.set(key, JSON.stringify(value))
    },
    setJson: (key: string, valueJson: string): void => {
      data.set(key, valueJson)
    },
    deletePlugin: (pluginId: string): void => {
      for (const k of [...data.keys()]) {
        if (k.startsWith(`${pluginId}:`)) data.delete(k)
      }
    },
    flush: async () => undefined,
  }
}

function makeFakePipeHandle(pipeId: string): {
  handle: PipeProcessHandle
  resolveExit: (exit: PipeProcessExit) => void
  closedCount: () => number
} {
  const exitDef = deferred<PipeProcessExit>()
  let closed = 0
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const handle: PipeProcessHandle = {
    pipeId,
    stdin,
    stdout,
    stderr,
    exited: exitDef.promise,
    kill: () => undefined,
    close: () => {
      closed += 1
      exitDef.resolve({ exitCode: null, signal: 'SIGTERM' })
    },
  }
  return { handle, resolveExit: exitDef.resolve, closedCount: () => closed }
}

function makeMinimalBackend(openPipeProcess?: PluginHostBackend['openPipeProcess']): PluginHostBackend {
  const nope = (): never => {
    throw new Error('unused in test')
  }
  return {
    isClosing: () => false,
    redact: (t) => t,
    completeText: nope,
    refreshModels: nope,
    onEvent: () => () => undefined,
    emitEvent: () => undefined,
    dispatchTrigger: nope,
    deliverAgentReport: nope,
    submitInputGuarded: nope,
    createConversation: nope,
    forkConversation: nope,
    listConversations: () => [],
    getConversation: nope,
    getConversationDetail: nope,
    getConversationSubmission: nope,
    updateConversation: nope,
    updateConversationGuarded: nope,
    setConversationRuntimeModel: nope,
    abortConversationGuarded: nope,
    deleteConversationGuarded: nope,
    resetConversationGuarded: nope,
    compactConversationGuarded: nope,
    getConversationOwnership: () => 'helmx',
    manageConversation: () => () => undefined,
    markConversationOwnership: () => undefined,
    createAsk: nope,
    cancelAsk: nope,
    spawnAgent: nope,
    runGate: nope,
    execEnv: nope,
    resolveSpawnTarget: nope,
    listActiveSpawnExecutions: () => [],
    profiles: { list: nope, get: nope, getSystem: nope, save: nope, directory: nope },
    skills: { list: nope, readFile: nope, ensureSkill: nope },
    secrets: { get: nope, set: nope, delete: nope, addRedaction: () => () => undefined },
    listArtifacts: nope,
    createArtifact: nope,
    readArtifact: nope,
    executionEnv: nope,
    withFileLock: async (_p, fn) => fn(),
    atomicWriteFile: nope,
    inspectNodePathUsage: nope,
    ...(openPipeProcess !== undefined ? { openPipeProcess } : {}),
  }
}

test('PluginHost ctx.host.openPipeProcess: unwired 501, blocking liveTasks vs detachable hostReleases', { timeout: 60_000 }, async () => {
  const dir = await makeTempDir('helmx-kernel-pipe-host-')
  try {
    // 1. Unwired host throws 501 node_capability_unsupported
    const unwiredHost = new PluginHost({
      dataDir: dir,
      docs: createMemoryPluginDocStore(),
      host: makeMinimalBackend(undefined),
    })
    let unwiredOpen!: (nodeId: string, input: OpenPipeProcessInput) => Promise<PipeProcessHandle>
    await unwiredHost.register({
      id: 'test:unwired',
      definePlugin(ctx) {
        unwiredOpen = (nodeId, input) => ctx.host.openPipeProcess(nodeId, input)
      },
    })
    await assert.rejects(
      async () => unwiredOpen('local', { command: 'echo', cwd: dir }),
      (err: unknown) =>
        err instanceof HelmxError && err.code === 'node_capability_unsupported' && err.status === 501,
    )
    await unwiredHost.dispose()

    // 2. Wired host: blocking pipe holds liveTasks; detachable pipe releases liveTasks after handshake & closes on disable
    const fakeBlocking = makeFakePipeHandle('p-blk')
    const fakeDetachable = makeFakePipeHandle('p-det')
    const wiredHost = new PluginHost({
      dataDir: dir,
      docs: createMemoryPluginDocStore(),
      host: makeMinimalBackend(async (_nodeId, input) =>
        input.detachable ? fakeDetachable.handle : fakeBlocking.handle,
      ),
    })
    let wiredOpen!: (nodeId: string, input: OpenPipeProcessInput) => Promise<PipeProcessHandle>
    await wiredHost.register({
      id: 'test:wired',
      definePlugin(ctx) {
        wiredOpen = (nodeId, input) => ctx.host.openPipeProcess(nodeId, input)
      },
    })

    // Non-detachable pipe blocks disable with 409 plugin_has_live_tasks
    const blk = await wiredOpen('local', { command: 'sleep', cwd: dir, detachable: false })
    assert.equal(blk.pipeId, 'p-blk')
    await assert.rejects(
      wiredHost.disable('test:wired', { force: true }),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_has_live_tasks' && err.status === 409,
    )
    fakeBlocking.resolveExit({ exitCode: 0, signal: null })
    await blk.exited
    // Wait a microtask for `.finally` cleanup
    await Promise.resolve()

    // Detachable pipe does NOT block disable, and hostReleases still closes it on disable!
    const det = await wiredOpen('local', { command: 'tmux', cwd: dir, detachable: true })
    assert.equal(det.pipeId, 'p-det')
    await wiredHost.disable('test:wired')
    assert.equal(fakeDetachable.closedCount(), 1, 'disable must close leaked detachable pipes via hostReleases')
    await wiredHost.dispose()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('KernelRuntime.describeNodeBusy checks hasBlockingPipes (blocks on blocking pipe, ignores detachable pipe)', { timeout: 60_000 }, async () => {
  const dir = await makeTempDir('helmx-kernel-pipe-busy-')
  let fabricRef: ReturnType<typeof createEnvFabric> | undefined
  const models = createModels()
  const faux = fauxProvider()
  models.setProvider(faux.provider)
  const runtime = await KernelRuntime.open({
    dataDir: dir,
    cwd: dir,
    model: 'faux/faux-1',
    models: models as never,
    platform: createPlatform,
    execution: (opts) => {
      fabricRef = createEnvFabric(opts)
      return fabricRef
    },
  })

  try {
    assert.ok(fabricRef !== undefined)
    const registry = testRegistryOf(fabricRef)
    const { EventEmitter: EE } = await import('node:events')
    const socket = Object.assign(new EE(), {
      OPEN: 1,
      CLOSED: 3,
      readyState: 1,
      close(this: { readyState: number } & EventEmitter) {
        this.readyState = 3
        this.emit('close')
      },
    })
    const issued = await runtime.nodes.issueNodeToken('busy-node')
    let pipeId = ''
    const outcome = await registry.register(
      socket as unknown as import('ws').WebSocket,
      {
        nodeId: 'busy-node',
        token: issued.token,
        hostname: 'h',
        platform: 'linux',
        capabilities: { upgrades: true, pipeProcess: true },
      },
      () =>
        ({
          $close() {},
          nodePipeOpen: async (input: { pipeId: string }) => {
            pipeId = input.pipeId
            return { ok: true, value: null }
          },
        }) as never,
    )
    assert.equal(outcome.accepted, true)

    assert.equal(runtime.describeNodeBusy('busy-node'), undefined)

    // Detachable pipe -> NOT busy
    const detPromise = fabricRef.execution.openPipeProcess('busy-node', {
      command: 'tmux',
      cwd: dir,
      detachable: true,
    })
    await Promise.resolve()
    const detStream = new PassThrough()
    registry.grantPipe(pipeId, detStream)
    const detHandle = await detPromise
    assert.equal(runtime.describeNodeBusy('busy-node'), undefined, 'detachable pipe must not mark node busy')

    // Blocking pipe -> busy!
    const blkPromise = fabricRef.execution.openPipeProcess('busy-node', {
      command: 'cat',
      cwd: dir,
      detachable: false,
    })
    await Promise.resolve()
    const blkStream = new PassThrough()
    registry.grantPipe(pipeId, blkStream)
    const blkHandle = await blkPromise
    const busyReason = runtime.describeNodeBusy('busy-node')
    assert.ok(typeof busyReason === 'string' && /pipe/i.test(busyReason), `expected pipe busy reason, got ${String(busyReason)}`)

    // Close blocking pipe -> no longer busy
    blkStream.destroy()
    await blkHandle.exited.catch(() => undefined)
    assert.equal(runtime.describeNodeBusy('busy-node'), undefined)

    detStream.destroy()
    await detHandle.exited.catch(() => undefined)
    socket.close()
  } finally {
    await runtime.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
