/** PluginHost lifecycle: live-task protection, rollback/stop ordering, epoch isolation, async races, HTTP stop-failure bridge, and redacted diagnostics. */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { SecretStash } from '../src/services/index.js'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { createHubHandler, type KernelHttpTarget } from '@helmx/hub-http'
import { createDiagnosticEmitter, type KernelDiagnosticEvent } from '../src/runtime/index.js'
import { AccountService } from '@helmx/platform'
import type { PluginDefinition } from '@helmx/protocol'
import type { PluginHost } from '../src/plugins/index.js'
import { pluginDataDirName } from '../src/plugins/plugin-dir-name.js'
import { deferred, sleep, useTempDir } from './helpers.js'
import {
  changedPayloadsOf,
  fullPlugin,
  makeHostApi,
  makeInput,
  makeTestPlugin,
  openTestPluginHost,
  rejectsCode,
  throwsCode,
} from './helpers/plugin-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

function brokenEmitBackend(events?: string[]) {
  const backend = makeHostApi(events)
  const origEmit = backend.emitEvent
  let broken = false
  backend.emitEvent = (type: string, payload: unknown) => {
    if (broken && type === 'plugin.changed') throw new Error('event pipeline crash')
    origEmit.call(backend, type, payload)
  }
  return { backend, breakEmit: () => { broken = true } }
}

async function setupAuthedHandler(dataDir: string, plugins: PluginHost, password: string, stash?: SecretStash) {
  const kernel = {
    dataDir,
    auth: new AccountService(dataDir),
    processTokens: new ProcessTokenAuthority(dataDir),
    events: { response: () => new Response(null, { status: 500 }) },
    plugins,
    ...(stash ? { stash } : {}),
  } as unknown as KernelHttpTarget
  const handler = createHubHandler(kernel)
  const setup = await handler(new Request('http://127.0.0.1:3202/api/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  }))
  assert.equal(setup.status, 200)
  const { token } = (await setup.json()) as { token: string }
  return { handler, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }
}

test('disable rejects 409 plugin_has_live_tasks for in-flight actions, hooks, spawn tasks, and custom tasks', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugins-test-' })
  const actionGate = deferred<void>()
  const hookGate = deferred<void>()

  await host.register(makeTestPlugin('p:busy', (ctx) => {
    ctx.action({ id: 'slow', description: 'slow', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: async () => { await actionGate.promise; return { done: true } } })
  }))
  const runningAction = host.invokeAction('p:busy', 'slow', {})
  await sleep(15)
  await rejectsCode(() => host.disable('p:busy'), 'plugin_has_live_tasks', 409)
  actionGate.resolve()
  assert.deepEqual(await runningAction, { done: true })
  await host.disable('p:busy')
  assert.equal(host.get('p:busy')!.enabled, false)

  await host.register(makeTestPlugin('p:spawner'))
  host.beginSpawnTask('p:spawner', 'spawn-1')
  await rejectsCode(() => host.disable('p:spawner'), 'plugin_has_live_tasks', 409)
  host.endSpawnTask('p:spawner', 'spawn-1')
  const task = host.withTask('p:spawner', 'custom', async () => { await sleep(20); return 1 })
  await rejectsCode(() => host.disable('p:spawner'), 'plugin_has_live_tasks', 409)
  assert.equal(await task, 1)
  await host.disable('p:spawner')

  await host.register(makeTestPlugin('p:hooky', (ctx) => {
    ctx.hook.onInput(async () => { await hookGate.promise; return { action: 'continue' } })
  }))
  const runningHook = host.runHook('input', makeInput())
  await sleep(15)
  await rejectsCode(() => host.disable('p:hooky'), 'plugin_has_live_tasks', 409)
  hookGate.resolve()
  await runningHook
  await host.disable('p:hooky')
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
  const stopGate = deferred<void>()
  let stopStarted = false
  let hookRan = false
  await host.register(makeTestPlugin('p:race', (ctx) => {
    ctx.service({ id: 'svc', start: () => {}, stop: () => { stopStarted = true; return stopGate.promise } })
    ctx.action({ id: 'ping', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({}) })
    ctx.hook.onInput(() => { hookRan = true; return { action: 'continue' } })
  }))
  assert.equal(host.listActions().filter((a) => a.pluginId === 'p:race').length, 1)

  const disabling = host.disable('p:race')
  await tick()
  assert.equal(stopStarted, true)
  assert.equal(host.get('p:race')?.enabled, true)
  assert.deepEqual(host.listActions().filter((a) => a.pluginId === 'p:race'), [])
  await rejectsCode(() => host.invokeAction('p:race', 'ping', {}), 'plugin_disabled')
  await rejectsCode(() => host.executeTool('nope', {}, { conversationId: 1 }), 'unknown_tool')
  assert.equal((await host.runHook('input', makeInput())).action, 'continue')
  assert.equal(hookRan, false)
  stopGate.resolve()
  await disabling
  assert.equal(host.get('p:race')!.enabled, false)

  // Suspended definePlugin skips hooks until complete
  const defineGate = deferred<void>()
  let defHookRan = false
  const reg = host.register(makeTestPlugin('p:defining', async (ctx) => {
    ctx.hook.onInput(() => { defHookRan = true; return { action: 'continue' } })
    await defineGate.promise
  }))
  await tick()
  assert.equal((await host.runHook('input', makeInput())).action, 'continue')
  assert.equal(defHookRan, false)
  defineGate.resolve()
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

test('disable/unregister stop failures deactivate/remove cleanly, emit plugin.changed(ui:[]), and preserve dual diagnostics', async (t) => {
  const { host, events, eventPayloads } = await openTestPluginHost(t, { prefix: 'helmx-plugins-test-' })
  await host.register(fullPlugin('p:dfail', () => { throw new Error('svc blast') }))
  assert.equal(host.listUi().length, 2)
  assert.equal(host.listTools().length, 2)
  assert.ok(events.includes('manage:p:dfail:7'))

  const beforeDisable = changedPayloadsOf(eventPayloads).length
  const errD = await rejectsCode(host.disable('p:dfail'), 'plugin_service_stop_failed')
  const detailsD = errD.details as { pluginId: string; stopErrors: Array<{ serviceId: string; error: { message: string } }> }
  assert.equal(detailsD.pluginId, 'p:dfail')
  assert.deepEqual(detailsD.stopErrors.map((e) => [e.serviceId, e.error.message]), [['svc', 'svc blast']])
  assert.doesNotThrow(() => JSON.stringify(errD.details))

  const changedD = changedPayloadsOf(eventPayloads)
  assert.equal(changedD.length, beforeDisable + 1)
  assert.deepEqual([changedD.at(-1)!.plugin.id, changedD.at(-1)!.plugin.enabled, changedD.at(-1)!.ui], ['p:dfail', false, []])
  assert.deepEqual(host.listUi(), [])
  assert.deepEqual(host.listTools(), [])
  const sum = host.get('p:dfail')!
  assert.deepEqual([sum.enabled, sum.actions, sum.tools, sum.hooks], [false, [], [], []])
  await rejectsCode(() => host.invokeAction('p:dfail', 'act', {}), 'plugin_disabled')
  await rejectsCode(() => host.executeTool('direct_tool', {}, { conversationId: 1 }), 'unknown_tool')
  assert.ok(events.includes('release:p:dfail:7'))
  await host.disable('p:dfail') // idempotent once disabled

  const beforeUnreg = changedPayloadsOf(eventPayloads).length
  await host.unregister('p:dfail')
  assert.equal(changedPayloadsOf(eventPayloads).length, beforeUnreg + 1)
  assert.equal(host.get('p:dfail'), undefined)

  // Unregister stop failure removes entry and still emits plugin.changed
  await host.register(fullPlugin('p:ufail', () => { throw new Error('svc crash') }))
  const beforeU = changedPayloadsOf(eventPayloads).length
  const errU = await rejectsCode(host.unregister('p:ufail'), 'plugin_service_stop_failed')
  assert.deepEqual((errU.details as { stopErrors: Array<{ serviceId: string; error: { message: string } }> }).stopErrors.map((e) => [e.serviceId, e.error.message]), [['svc', 'svc crash']])
  assert.equal(changedPayloadsOf(eventPayloads).length, beforeU + 1)
  assert.equal(host.get('p:ufail'), undefined)
  assert.ok(events.includes('release:p:ufail:7'))

  // Dual failure (stop + emitEvent): preserves stopErrors + adds eventError
  const { backend, breakEmit } = brokenEmitBackend()
  const { host: dblHost } = await openTestPluginHost(t, { prefix: 'helmx-plugins-test-', host: backend })
  await dblHost.register(fullPlugin('p:double', () => { throw new Error('stop diagnose') }))
  breakEmit()
  const errDbl = await rejectsCode(dblHost.disable('p:double'), 'plugin_service_stop_failed')
  const dblDetails = errDbl.details as { stopErrors?: Array<{ serviceId: string; error: { name: string; message: string } }>; eventError?: { name: string; message: string } }
  assert.deepEqual(dblDetails.stopErrors?.find((e) => e.serviceId === 'svc')?.error, { name: 'Error', message: 'stop diagnose' })
  assert.deepEqual(dblDetails.eventError, { name: 'Error', message: 'event pipeline crash' })
  assert.doesNotThrow(() => JSON.stringify(dblDetails))
  assert.equal(dblHost.get('p:double')!.enabled, false)
})

test('real HTTP bridge: stop failure redacts secrets & serializes diagnostics (single and dual failure)', async (t) => {
  const secretValue = 'sk-stopfail-supersecret'
  const stash = new SecretStash()
  stash.addRedaction(secretValue)
  const { host: httpHost, dataDir, eventPayloads } = await openTestPluginHost(t, { prefix: 'helmx-plugins-http-' })
  await httpHost.register(fullPlugin('p:http', () => { throw new Error(`stop failed contains secret ${secretValue}`) }))
  const { handler, headers } = await setupAuthedHandler(dataDir, httpHost, 'pw-stopfail-test', stash)

  const before = changedPayloadsOf(eventPayloads).length
  const res = await handler(new Request('http://127.0.0.1:3202/api/plugins/p:http/disable', { method: 'POST', headers }))
  assert.equal(res.status, 500)
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8')
  const body = (await res.json()) as { error: { code: string; details: { pluginId: string; stopErrors: Array<{ serviceId: string; error: { name: string; message: string } }> } } }
  assert.equal(body.error.code, 'plugin_service_stop_failed')
  assert.equal(body.error.details.pluginId, 'p:http')
  assert.deepEqual(body.error.details.stopErrors.map((e) => [e.serviceId, e.error.name, e.error.message]), [['svc', 'Error', 'stop failed contains secret [REDACTED]']])
  assert.equal(httpHost.get('p:http')!.enabled, false)
  assert.equal(changedPayloadsOf(eventPayloads).length, before + 1)
  assert.deepEqual(changedPayloadsOf(eventPayloads).at(-1)!.ui, [])

  const { backend, breakEmit } = brokenEmitBackend()
  const { host: dblHost, dataDir: dblDir } = await openTestPluginHost(t, { prefix: 'helmx-plugins-http2-', host: backend })
  await dblHost.register(fullPlugin('p:dbl', () => { throw new Error('stop double failed diagnose') }))
  breakEmit()
  const { handler: h2, headers: hdr2 } = await setupAuthedHandler(dblDir, dblHost, 'pw-dbl-test')
  const res2 = await h2(new Request('http://127.0.0.1:3202/api/plugins/p:dbl/disable', { method: 'POST', headers: hdr2 }))
  assert.equal(res2.status, 500)
  const b2 = (await res2.json()) as { error: { code: string; details: { stopErrors: Array<{ serviceId: string; error: { message: string } }>; eventError: { name: string; message: string } } } }
  assert.equal(b2.error.code, 'plugin_service_stop_failed')
  assert.deepEqual(b2.error.details.stopErrors.map((e) => [e.serviceId, e.error.message]), [['svc', 'stop double failed diagnose']])
  assert.deepEqual(b2.error.details.eventError, { name: 'Error', message: 'event pipeline crash' })
  assert.equal(dblHost.get('p:dbl')!.enabled, false)
})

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
  const latestUi = () => changedPayloadsOf(eventPayloads).at(-1)! as { plugin: { id: string }; ui: Array<{ surface: string; spec: { id?: string } }> }
  assert.deepEqual(latestUi().ui.map((u) => `${u.surface}:${String(u.spec.id)}`).sort(), ['screen:graph', 'sidebar.item:home'])

  await host.disable('p:ui-sync')
  assert.deepEqual(latestUi().ui, [])
  await host.enable('p:ui-sync')
  assert.equal(latestUi().ui.length, 2)
  await host.unregister('p:ui-sync')
  assert.deepEqual(latestUi().ui, [])

  await host.register(makeTestPlugin('p:other', (ctx) => { ctx.ui.screen({ id: 'other-screen', label: 'another' }) }))
  assert.equal(latestUi().plugin.id, 'p:other')
  assert.ok(latestUi().ui.every((u) => String(u.spec.id) === 'other-screen'))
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
  for (const id of ['builtin:mentions', 'builtin:herdr', 'builtin:json-render', 'test:probe', 'remote:stub-node']) {
    assert.doesNotMatch(pluginDataDirName(id), /[:/\\*?"<>|]/)
  }
  assert.equal(new Set(['builtin:mentions', 'builtin:workflow', 'builtin:memory'].map(pluginDataDirName)).size, 3)
  for (const id of ['demo-external', 'my.plugin-1', 'Some_Plugin']) {
    assert.equal(pluginDataDirName(id), id)
  }
})
