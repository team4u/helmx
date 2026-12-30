/** Unit tests for PluginHostGate read/write barrier and plugin-host-deps dependency topology. */
import { CONTENT_PROTECTION_CAPABILITY_ID, type ContentProtection } from '@helmx/protocol'
import { openTestPluginHost } from './helpers/plugin-fixture.js'
import { throwsCode } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { PluginHostGate } from '../src/plugins/plugin-host-gate.js'
import {
  assertDependenciesSatisfied,
  assertNoDependencyCycle,
  assertNoEnabledDependents,
  collectDependents,
  enabledStatesInDependencyOrder,
  markDependentsBroken,
} from '../src/plugins/plugin-host-deps.js'
import { deferred } from './helpers.js'
import type { PluginPhase, PluginState } from '../src/plugins/types.js'

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

function makeState(id: string, opts: { dependencies?: string[]; enabled?: boolean; phase?: PluginPhase } = {}): PluginState {
  return {
    definition: { id, definePlugin() {} },
    required: false,
    dependencies: opts.dependencies ?? [],
    enabled: opts.enabled ?? false,
    phase: opts.phase ?? 'idle',
    epoch: 1,
    dataDir: `/tmp/${id}`,
    hooks: new Set(),
    services: [],
    providers: [],
    configSchema: null,
    humanChannel: null,
    hostReleases: new Set(),
    stopWindow: false,
  }
}

test('enqueue serializes per plugin while running concurrently across distinct plugins', async () => {
  const gate = new PluginHostGate()
  const events: string[] = []
  const a1Gate = deferred<void>()
  const b1Gate = deferred<void>()

  const a1 = gate.enqueue('p:a', async () => { events.push('a1:start'); await a1Gate.promise; events.push('a1:end'); return 'a1' })
  const a2 = gate.enqueue('p:a', async () => { events.push('a2:start', 'a2:end'); return 'a2' })
  const b1 = gate.enqueue('p:b', async () => { events.push('b1:start'); await b1Gate.promise; events.push('b1:end'); return 'b1' })

  await tick()
  assert.equal(gate.readerCount, 2)
  assert.deepEqual(events, ['a1:start', 'b1:start'])

  b1Gate.resolve()
  assert.equal(await b1, 'b1')
  a1Gate.resolve()
  assert.deepEqual(await Promise.all([a1, a2]), ['a1', 'a2'])
  assert.deepEqual(events, ['a1:start', 'b1:start', 'b1:end', 'a1:end', 'a2:start', 'a2:end'])

  await tick()
  assert.equal(gate.readerCount, 0)
  assert.equal(gate.queuedPluginCount, 0)
})

test('writer preference prevents starvation: new readers yield to queued writers', async () => {
  const gate = new PluginHostGate()
  const order: string[] = []
  const w1Hold = deferred<void>()

  await gate.acquireGateRead()
  order.push('r1:acquired')
  const w1 = gate.withWriteLock(async () => {
    order.push('w1:acquired')
    assert.equal(gate.readerCount, 0)
    assert.equal(gate.isWriterActive, true)
    await w1Hold.promise
    order.push('w1:releasing')
  })

  await tick()
  assert.equal(gate.waitingWriterCount, 1)

  const r2 = gate.enqueue('p:r2', async () => { order.push('r2:acquired') })
  const w2 = gate.withWriteLock(async () => { order.push('w2:acquired') })
  await tick()
  assert.deepEqual(order, ['r1:acquired'])

  gate.releaseGateRead()
  await tick()
  assert.deepEqual(order, ['r1:acquired', 'w1:acquired'])

  w1Hold.resolve()
  await Promise.all([w1, w2, r2])
  assert.deepEqual(order, ['r1:acquired', 'w1:acquired', 'w1:releasing', 'w2:acquired', 'r2:acquired'])
  assert.equal(gate.readerCount, 0)
  assert.equal(gate.isWriterActive, false)
  assert.equal(gate.waitingWriterCount, 0)
})

test('exception release never deadlocks and mismatched releases throw explicitly', async () => {
  const gate = new PluginHostGate()
  await assert.rejects(gate.enqueue('p:err', async () => { throw new Error('reader-boom') }), /reader-boom/)
  assert.equal(gate.readerCount, 0)

  await assert.rejects(
    gate.withWriteLock(async () => { assert.equal(gate.isWriterActive, true); throw new Error('writer-boom') }),
    /writer-boom/,
  )
  assert.equal(gate.isWriterActive, false)

  assert.equal(await gate.enqueue('p:err', async () => 'recovered'), 'recovered')
  assert.equal(await gate.withWriteLock(async () => 42), 42)
  assert.throws(() => gate.releaseGateRead(), /with no active readers/)
  assert.throws(() => gate.releaseGateWrite(), /without active writer/)
})

test('drain waits for all queued tasks to settle and clears queue map', async () => {
  const gate = new PluginHostGate()
  const hold = deferred<void>()
  let settledCount = 0

  const p1 = gate.enqueue('p:1', async () => { await hold.promise; settledCount += 1 })
  const p2 = gate.enqueue('p:2', async () => { await hold.promise; settledCount += 1; throw new Error('fail-on-drain') }).catch(() => {})

  const draining = gate.drain()
  await tick()
  assert.equal(settledCount, 0)
  hold.resolve()
  await Promise.all([draining, p1, p2])
  assert.equal(settledCount, 2)
  assert.equal(gate.queuedPluginCount, 0)
})

test('plugin-host-deps: cycle detection, satisfaction checks, transitive dependents, and topological order', () => {
  // Cycle detection
  const cycMap = new Map<string, PluginState>([
    ['a', makeState('a', { dependencies: ['b'] })],
    ['b', makeState('b', { dependencies: ['c'] })],
    ['c', makeState('c', { dependencies: ['unregistered'] })],
  ])
  assertNoDependencyCycle(cycMap, 'd', ['a'])
  const cycleErr = throwsCode(() => assertNoDependencyCycle(cycMap, 'c', ['a']), 'plugin_dependency_cycle', 409)
  assert.deepEqual((cycleErr.details as { cycle: string[] }).cycle, ['c', 'a', 'b', 'c'])

  // Satisfaction checks
  const satMap = new Map<string, PluginState>([
    ['ok', makeState('ok', { enabled: true, phase: 'idle' })],
    ['off', makeState('off', { enabled: false, phase: 'idle' })],
    ['defining', makeState('defining', { enabled: false, phase: 'defining' })],
    ['deactivating', makeState('deactivating', { enabled: true, phase: 'deactivating' })],
  ])
  assertDependenciesSatisfied(satMap, 'consumer', ['ok'])
  throwsCode(() => assertDependenciesSatisfied(satMap, 'consumer', ['missing']), 'plugin_dependency_missing', 409)
  for (const dep of ['off', 'defining', 'deactivating']) {
    throwsCode(() => assertDependenciesSatisfied(satMap, 'consumer', [dep]), 'plugin_dependency_not_enabled', 409)
  }

  // Transitive dependents & markDependentsBroken
  const depMap = new Map<string, PluginState>([
    ['base', makeState('base', { enabled: true, phase: 'idle' })],
    ['mid', makeState('mid', { dependencies: ['base'], enabled: true, phase: 'idle' })],
    ['top', makeState('top', { dependencies: ['mid'], enabled: true, phase: 'idle' })],
    ['starting', makeState('starting', { dependencies: ['base'], enabled: false, phase: 'defining' })],
    ['disabled', makeState('disabled', { dependencies: ['base'], enabled: false, phase: 'idle' })],
  ])
  assert.deepEqual(collectDependents(depMap, 'base').map((s) => s.definition.id), ['mid', 'starting', 'top'])
  throwsCode(() => assertNoEnabledDependents(depMap, 'base'), 'plugin_in_use', 409)

  const changedIds: string[] = []
  markDependentsBroken(depMap, 'base', (dep) => changedIds.push(dep.definition.id))
  assert.deepEqual(changedIds, ['mid', 'top'])
  assert.equal(depMap.get('mid')!.lastError?.code, 'plugin_dependency_not_enabled')
  assert.equal(depMap.get('top')!.lastError?.code, 'plugin_dependency_not_enabled')
  assert.equal(depMap.get('starting')!.lastError, undefined)
  assert.equal(depMap.get('disabled')!.lastError, undefined)

  // Topological + same-tier registration order
  const topoMap = new Map<string, PluginState>([
    ['top', makeState('top', { dependencies: ['mid'], enabled: true })],
    ['peer-1', makeState('peer-1', { enabled: true })],
    ['off', makeState('off', { dependencies: ['base'], enabled: false })],
    ['mid', makeState('mid', { dependencies: ['base'], enabled: true })],
    ['peer-2', makeState('peer-2', { enabled: true })],
    ['base', makeState('base', { enabled: true })],
  ])
  const ordered = enabledStatesInDependencyOrder(topoMap).map((s) => s.definition.id)
  assert.equal(ordered.includes('off'), false)
  assert.ok(ordered.indexOf('base') < ordered.indexOf('mid'))
  assert.ok(ordered.indexOf('mid') < ordered.indexOf('top'))
  assert.ok(ordered.indexOf('peer-1') < ordered.indexOf('peer-2'))
})

test('内容保护开启后提供方缺失或冲突即拒绝操作，关闭时清除能力', async t => {
  const { host } = await openTestPluginHost(t)
  const guard: ContentProtection = {
    capture: (_, text) => text,
    request: () => ({ project: text => text, finish() {} }),
    authorize: async () => ({ values: new Map(), assertCurrent() {} }),
  }
  await host.register({ id: 'test:missing', protectsContent: true, enabledByDefault: false, definePlugin() {} })
  assert.equal(host.contentProtection(), undefined)
  await host.enable('test:missing')
  throwsCode(() => host.contentProtection(), 'content_protection_unavailable')
  await host.disable('test:missing')
  for (const id of ['test:first', 'test:second']) {
    await host.register({ id, protectsContent: true, definePlugin: ctx => { ctx.provide(CONTENT_PROTECTION_CAPABILITY_ID, guard) } })
  }
  throwsCode(() => host.contentProtection(), 'content_protection_unavailable')
  await host.disable('test:second')
  assert.ok(host.contentProtection() === guard)
  await host.disable('test:first')
  assert.equal(host.contentProtection(), undefined)
})
