import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from '@earendil-works/chord/context'
import { FileError, type FileChange } from '@earendil-works/pi-durable/env'
import { deferred } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import type { EnvWatchOpen, NodeEnvRpcFunctions } from '@helmx/protocol'
import { RemoteExecutionEnv } from '../src/remote-env.js'
import { connectRawBirpcNode, startFabricHub, startRealDaemon } from './helpers/envfabric-fixtures.js'

const target = [{ path: '.', recursive: true, exclude: { hidden: true, names: ['ignored'] } }]

test('local and real daemon report filesystem changes, stop and disconnect', async t => {
  const cwd = useTempDir(t, 'helmx-watch-')
  const hub = await startFabricHub({ t, authenticate: (id, token) => id === 'watcher' && token === 'watcher:secret' })
  const daemon = await startRealDaemon(t, hub.baseUrl, 'watcher')
  assert.equal(hub.registry.get('watcher')?.capabilities?.envWatch, true)
  for (const id of ['local', 'watcher']) {
    const env = hub.fabric.execution.envFor(id, cwd)
    const changed = deferred<void>()
    const failed = deferred<FileError>()
    const file = path.join(cwd, `${id}.txt`)
    const watch = await env.watch(target, event => {
      if (event.kind === 'paths' && event.paths.includes(file)) changed.resolve()
      if (event.kind === 'failed') failed.resolve(event.error)
    }, ctx)
    assert.ok(watch.ok, watch.ok ? '' : watch.error.message)
    assert.ok(['native', 'polling'].includes(watch.value.mode))
    await writeFile(file, 'hello')
    await changed.promise
    if (id !== 'local') {
      await daemon.close()
      assert.equal((await failed.promise).code, 'unknown')
    }
    await Promise.all([watch.value.stop(ctx), watch.value.stop(ctx)])
    await env.cleanup(ctx)
  }
})

test('birpc queues early changes, collapses overflow, validates events and isolates generations', async t => {
  const hub = await startFabricHub({ t, authenticate: () => true })
  const env = hub.fabric.execution.envFor('peer', '/repo')
  const changes: FileChange[] = []
  const stops: string[] = []
  let mode = 'polling'
  let count = 2
  let id = ''
  const connect = () => connectRawBirpcNode(t, hub.wsUrl, {
    nodeId: 'peer', capabilities: { upgrades: true, envWatch: true }, handlers: {
      envWatchOpen({ watchId }: EnvWatchOpen) {
        id = watchId
        for (let i = 0; i < count; i++) {
          void peer.rpc.onEnvWatchEvent.asEvent({ watchId, change: { kind: 'paths', paths: [`/repo/${i}`] } })
        }
        return { ok: true, value: { mode } }
      },
      envWatchStop({ watchId }: { watchId: string }) {
        stops.push(watchId)
        return { ok: true, value: null }
      },
    },
  })
  const legacy = await connectRawBirpcNode(t, hub.wsUrl, { nodeId: 'peer', capabilities: { upgrades: true } })
  const unsupported = await env.watch(target, () => undefined, ctx)
  assert.ok(!unsupported.ok && unsupported.error.code === 'not_supported')
  assert.equal(legacy.receivedFrames.some(frame => (frame as { m?: string }).m === 'envWatchOpen'), false)
  let peer = await connect()
  const controller = new AbortController()
  const buffered = await env.watch(target, event => changes.push(event), withAbortSignal(controller.signal, ctx))
  assert.ok(buffered.ok)
  assert.deepEqual(changes, [
    { kind: 'paths', paths: ['/repo/0'] },
    { kind: 'paths', paths: ['/repo/1'] },
  ])
  const oldId = id
  controller.abort()
  await Promise.all([buffered.value.stop(ctx), buffered.value.stop(ctx)])
  assert.deepEqual(stops.splice(0), [oldId])
  changes.length = 0
  count = 130
  const watch = await env.watch(target, change => changes.push(change), ctx)
  assert.ok(watch.ok)
  assert.equal(watch.value.mode, 'polling')
  assert.deepEqual(changes, [{ kind: 'overflow' }])
  peer = await connect()
  assert.equal(changes[1]?.kind, 'failed')
  await watch.value.stop(ctx)
  assert.deepEqual(stops, [])
  const terminal = deferred<FileChange>()
  const second = await env.watch(target, change => { if (change.kind === 'failed') terminal.resolve(change) }, ctx)
  assert.ok(second.ok)
  void peer.rpc.onEnvWatchEvent.asEvent({ watchId: id, change: { kind: 'paths', paths: [123] } } as never)
  const failure = await terminal.promise
  assert.ok(failure.kind === 'failed' && failure.error instanceof FileError && failure.error.code === 'invalid')
  await second.value.stop(ctx)
  assert.deepEqual(stops, [id])
  mode = 'bogus'
  const malformed = await env.watch(target, event => changes.push(event), ctx)
  assert.equal(changes.length, 2)
  assert.ok(!malformed.ok && malformed.error.code === 'invalid')
  await env.cleanup(ctx)
  assert.equal(stops.length, 2)
})

for (const action of ['timeout', 'cancel', 'cleanup'] as const) {
  test(`pending watch ${action} stops exactly once and suppresses late events`, async () => {
    const started = deferred<void>()
    const controller = new AbortController()
    const events: FileChange[] = []
    let send!: () => void
    let stops = 0
    const rpc = {
      envWatchOpen: () => { started.resolve(); return new Promise(() => {}) },
      envWatchStop: () => { stops++; return Promise.resolve({ ok: true, value: null }) },
    } as unknown as NodeEnvRpcFunctions
    const env = new RemoteExecutionEnv({
      getNodeEnvRpc: () => rpc,
      subscribeWatch(_node, _rpc, watchId, sink) {
        send = () => sink({ watchId, change: { kind: 'overflow' } })
        return () => undefined
      },
    }, { nodeId: 'peer', cwd: '/repo', rpcWaitTimeoutMs: 50 })
    const opening = env.watch(target, event => events.push(event), withAbortSignal(controller.signal, ctx))
    await started.promise
    if (action === 'cancel') controller.abort()
    if (action === 'cleanup') await env.cleanup(ctx)
    const result = await opening
    assert.ok(!result.ok && result.error.code === (action === 'timeout' ? 'unknown' : 'aborted'))
    send()
    await env.cleanup(ctx)
    assert.deepEqual(events, [])
    assert.equal(stops, 1)
  })
}
