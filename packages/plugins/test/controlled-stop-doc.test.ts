/**
 * 受控停止 doc 写入窗口、start 屏障回滚聚合、真实 workflow 受控关停与 flush 持久化契约测试。
 */
import { test, beforeEach, afterEach, vi } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { HelmxError, type PluginDefinition, type PluginDocHandle } from '@helmx/protocol'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createWorkflowPlugin } from '../src/workflow.js'
import {
  MemoryDocStore, MemoryKvStore, MemorySessionDocStore, deferred,
  assertNoUnhandledRejection, assertRejectsCode, cleanupDir,
} from './helpers/plugin-test-env.js'
import { WorkflowPluginBackendStub } from './helpers/workflow-plugin-host-harness.js'

// Stop writes must survive the same JSON round trip as the persisted document.
class JsonDocStore extends MemoryDocStore {
  override set<T>(key: string, value: T) { super.set(key, JSON.parse(JSON.stringify(value))) }
}

let dataDir: string
let backend: WorkflowPluginBackendStub
let docs: JsonDocStore
let sessionDocs: MemorySessionDocStore
let kv: MemoryKvStore

const makeHost = (options: { deferServices?: boolean } = {}) =>
  new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs, sessionDocs, kv,
    ...(options.deferServices !== undefined ? { deferServices: options.deferServices } : {}),
  })

function stopWriterPlugin(id: string, writeKey: string) {
  const firstHandle: { current?: PluginDocHandle<Record<string, unknown>> } = {}
  let firstCycle = true
  const definition: PluginDefinition = {
    id, name: id,
    definePlugin(ctx) {
      const handle = ctx.doc<Record<string, unknown>>('final-state', { phase: 'init' })
      if (firstCycle) { firstHandle.current = handle; firstCycle = false }
      ctx.service({
        id: 'svc', start() {},
        async stop() { await delay(20); handle.set({ phase: 'stopped-final', key: writeKey }) },
      })
    },
  }
  return { definition, firstHandle }
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'helmx-stop-doc-'))
  backend = new WorkflowPluginBackendStub({ initialConversations: [1] })
  docs = new JsonDocStore()
  sessionDocs = new MemorySessionDocStore()
  kv = new MemoryKvStore()
})
afterEach(async () => { if (dataDir) await cleanupDir(dataDir) })

test('受控停止写入窗口：disable/dispose 放行 stop 内写与旧链写；stop 返回后、残留回调与 reenable 旧句柄均被拒', async () => {
  // 1) disable 路径 + stop 后拒绝 + reenable 旧周期句柄拒绝
  const { definition: d1, firstHandle } = stopWriterPlugin('test:stop-writer', 'disable-path')
  const host1 = makeHost()
  await host1.register(d1)
  assert.equal(docs.get('test:stop-writer:final-state', { phase: 'init' }).phase, 'init')
  await host1.disable('test:stop-writer')
  assert.deepEqual(docs.get('test:stop-writer:final-state', { phase: 'missing' }), { phase: 'stopped-final', key: 'disable-path' })
  assert.throws(() => firstHandle.current!.set({ phase: 'after-stop' }), (e: unknown) => e instanceof HelmxError && e.code === 'plugin_context_expired')
  const flushCalls = docs.flushCount
  await assertRejectsCode(() => firstHandle.current!.flush(), 'plugin_context_expired')
  assert.equal(docs.flushCount, flushCalls)
  await host1.enable('test:stop-writer')
  assert.throws(() => firstHandle.current!.set({ phase: 'old-cycle' }), (e: unknown) => e instanceof HelmxError && e.code === 'plugin_context_expired')
  assert.throws(() => firstHandle.current!.get(), (e: unknown) => e instanceof HelmxError && e.code === 'plugin_context_expired')
  await host1.dispose()

  // 2) dispose 路径
  const { definition: d2 } = stopWriterPlugin('test:stop-writer2', 'dispose-path')
  const host2 = makeHost()
  await host2.register(d2)
  await host2.dispose()
  assert.deepEqual(docs.get('test:stop-writer2:final-state', { phase: 'missing' }), { phase: 'stopped-final', key: 'dispose-path' })

  // 3) 窗口关闭后运行期残留回调写入被拒；stop 内 await 的旧链写入放行
  let strayWrite: Promise<void> = Promise.resolve()
  const strayErrors: unknown[] = []
  const chainErrors: unknown[] = []
  const stray = deferred()
  const host3 = makeHost()
  await host3.register({
    id: 'test:stray', name: 'stray',
    definePlugin(ctx) {
      const h = ctx.doc<Record<string, unknown>>('stray', { phase: 'init' })
      ctx.service({
        id: 'svc',
        start() { strayWrite = (async () => { await stray.promise; try { h.set({ phase: 'stray' }) } catch (e) { strayErrors.push(e) } })() },
        async stop() { await delay(20) },
      })
    },
  })
  await host3.register({
    id: 'test:chain', name: 'chain',
    definePlugin(ctx) {
      const h = ctx.doc<Record<string, unknown>>('chain', { phase: 'init' })
      const gate = deferred()
      ctx.service({
        id: 'svc', start() {},
        async stop() {
          const chain = (async () => { await gate.promise; await delay(10); try { h.set({ phase: 'settled-by-old-chain' }) } catch (e) { chainErrors.push(e) } })()
          gate.resolve()
          await chain
        },
      })
    },
  })
  await host3.disable('test:stray')
  stray.resolve()
  await strayWrite
  assert.equal(strayErrors.length, 1)
  assert.ok(strayErrors[0] instanceof HelmxError && strayErrors[0].code === 'plugin_context_expired')
  await host3.disable('test:chain')
  assert.deepEqual(chainErrors, [])
  assert.equal(docs.get('test:chain:chain', { phase: 'missing' }).phase, 'settled-by-old-chain')
  await host3.dispose()
})

test('真实 workflow 受控 dispose：运行中 run 结算为 aborted 并落 KV/detail、重启一致、无 unhandled rejection', async () => {
  await assertNoUnhandledRejection(async () => {
    const host = makeHost()
    let releaseSpawn = () => {}
    backend.spawnAgent = () => new Promise((r) => { releaseSpawn = () => r('late-result') })
    await host.register(createWorkflowPlugin())
    const started = (await host.invokeAction('builtin:workflow', 'run', {
      script: 'export const meta = { name: "dispose-final", description: "d" }\nconst v = await agent("挂起任务")\nreturn v',
    }, { conversationId: 1 })) as { run: { id: string; status: string } }
    assert.equal(started.run.status, 'running')

    releaseSpawn()
    await host.dispose()

    const kvEntry = kv.get('builtin:workflow', 'runs', started.run.id)
    assert.ok(kvEntry)
    const header = JSON.parse(kvEntry.valueJson) as { id?: string; status?: string; phase?: string }
    assert.deepEqual([header.id, header.status, header.phase], [started.run.id, 'aborted', 'settled'])
    const detail = JSON.parse(readFileSync(join(dataDir, 'plugins', 'builtin%3Aworkflow', 'runs', `${started.run.id}.detail.json`), 'utf8')) as { id?: string }
    assert.equal(detail.id, started.run.id)
    assert.equal(sessionDocs.get('builtin:workflow', 'runs', 1), undefined)
    assert.equal(docs.writes.includes('builtin:workflow:run-badges'), false)

    const host2 = makeHost()
    await host2.register(createWorkflowPlugin())
    const restored = ((await host2.invokeAction('builtin:workflow', 'runs', {}, { conversationId: 1 })) as { runs: Array<{ id: string; status: string }> }).runs.find((r) => r.id === started.run.id)
    assert.equal(restored?.status, 'aborted')
    const shard = host2.getPublicSessionDoc('builtin:workflow', 'runs', 1).value as { runs: Array<{ id: string; status: string }> }
    assert.equal(shard.runs.find((r) => r.id === started.run.id)?.status, 'aborted')
    const badges = host2.getPublicDoc('builtin:workflow', 'run-badges').value as { byConversation: Record<string, { count: number }> }
    assert.equal(badges.byConversation['1']?.count, 1)
    await host2.dispose()
  })
})

test('start 屏障回滚聚合：start 失败且先前插件 stop 失败，保留原始 code 并附 rollbackStopErrors 诊断', async () => {
  const host = makeHost({ deferServices: true })
  await host.register({
    id: 'test:first', name: 'first',
    definePlugin(ctx) { ctx.service({ id: 'svc', start() {}, async stop() { await delay(10); throw new HelmxError('stop_boom', 'first 的 stop 故意失败', 500) } }) },
  })
  await host.register({
    id: 'test:second', name: 'second',
    definePlugin(ctx) { ctx.service({ id: 'svc', async start() { throw new HelmxError('start_boom', 'second 的 start 故意失败', 500) }, async stop() {} }) },
  })
  const err = await host.start().then(() => undefined, (e: unknown) => e)
  assert.ok(err instanceof HelmxError && err.code === 'start_boom' && err.status === 500)
  const rollback = (err.details as { rollbackStopErrors?: Array<{ pluginId: string; stopErrors: Array<{ serviceId: string; error: { message: string } }> }> })?.rollbackStopErrors ?? []
  assert.equal(rollback.length, 1)
  assert.deepEqual([rollback[0]!.pluginId, rollback[0]!.stopErrors[0]!.serviceId, rollback[0]!.stopErrors[0]!.error.message], ['test:first', 'svc', 'first 的 stop 故意失败'])
  await host.dispose()
})

test('flush 契约：flush 阻塞/失败时零 spawn 且错误上抛；受控 stop 末尾 await kv.flush 且瞬态零落盘', async () => {
  const onFlush = vi.fn<() => Promise<void>>(async () => {})
  kv = new MemoryKvStore({ onFlush })
  const writes = vi.spyOn(kv, 'put')
  const host = makeHost()
  const spawn = vi.fn(async () => 'spawned-result')
  backend.spawnAgent = spawn
  await host.register(createWorkflowPlugin())

  // 1) flushGate 挂起时不得 spawn
  const entered = deferred(), release = deferred()
  onFlush.mockImplementation(async () => {
    entered.resolve()
    await release.promise
  })
  const gated = host.invokeAction('builtin:workflow', 'run', {
    script: 'export const meta = { name: "flush-gate", description: "d" }\nreturn await agent("gated task")', wait: true,
  }, { conversationId: 1 })
  await entered.promise
  try {
    assert.equal(spawn.mock.calls.length, 0)
  } finally {
    release.resolve()
  }
  await gated
  assert.equal(spawn.mock.calls.length, 1)
  spawn.mockClear()
  assert.ok(kv.flushCount >= 1)

  // 2) flushFail 时 run 显式失败且零 spawn
  onFlush.mockRejectedValue(new HelmxError('store_flush_failed', '持久层冲刷失败', 500))
  await assert.rejects(
    () => host.invokeAction('builtin:workflow', 'run', {
      script: 'export const meta = { name: "bg-flush-fail", description: "d" }\nreturn await agent("bg 任务")',
    }, { conversationId: 1 }),
    (e: unknown) => e instanceof HelmxError && e.code === 'store_flush_failed',
  )
  assert.equal(spawn.mock.calls.length, 0)
  onFlush.mockReset()

  // 3) 受控 stop 末尾 await kv.flush 且瞬态投影零持久写
  await host.invokeAction('builtin:workflow', 'run', {
    script: 'export const meta = { name: "final-flush", description: "d" }\nreturn 1',
  }, { conversationId: 1 })
  const before = kv.flushCount
  await host.dispose()
  assert.ok(kv.flushCount > before)
  assert.ok(writes.mock.calls.some(([plugin, ns]) => plugin === 'builtin:workflow' && ns === 'runs'))
  assert.equal(sessionDocs.writes.includes('builtin:workflow:runs:1'), false)
  assert.equal(docs.writes.includes('builtin:workflow:run-badges'), false)
})
