/** PluginHost lifecycle: live-task protection, rollback/stop ordering, epoch isolation, async races, HTTP stop-failure bridge, and redacted diagnostics. */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { SecretStash } from '../src/services/index.js'
import { setupAuthedHandler } from './helpers/http-api.js'
import { createDiagnosticEmitter, type KernelDiagnosticEvent } from '../src/runtime/index.js'
import type { PluginDefinition } from '@helmx/protocol'
import { pluginDataDirName } from '../src/plugins/plugin-dir-name.js'
import { createBarrier, useTempDir } from './helpers.js'
import {
  changedPayloadsOf,
  fullPlugin,
  makeHostApi,
  makeInput,
  makeTestPlugin,
  openTestPluginHost,
} from './helpers/plugin-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

function brokenEmitBackend(events?: string[], payloads?: Array<{ type: string; payload: unknown }>) {
  const backend = makeHostApi(events, payloads)
  const origEmit = backend.emitEvent
  let broken = false
  backend.emitEvent = (type: string, payload: unknown) => {
    if (broken && type === 'plugin.changed') throw new Error('event pipeline crash')
    origEmit.call(backend, type, payload)
  }
  return { backend, breakEmit: () => { broken = true } }
}

test('live task labels block disable, forced disable and removal until their owners settle', async t => {
  const { host } = await openTestPluginHost(t)
  let gate: ReturnType<typeof createBarrier>
  const assertBusy = async (id: string, ...activeTasks: string[]) => {
    assert.equal(host.activeTaskCount(id), activeTasks.length)
    for (const pending of [() => host.disable(id), () => host.disable(id, { force: true }), () => host.unregister(id, { force: true })]) {
      const err = await rejectsCode(pending, 'plugin_has_live_tasks', 409)
      assert.deepEqual(err.details, { pluginId: id, activeTasks })
    }
  }
  await host.register(makeTestPlugin('p:busy', ctx => {
    ctx.action({
      id: 'slow', description: 'slow', inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
      exposeAsTool: { name: 'slow_tool' }, handler: async () => { await gate.wait(); return { done: true } },
    })
  }))
  for (const [run, labels] of [
    [() => host.invokeAction('p:busy', 'slow', {}), ['action:p:busy.slow']],
    [() => host.executeTool('slow_tool', {}, { conversationId: 1 }), ['tool:slow_tool', 'action:p:busy.slow']],
  ] as const) {
    gate = createBarrier(t)
    const pending = run()
    await gate.entered
    await assertBusy('p:busy', ...labels)
    gate.release()
    assert.deepEqual(await pending, { done: true })
  }
  await host.disable('p:busy')
  assert.equal(host.get('p:busy')!.enabled, false)

  await host.register(makeTestPlugin('p:spawner'))
  host.beginSpawnTask('p:spawner', 'spawn-1')
  await assertBusy('p:spawner', 'spawn:spawn-1')
  host.endSpawnTask('p:spawner', 'spawn-1')
  const custom = createBarrier(t)
  const task = host.withTask('p:spawner', 'custom', async () => { await custom.wait(); return 1 })
  await assertBusy('p:spawner', 'custom')
  custom.release()
  assert.equal(await task, 1)
  await host.disable('p:spawner')

  const hook = createBarrier(t)
  await host.register(makeTestPlugin('p:hooky', ctx => {
    ctx.hook.onInput(async () => { await hook.wait(); return { action: 'continue' } })
  }))
  const running = host.runHook('input', makeInput())
  await hook.entered
  await assertBusy('p:hooky', 'hook:input')
  hook.release()
  await running
  await host.disable('p:hooky')
})

test('the registration queue and the plugin state use the same id', async t => {
  const { host } = await openTestPluginHost(t)
  const plugin = makeTestPlugin('p:queued')
  const registering = host.register(plugin)
  plugin.id = 'p:changed'
  await registering
  assert.equal(host.get('p:queued')?.id, 'p:queued')
  assert.equal(host.get('p:changed'), undefined)
})

test('registration pins the plugin id through live actions, teardown and reactivation', async t => {
  const { host } = await openTestPluginHost(t)
  const gate = createBarrier(t)
  class Plugin implements PluginDefinition {
    id = 'p:a'
    #activations = 0
    definePlugin(ctx: Parameters<PluginDefinition['definePlugin']>[0]) {
      const activation = ++this.#activations
      ctx.action({
        id: 'slow', description: 'slow', inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
        handler: async () => { await gate.wait(); return { activation } },
      })
    }
  }
  const plugin = new Plugin()
  await host.register(plugin)
  await host.register(makeTestPlugin('p:b', ctx => {
    ctx.action({ id: 'ping', description: 'ping', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({ ok: true }) })
  }))
  const running = host.invokeAction('p:a', 'slow', {})
  await gate.entered
  plugin.id = 'p:b'
  try {
    const err = await rejectsCode(host.disable('p:a', { force: true }), 'plugin_has_live_tasks', 409)
    assert.deepEqual(err.details, { pluginId: 'p:a', activeTasks: ['action:p:a.slow'] })
    assert.equal(host.get('p:a')?.id, 'p:a')
  } finally { gate.release() }
  assert.deepEqual(await running, { activation: 1 })
  await host.disable('p:a', { force: true })
  assert.deepEqual(await host.invokeAction('p:b', 'ping', {}), { ok: true })
  await host.enable('p:a')
  assert.deepEqual(await host.invokeAction('p:a', 'slow', {}), { activation: 2 })
})

test('service start rollback, reverse stop order, dispose idempotency, and registration/lookup errors', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugins-test-' })
  const log: string[] = []
  await rejectsCode(
    host.register(makeTestPlugin('p:svc-fail', (ctx) => {
      ctx.service({ id: 'a', start: () => { log.push('a:start') }, stop: () => { log.push('a:stop') } })
      ctx.service({ id: 'b', start: () => { log.push('b:start'); throw new Error('b start crash') }, stop: () => { log.push('b:stop') } })
      ctx.action({ id: 'never', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({}) })
    })),
    'plugin_service_start_failed',
    500,
  )
  assert.deepEqual(log, ['a:start', 'b:start', 'a:stop'])
  assert.equal(host.list().length, 0)
  assert.equal(host.listActions().length, 0)

  const stops: string[] = []
  await host.register(makeTestPlugin('p:svc-ok', (ctx) => {
    ctx.service({ id: 'first', start: () => {}, stop: () => { stops.push('first') } })
    ctx.service({ id: 'second', start: () => {}, stop: () => { stops.push('second') } })
  }))
  await host.disable('p:svc-ok')
  assert.deepEqual(stops, ['second', 'first'])
  await host.enable('p:svc-ok')
  assert.equal(host.get('p:svc-ok')!.enabled, true)

  // Duplicate, unknown, disabled errors
  const dupDef = makeTestPlugin('p:dup')
  await host.register(dupDef)
  await rejectsCode(() => host.register(dupDef), 'plugin_already_registered')
  await rejectsCode(() => host.disable('p:none'), 'unknown_plugin')
  await rejectsCode(() => host.invokeAction('p:none', 'a', {}), 'unknown_plugin')
  await host.register(makeTestPlugin('p:off'))
  await host.disable('p:off')
  await rejectsCode(() => host.invokeAction('p:off', 'x', {}), 'plugin_disabled')

  // Reverse dispose order + post-dispose rejection + idempotent dispose
  const disposeStops: string[] = []
  const { host: h2 } = await openTestPluginHost(t, { prefix: 'helmx-plugins-test-' })
  await h2.register(makeTestPlugin('p:first', (ctx) => { ctx.service({ id: 's', start: () => {}, stop: () => { disposeStops.push('first') } }) }))
  await h2.register(makeTestPlugin('p:second', (ctx) => { ctx.service({ id: 's2', start: () => {}, stop: () => { disposeStops.push('second') } }) }))
  await h2.dispose()
  assert.deepEqual(disposeStops, ['second', 'first'])
  throwsCode(() => h2.listActions(), 'plugin_host_disposed')
  await rejectsCode(() => h2.register(makeTestPlugin('p:x')), 'plugin_host_disposed')
  await h2.dispose()
})

test('disable->enable rebuilds cycle keeping durable docs, expires old ctx/doc handles, and creates plugin dataDir', async (t) => {
  const { host, docs, dataDir } = await openTestPluginHost(t, { prefix: 'helmx-plugins-test-' })
  await host.register(makeTestPlugin('p:cycle', (ctx) => {
    const doc = ctx.doc('state', { n: 0 })
    doc.set({ n: doc.get().n + 1 })
    ctx.configSchema({ type: 'object', additionalProperties: false, properties: { token: { type: 'string', 'x-helmx': { secret: true } } } })
    ctx.action({ id: 'ping', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({ pong: true }) })
    ctx.hook.onInput(() => undefined)
  }))
  await host.disable('p:cycle')
  await host.enable('p:cycle')
  await host.enable('p:cycle')
  assert.equal(docs.get('p:cycle:state', { n: -1 }).n, 2)
  assert.deepEqual(await host.invokeAction('p:cycle', 'ping', {}), { pong: true })
  assert.equal((host.getConfigSchema('p:cycle')['properties'] as Record<string, { type: string }>).token?.type, 'string')
  assert.deepEqual(host.get('p:cycle')!.hooks, ['input'])

  // Stale ctx and doc handle expiration
  let stolen!: Parameters<PluginDefinition['definePlugin']>[0]
  let stolenDoc!: ReturnType<Parameters<PluginDefinition['definePlugin']>[0]['doc']>
  await host.register(makeTestPlugin('p:steal', (ctx) => {
    stolen = ctx
    stolenDoc = ctx.doc('k', { n: 0 })
    stolenDoc.set({ n: 0 })
  }))
  await host.disable('p:steal')
  throwsCode(() => stolen.action({ id: 'x', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({}) }), 'plugin_context_closed')
  throwsCode(() => stolen.hook.onInput(() => undefined), 'plugin_context_closed')
  throwsCode(() => stolen.configSchema({ type: 'object', additionalProperties: false, properties: { a: { type: 'string' } } }), 'plugin_context_closed')
  throwsCode(() => stolen.route({ method: 'GET', path: '/x', handler: () => new Response('x') }), 'plugin_context_closed')
  throwsCode(() => stolenDoc.set({ n: 1 }), 'plugin_context_expired')
  throwsCode(() => stolenDoc.get(), 'plugin_context_expired')
  assert.equal(docs.get('p:steal:k', { n: -1 }).n, 0)

  await host.unregister('p:steal')
  await host.register(makeTestPlugin('p:steal', (ctx) => { ctx.doc('k', { n: 0 }).set({ n: 5 }) }))
  assert.equal(docs.get('p:steal:k', { n: -1 }).n, 5)

  // Dedicated dataDir created eagerly with escaped name
  let seenDir = ''
  await host.register(makeTestPlugin('builtin:sub', (ctx) => { seenDir = ctx.dataDir }))
  assert.equal(seenDir, join(dataDir, 'plugins', pluginDataDirName('builtin:sub')))
  assert.ok(existsSync(seenDir))
})

test('async teardown/definePlugin windows gate actions/hooks/listings; same-plugin enable/disable serialize', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugins-test-' })
  const stopGate = createBarrier(t)
  let hookRan = false
  await host.register(makeTestPlugin('p:race', (ctx) => {
    ctx.service({ id: 'svc', start: () => {}, stop: stopGate.wait })
    ctx.action({ id: 'ping', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({}) })
    ctx.hook.onInput(() => { hookRan = true; return { action: 'continue' } })
  }))
  assert.equal(host.listActions().filter((a) => a.pluginId === 'p:race').length, 1)

  const disabling = host.disable('p:race')
  await stopGate.entered
  assert.equal(host.get('p:race')?.enabled, true)
  assert.deepEqual(host.listActions().filter((a) => a.pluginId === 'p:race'), [])
  await rejectsCode(() => host.invokeAction('p:race', 'ping', {}), 'plugin_disabled')
  await rejectsCode(() => host.executeTool('nope', {}, { conversationId: 1 }), 'unknown_tool')
  assert.equal((await host.runHook('input', makeInput())).action, 'continue')
  assert.equal(hookRan, false)
  stopGate.release()
  await disabling
  assert.equal(host.get('p:race')!.enabled, false)

  // Suspended definePlugin skips hooks until complete
  const defineGate = createBarrier(t)
  let defHookRan = false
  const reg = host.register(makeTestPlugin('p:defining', async (ctx) => {
    ctx.hook.onInput(() => { defHookRan = true; return { action: 'continue' } })
    await defineGate.wait()
  }))
  await defineGate.entered
  assert.equal((await host.runHook('input', makeInput())).action, 'continue')
  assert.equal(defHookRan, false)
  defineGate.release()
  await reg
  assert.equal((await host.runHook('input', makeInput())).action, 'transform')
  assert.equal(defHookRan, true)

  // Same-plugin concurrent enable + disable serialize cleanly
  const order: string[] = []
  await host.register(makeTestPlugin('p:serial'))
  await host.disable('p:serial')
  await Promise.all([
    host.enable('p:serial').then(() => order.push('enable-done')),
    host.disable('p:serial').then(() => order.push('disable-done')),
  ])
  assert.deepEqual(order, ['enable-done', 'disable-done'])
  assert.equal(host.get('p:serial')!.enabled, false)
})

for (const [operation, id, message, dual] of [
  ['disable', 'p:dfail', 'svc blast', false],
  ['unregister', 'p:ufail', 'svc crash', false],
  ['disable', 'p:double', 'stop diagnose', true],
  ['unregister', 'p:double-remove', 'stop diagnose', true],
] as const) {
  test(`${operation} ${id} removes all contributions and preserves stop and event diagnostics`, async t => {
    const events: string[] = []
    const eventPayloads: Array<{ type: string; payload: unknown }> = []
    const { backend, breakEmit } = brokenEmitBackend(events, eventPayloads)
    const { host } = await openTestPluginHost(t, { host: backend })
    await host.register(fullPlugin(id, () => { throw new Error(message) }))
    assert.equal(host.listUi().length, 2)
    assert.equal(host.listTools().length, 2)
    assert.ok(events.includes(`manage:${id}:7`))
    const changed = () => changedPayloadsOf(eventPayloads)
    const before = changed().length
    if (dual) breakEmit()
    const err = await rejectsCode(host[operation](id), 'plugin_service_stop_failed', 500)
    assert.deepEqual(err.details, {
      pluginId: id, stopErrors: [{ serviceId: 'svc', error: { name: 'Error', message } }],
      ...(dual ? { eventError: { name: 'Error', message: 'event pipeline crash' } } : {}),
    })
    assert.doesNotThrow(() => JSON.stringify(err.details))
    assert.equal(changed().length, before + (dual ? 0 : 1))
    if (!dual) {
      const { plugin, ui } = changed().at(-1)!
      assert.deepEqual([plugin.id, plugin.enabled, ui], [id, false, []])
    }
    assert.deepEqual(host.listUi(), [])
    assert.deepEqual(host.listTools(), [])
    assert.ok(events.includes(`release:${id}:7`))
    await rejectsCode(host.executeTool('direct_tool', {}, { conversationId: 1 }), 'unknown_tool')
    if (operation === 'disable') {
      const sum = host.get(id)!
      assert.deepEqual([sum.enabled, sum.actions, sum.tools, sum.hooks], [false, [], [], []])
      await rejectsCode(host.invokeAction(id, 'act', {}), 'plugin_disabled')
      await host.disable(id) // idempotent once disabled
      if (dual) return
      const beforeUnreg = changed().length
      await host.unregister(id)
      assert.equal(changed().length, beforeUnreg + 1)
    }
    assert.equal(host.get(id), undefined)
  })
}

for (const [id, password, dual, expected] of [
  ['p:http', 'pw-stopfail-test', false, 'stop failed contains secret [REDACTED]'],
  ['p:dbl', 'pw-dbl-test', true, 'stop double failed diagnose'],
] as const) {
  test(`real HTTP bridge serializes stop failure diagnostics for ${id}`, async t => {
    const secret = 'sk-stopfail-supersecret'
    const stash = new SecretStash()
    stash.addRedaction(secret)
    const { backend, breakEmit } = brokenEmitBackend()
    const { host, dataDir, eventPayloads } = await openTestPluginHost(t, dual ? { host: backend } : {})
    await host.register(fullPlugin(id, () => { throw new Error(dual ? 'stop double failed diagnose' : `stop failed contains secret ${secret}`) }))
    if (dual) breakEmit()
    const { handler, headers } = await setupAuthedHandler(dataDir, host, password, 500, dual ? undefined : stash)
    const before = changedPayloadsOf(eventPayloads).length
    const res = await handler(new Request(`http://127.0.0.1:3202/api/plugins/${id}/disable`, { method: 'POST', headers }))
    assert.equal(res.status, 500)
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8')
    const { error } = await res.json()
    assert.equal(error.code, 'plugin_service_stop_failed')
    assert.deepEqual(error.details, {
      pluginId: id, stopErrors: [{ serviceId: 'svc', error: { name: 'Error', message: expected } }],
      ...(dual ? { eventError: { name: 'Error', message: 'event pipeline crash' } } : {}),
    })
    assert.equal(host.get(id)!.enabled, false)
    if (!dual) {
      assert.equal(changedPayloadsOf(eventPayloads).length, before + 1)
      assert.deepEqual(changedPayloadsOf(eventPayloads).at(-1)!.ui, [])
    }
  })
}

test('plugin.changed emits on state transitions with per-plugin UI and never on failed lookups', async (t) => {
  const { host, events, eventPayloads } = await openTestPluginHost(t, { prefix: 'helmx-plugins-test-' })
  const count = () => events.filter((e) => e === 'event:plugin.changed').length
  await host.register(makeTestPlugin('p:ev'))
  assert.equal(count(), 1)
  await host.disable('p:ev')
  assert.equal(count(), 2)
  await host.enable('p:ev')
  assert.equal(count(), 3)
  await host.unregister('p:ev')
  assert.equal(count(), 4)

  const beforeErr = events.length
  await rejectsCode(() => host.disable('p:none'), 'unknown_plugin')
  await rejectsCode(() => host.unregister('p:none'), 'unknown_plugin')
  assert.equal(events.length, beforeErr)

  await host.register(makeTestPlugin('p:ui-sync', (ctx) => {
    ctx.ui.screen({ id: 'graph', label: 'graph' })
    ctx.ui.sidebarItem({ id: 'home', label: 'main page' })
  }))
  const specId = (spec: unknown) => String((spec as { id?: string }).id)
  const latestUi = () => changedPayloadsOf(eventPayloads).at(-1)!
  assert.deepEqual(latestUi().ui.map((u) => `${u.surface}:${specId(u.spec)}`).sort(), ['screen:graph', 'sidebar.item:home'])

  await host.disable('p:ui-sync')
  assert.deepEqual(latestUi().ui, [])
  await host.enable('p:ui-sync')
  assert.equal(latestUi().ui.length, 2)
  await host.unregister('p:ui-sync')
  assert.deepEqual(latestUi().ui, [])

  await host.register(makeTestPlugin('p:other', (ctx) => { ctx.ui.screen({ id: 'other-screen', label: 'another' }) }))
  assert.equal(latestUi().plugin.id, 'p:other')
  assert.ok(latestUi().ui.every((u) => specId(u.spec) === 'other-screen'))
})

test('rollbackIsolatedPlugin emits redacted diagnostics in standalone PluginHost and KernelRuntime', async (t) => {
  const secret = 'sk-rollback-secret-999'
  const broken = (id: string): PluginDefinition =>
    makeTestPlugin(id, (ctx) => {
      ctx.service({
        id: `svc-${secret}`,
        start() {},
        reconcile() { throw new Error('enable reconcile boom') },
        stop() { throw new Error(`rollback teardown failed: ${secret}`) },
      })
    })

  const standaloneDiag: KernelDiagnosticEvent[] = []
  const { host } = await openTestPluginHost(t, {
    prefix: 'helmx-plugins-rb-',
    deferServices: true,
    hostOverrides: { redact: (text) => text.replaceAll(secret, '[REDACTED]') },
    emitDiagnostic: createDiagnosticEmitter({ sink: (e) => standaloneDiag.push(e), redact: (text) => text.replaceAll(secret, '[REDACTED]') }),
  })
  await host.register(broken('ext-rollback-standalone'), { isolateFailure: true })
  await host.start()
  await host.reconcile()
  const sum = host.get('ext-rollback-standalone')
  assert.deepEqual([sum?.enabled, sum?.status, sum?.error?.stage], [false, 'failed', 'enable'])
  const d1 = standaloneDiag.find((d) => d.source === 'plugins.rollback')
  assert.equal(d1?.level, 'error')
  assert.equal(d1?.message, 'isolated teardown failed for ext-rollback-standalone')
  assert.ok(d1?.error?.includes('[REDACTED]') && !d1.error.includes(secret))

  const runtimeDiag: KernelDiagnosticEvent[] = []
  const runtime = await openTestRuntime(t, {
    dir: join(await useTempDir(t, 'helmx-plugins-rt-rb-'), 'rt'),
    autoResume: false,
    externalSkillRoots: [],
    onDiagnostic: (e) => runtimeDiag.push(e),
  })
  runtime.stash.addRedaction(secret)
  await runtime.plugins.register(broken('ext-rollback-runtime'), { isolateFailure: true })
  await runtime.start()
  const d2 = runtimeDiag.find((d) => d.source === 'plugins.rollback')
  assert.equal(d2?.level, 'error')
  assert.equal(d2?.message, 'isolated teardown failed for ext-rollback-runtime')
  assert.ok(d2?.error?.includes('[REDACTED]') && !d2.error.includes(secret))
})

test('pluginDataDirName escapes colons, excludes Windows reserved chars, and preserves colon-free IDs', () => {
  assert.equal(pluginDataDirName('builtin:mentions'), 'builtin%3Amentions')
  assert.equal(pluginDataDirName('builtin:workflow'), 'builtin%3Aworkflow')
  for (const id of ['builtin:mentions', 'builtin:herdr', 'builtin:openui', 'test:probe', 'remote:stub-node']) {
    assert.doesNotMatch(pluginDataDirName(id), /[:/\\*?"<>|]/)
  }
  assert.equal(new Set(['builtin:mentions', 'builtin:workflow', 'builtin:memory'].map(pluginDataDirName)).size, 3)
  for (const id of ['demo-external', 'my.plugin-1', 'Some_Plugin']) {
    assert.equal(pluginDataDirName(id), id)
  }
})
