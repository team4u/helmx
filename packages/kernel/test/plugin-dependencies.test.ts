/** Plugin dependency contracts, topological startup/reconcile/shutdown barriers, protection, and concurrency. */
import { rejectsCode } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PluginDefinition } from '@helmx/protocol'
import { MemoryConfigStore, useTempDir } from './helpers.js'
import { changedPayloadsOf, makeTestPlugin, openTestPluginHost } from './helpers/plugin-fixture.js'

const def = (id: string, dependencies?: string[], define?: PluginDefinition['definePlugin']): PluginDefinition =>
  makeTestPlugin(id, define, dependencies?.length ? { dependencies } : {})

const svcDef = (
  id: string,
  label: string,
  log: string[],
  opts: {
    dependencies?: string[]
    reconcileAfter?: string[]
    withPrepare?: boolean
    withReconcile?: boolean
    failStart?: string
    failReconcile?: string
  } = {},
): PluginDefinition =>
  def(id, opts.dependencies, (ctx) => {
    ctx.service({
      id: `svc-${label}`,
      ...(opts.withPrepare ? { prepare() { log.push(`prepare:${label}`) } } : {}),
      start() {
        if (opts.failStart) { log.push(`start:${label}-fail`); throw new Error(opts.failStart) }
        log.push(`start:${label}`)
      },
      ...(opts.reconcileAfter ? { reconcileAfter: opts.reconcileAfter } : {}),
      ...(opts.withReconcile || opts.failReconcile
        ? {
            reconcile() {
              if (opts.failReconcile) throw new Error(opts.failReconcile)
              log.push(`reconcile:${label}`)
            },
          }
        : {}),
      stop() { log.push(`stop:${label}`) },
    })
  })

test('required plugins share the service barriers and cannot be broken by force-disabling a transitive dependency', async t => {
  const { host } = await openTestPluginHost(t, { deferServices: true })
  const order: string[] = []
  const stages = { withPrepare: true, withReconcile: true }
  await host.register(svcDef('base', 'base', order, stages))
  await host.register(svcDef('middle', 'middle', order, { ...stages, dependencies: ['base'] }))
  await host.register(svcDef('builtin:essential', 'essential', order, { ...stages, dependencies: ['middle'] }), { required: true })
  assert.deepEqual(order, [])
  await host.prepare()
  await host.start()
  await host.reconcile()
  await rejectsCode(host.disable('base', { force: true }), 'plugin_required', 409, 'builtin:essential')
  assert.equal(host.get('builtin:essential')?.status, 'active')
  await host.stop()
  assert.deepEqual(order, [
    'prepare:base', 'prepare:middle', 'prepare:essential', 'start:base', 'start:middle', 'start:essential',
    'reconcile:base', 'reconcile:middle', 'reconcile:essential', 'stop:essential', 'stop:middle', 'stop:base',
  ])
})

test('dependency declaration rejects invalid shapes, deduplicates, omits empty, and rejects cycles', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-' })
  for (const [id, deps] of [
    ['bad', ['ok-id', 'bad@^1.0']],
    ['bad2', ['x', 42 as unknown as string]],
    ['bad3', 'nope' as unknown as string[]],
  ] as const) {
    await rejectsCode(() => host.register(def(id, deps as string[])), 'invalid_plugin_definition', 400)
  }

  await host.register(def('dep-base'))
  await host.register(def('user', ['dep-base', 'dep-base']))
  assert.deepEqual(host.get('user')?.dependencies, ['dep-base'])
  assert.equal(host.get('dep-base')?.dependencies, undefined)

  await rejectsCode(() => host.register(def('self', ['self'])), 'plugin_dependency_cycle', 409)
  await host.register(def('b', ['a']), { enabled: false })
  const cycleErr = await rejectsCode(() => host.register(def('a', ['b'])), 'plugin_dependency_cycle', 409)
  assert.deepEqual((cycleErr.details as { cycle: string[] }).cycle, ['a', 'b', 'a'])
  assert.equal(host.list().some((s) => s.id === 'a'), false)
})

test('enable & eager-register dependency validation (missing, disabled, satisfied)', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-' })
  await host.register(def('user', ['missing-dep']), { enabled: false })
  await host.register(def('user2', ['disabled-dep']), { enabled: false })
  await host.register(def('user3', ['enabled-dep']), { enabled: false })

  const missingErr = await rejectsCode(() => host.enable('user'), 'plugin_dependency_missing', 409)
  assert.equal((missingErr.details as { dependency: string }).dependency, 'missing-dep')

  await host.register(def('disabled-dep'), { enabled: false })
  const offErr = await rejectsCode(() => host.enable('user2'), 'plugin_dependency_not_enabled', 409)
  assert.equal((offErr.details as { dependency: string }).dependency, 'disabled-dep')
  assert.equal(host.get('user2')?.enabled, false)

  await host.register(def('enabled-dep'), { enabled: true })
  await host.enable('user3')
  assert.equal(host.get('user3')?.enabled, true)
  assert.equal(host.get('user3')?.status, 'active')

  await rejectsCode(() => host.register(def('eager', ['not-there']), { enabled: true }), 'plugin_dependency_missing', 409)
  assert.equal(host.list().some((s) => s.id === 'eager'), false)
  await host.register(def('late-dep'), { enabled: true })
  await host.register(def('eager', ['late-dep']), { enabled: true })
  assert.equal(host.get('eager')?.enabled, true)
})

test('startup barrier prepares/starts topologically, stops in reverse, and supports hot enable', async (t) => {
  const order: string[] = []
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-', deferServices: true })
  await host.register(svcDef('first', 'first', order, { withPrepare: true }))
  await host.register(svcDef('mid', 'mid', order, { dependencies: ['first'], withPrepare: true }))
  await host.register(svcDef('independent-a', 'ia', order, { withPrepare: true }))
  await host.register(svcDef('independent-b', 'ib', order, { withPrepare: true }))
  await host.register(svcDef('last', 'last', order, { dependencies: ['mid'], withPrepare: true }))
  await host.start()

  assert.ok(order.slice(0, 5).every((e) => e.startsWith('prepare:')))
  assert.ok(order.indexOf('prepare:first') < order.indexOf('prepare:mid') && order.indexOf('prepare:mid') < order.indexOf('prepare:last'))
  assert.ok(order.indexOf('start:first') < order.indexOf('start:mid') && order.indexOf('start:mid') < order.indexOf('start:last'))
  assert.ok(order.indexOf('prepare:ia') < order.indexOf('prepare:ib'))

  await host.stop()
  assert.deepEqual(order.filter((e) => e.startsWith('stop:')).map((e) => e.slice(5)), ['last', 'mid', 'ib', 'ia', 'first'])

  const hotOrder: string[] = []
  const { host: hotHost } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-' })
  await hotHost.register(svcDef('base', 'base', hotOrder))
  await hotHost.register(svcDef('top', 'top', hotOrder, { dependencies: ['base'] }))
  await hotHost.enable('top')
  assert.deepEqual(hotOrder, ['start:base', 'start:top'])
})

test('dependency protection: transitive plugin_in_use, forced disable marking failed, recovery, and unregister rules', async (t) => {
  const { host, eventPayloads } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-' })
  await host.register(def('base'), { enabled: true })
  await host.register(def('mid', ['base']), { enabled: true })
  await host.register(def('top', ['mid']), { enabled: true })

  const err = await rejectsCode(() => host.disable('base'), 'plugin_in_use', 409)
  const usages = (err.details as { usages: Array<{ kind: string; id: string }> }).usages
  assert.deepEqual(usages.map((u) => u.id).sort(), ['mid', 'top'])
  assert.ok(usages.every((u) => u.kind === 'plugin_dependency'))
  assert.equal(host.get('base')?.enabled, true)

  await host.disable('top')
  eventPayloads.length = 0
  await host.disable('base', { force: true })
  assert.equal(host.get('base')?.enabled, false)
  const mid = host.get('mid')!
  assert.equal(mid.enabled, true)
  assert.equal(mid.status, 'failed')
  assert.equal(mid.error?.code, 'plugin_dependency_not_enabled')
  assert.ok(changedPayloadsOf(eventPayloads).some((e) => e.plugin.id === 'mid'))

  // Recovery path clears error
  await host.disable('mid')
  await host.enable('base')
  await host.enable('mid')
  assert.equal(host.get('mid')?.status, 'active')
  assert.equal(host.get('mid')?.error, undefined)

  // Failed dependent still blocks unregistering base; unregister succeeds once disabled, then enable fails missing
  await host.disable('base', { force: true })
  await rejectsCode(() => host.unregister('base'), 'plugin_in_use', 409)
  await host.disable('mid')
  await host.unregister('base')
  assert.equal(host.get('base'), undefined)
  await rejectsCode(() => host.enable('mid'), 'plugin_dependency_missing', 409)
})

test('failed-while-enabled dependent clears clientHashes, ui, capabilities, manifest, and public docs until recovered', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-plugin-deps-')
  const clientRoot = join(dataDir, 'dep-client')
  mkdirSync(clientRoot, { recursive: true })
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function DepScreen() { return "dep-ok"; }\n')

  const { host, eventPayloads } = await openTestPluginHost(t, { dataDir, config: new MemoryConfigStore() })
  await host.register(def('base'), { enabled: true })
  await host.register({
    id: 'user',
    dependencies: ['base'],
    clientRoot,
    definePlugin: (ctx) => {
      ctx.configSchema({ type: 'object', additionalProperties: false, properties: { refreshMs: { type: 'number', default: 1_000 } } })
      ctx.doc('state', { ok: true }, { public: true })
      ctx.ui.screen({ id: 'main', label: 'Dep Main', client: { module: 'index.tsx', export: 'DepScreen' } })
      ctx.action({ id: 'ping', description: 'ping dep', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }, handler: () => ({ ok: true }) })
      ctx.tool({ name: 'dep_tool', description: 'dep tool', inputSchema: { type: 'object', additionalProperties: false }, execute: () => ({ content: [{ type: 'text', text: 'ok' }] }) })
      ctx.route({ method: 'GET', path: '/health', handler: () => new Response('ok') })
      ctx.hook.onInput(() => ({ action: 'continue' }))
    },
  }, { enabled: true })

  // Active pre-check
  const active = host.get('user')!
  assert.equal(active.status, 'active')
  assert.ok(active.clientHashes?.['index.tsx'])
  assert.deepEqual([active.hooks, active.actions, active.tools], [['input'], ['ping'], ['dep_tool']])
  assert.equal(host.listUi().filter((u) => u.pluginId === 'user').length, 1)
  assert.equal(host.listTools().filter((x) => x.sourcePluginId === 'user').length, 1)
  assert.equal(host.listActions().filter((a) => a.pluginId === 'user').length, 1)
  assert.equal(host.listRoutes().filter((r) => r.pluginId === 'user').length, 1)
  assert.equal(host.listPublicDocs().filter((d) => d.pluginId === 'user').length, 1)
  assert.deepEqual(host.getPublicDoc('user', 'state').value, { ok: true })
  assert.ok((await host.getClientModule('user', 'index.tsx')).contentHash)

  // Force-disable base -> failed-while-enabled hides all runtime surfaces
  eventPayloads.length = 0
  await host.disable('base', { force: true })
  const failedChanged = changedPayloadsOf(eventPayloads)
    .find((e) => e.plugin.id === 'user')!
  assert.ok(failedChanged)
  for (const s of [host.get('user')!, host.list().find((p) => p.id === 'user')!, failedChanged.plugin]) {
    assert.equal(s.enabled, true)
    assert.equal(s.status, 'failed')
    assert.equal(s.error?.code, 'plugin_dependency_not_enabled')
    assert.equal(s.clientHashes, undefined)
    assert.deepEqual([s.hooks, s.actions, s.tools], [[], [], []])
    assert.deepEqual(s.publicConfig, { refreshMs: 1_000 })
  }
  assert.deepEqual(failedChanged.ui, [])
  assert.deepEqual(host.listUi().filter((u) => u.pluginId === 'user'), [])
  assert.deepEqual(host.listTools().filter((x) => x.sourcePluginId === 'user'), [])
  assert.deepEqual(host.listActions().filter((a) => a.pluginId === 'user'), [])
  assert.deepEqual(host.listRoutes().filter((r) => r.pluginId === 'user'), [])
  assert.deepEqual(host.listPublicDocs().filter((d) => d.pluginId === 'user'), [])
  await rejectsCode(async () => host.getPublicDoc('user', 'state'), 'plugin_doc_not_found', 404)
  await rejectsCode(() => host.getClientModule('user', 'index.tsx'), 'plugin_client_unavailable', 409)
  await rejectsCode(() => host.invokeAction('user', 'ping', {}), 'plugin_disabled', 409)
  await rejectsCode(async () => host.prepareAction('user', 'ping', {}), 'plugin_disabled', 409)
  await rejectsCode(() => host.executeTool('dep_tool', {}, { conversationId: 1 }), 'plugin_disabled', 409)

  const m = host.getManifest('user')
  assert.equal(m.enabled, true)
  assert.equal(m.status, 'failed')
  assert.equal(m.error?.code, 'plugin_dependency_not_enabled')
  assert.deepEqual(m.dependencies, ['base'])
  assert.deepEqual([m.hooks, m.actions, m.tools, m.ui, m.routes, m.docs, m.providers, m.services, m.clientModules], [[], [], [], [], [], [], [], [], []])
  assert.deepEqual(m.configFields.map((f) => f.key), ['refreshMs'])

  // setConfig while failed preserves failed projection
  eventPayloads.length = 0
  await host.setConfig('user', { refreshMs: 2_500 })
  const cfgChanged = changedPayloadsOf(eventPayloads).at(-1)!
  assert.equal(cfgChanged.plugin.status, 'failed')
  assert.equal(cfgChanged.plugin.clientHashes, undefined)
  assert.deepEqual(cfgChanged.plugin.publicConfig, { refreshMs: 2_500 })
  assert.deepEqual(cfgChanged.ui, [])

  // Recovery restores all surfaces
  await host.disable('user')
  await host.enable('base')
  await host.enable('user')
  const rec = host.get('user')!
  assert.equal(rec.status, 'active')
  assert.equal(rec.error, undefined)
  assert.ok(rec.clientHashes?.['index.tsx'])
  assert.deepEqual([rec.hooks, rec.actions, rec.tools], [['input'], ['ping'], ['dep_tool']])
  assert.equal(host.listUi().filter((u) => u.pluginId === 'user').length, 1)
  assert.equal(host.listPublicDocs().filter((d) => d.pluginId === 'user').length, 1)
  assert.ok((await host.getClientModule('user', 'index.tsx')).contentHash)
})

test('concurrent mixed register/enable/disable operations settle cleanly without deadlocks', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-' })
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, (_, i) => host.register(def(`p${i}`, [`p${(i + 1) % 6}`]), { enabled: false })),
  )
  assert.ok(results.filter((r) => r.status === 'rejected').length >= 1)
  assert.equal(results.length, 6)

  const { host: h2 } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-' })
  await h2.register(def('a0'), { enabled: false })
  await h2.register(def('b0', ['a0']), { enabled: false })
  await h2.register(def('c0', ['b0']), { enabled: false })
  const settled = await Promise.allSettled([h2.enable('a0'), h2.enable('b0'), h2.enable('c0'), h2.disable('a0')])
  assert.equal(settled.length, 4)
})

test('reconcile phase: hard + soft topological order, idempotency, zero hard coupling, restart, and hot enable', async (t) => {
  const order: string[] = []
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-', deferServices: true })

  await host.register(svcDef('peer:consumer', 'consumer', order, { withPrepare: true, withReconcile: true, reconcileAfter: ['peer:provider', 'peer:absent', 'peer:disabled'] }))
  await host.register(
    def('peer:disabled', undefined, (ctx) => {
      ctx.configSchema({ type: 'object', additionalProperties: false, properties: { mode: { type: 'string', default: 'a', enum: ['a', 'b'] } } })
      ctx.service({ id: 'disabled-svc', start() { order.push('start:disabled') }, reconcile() { order.push('reconcile:disabled') }, stop() {} })
    }),
    { enabled: false },
  )
  await host.register(svcDef('peer:provider', 'provider', order, { withPrepare: true, withReconcile: true }))
  await host.register(svcDef('peer:dependent', 'dependent', order, { dependencies: ['peer:consumer'], withPrepare: true, withReconcile: true }))

  await rejectsCode(() => host.reconcile(), 'plugin_host_not_started', 409)
  await host.start()
  await host.reconcile()
  await host.reconcile()
  assert.deepEqual(order, [
    'prepare:consumer', 'prepare:provider', 'prepare:dependent',
    'start:consumer', 'start:provider', 'start:dependent',
    'reconcile:provider', 'reconcile:consumer', 'reconcile:dependent',
  ])

  assert.deepEqual(host.getConfigSchema('peer:disabled'), { type: 'object', additionalProperties: false, properties: { mode: { type: 'string', enum: ['a', 'b'], default: 'a' } } })
  assert.deepEqual(host.getManifest('peer:disabled').configFields, [
    { key: 'mode', path: ['mode'], type: 'string', secret: false, required: false, enum: ['a', 'b'], default: 'a' },
  ])

  // Soft reconcileAfter creates no hard coupling
  await host.disable('peer:provider')
  assert.equal(host.get('peer:provider')?.enabled, false)
  assert.equal(host.get('peer:consumer')?.status, 'active')

  order.length = 0
  await host.stop()
  await host.start()
  await host.reconcile()
  assert.deepEqual(order, ['stop:dependent', 'stop:consumer', 'start:consumer', 'start:dependent', 'reconcile:consumer', 'reconcile:dependent'])

  order.length = 0
  await host.enable('peer:disabled')
  assert.deepEqual(order, ['start:disabled', 'reconcile:disabled'])
})

test('services validate all lifecycle callbacks at registration and retain their receiver', async (t) => {
  const { host } = await openTestPluginHost(t, { deferServices: true })
  for (const field of ['start', 'stop', 'inUse']) {
    await rejectsCode(host.register(def(`bad:${field}`, undefined, ctx => {
      ctx.service({ id: 'svc', start() {}, stop() {}, [field]: 'invalid' })
    })), 'invalid_service_spec', 400)
  }
  class Service {
    id = 'svc'
    #calls: string[] = []
    prepare() { this.#calls.push('prepare') }
    start() { this.#calls.push('start') }
    reconcile() { this.#calls.push('reconcile') }
    inUse() { this.#calls.push('inUse'); return [] }
    stop() { this.#calls.push('stop') }
    calls() { return this.#calls }
  }
  const service = new Service()
  await host.register(def('class:svc', undefined, ctx => ctx.service(service)))
  await host.start()
  await host.reconcile()
  await host.disable('class:svc')
  assert.deepEqual(service.calls(), ['prepare', 'start', 'reconcile', 'inUse', 'stop'])
})

test('reconcile validates specs, rejects cycles, and isolates external reconcile failures', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-', deferServices: true })
  await rejectsCode(() => host.register(def('bad:fn', undefined, (ctx) => { ctx.service({ id: 's', start() {}, stop() {}, reconcile: 'nope' as unknown as () => void }) })), 'invalid_service_spec', 400)
  await rejectsCode(() => host.register(def('bad:after', undefined, (ctx) => { ctx.service({ id: 's', start() {}, stop() {}, reconcileAfter: ['bad@^1'] }) })), 'invalid_service_spec', 400)
  await rejectsCode(() => host.register(def('bad:self', undefined, (ctx) => { ctx.service({ id: 's', start() {}, stop() {}, reconcileAfter: ['bad:self'] }) })), 'plugin_dependency_cycle', 409)

  const { host: cycHost } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-', deferServices: true })
  await cycHost.register(svcDef('cyc:a', 'a', [], { reconcileAfter: ['cyc:b'], withReconcile: true }))
  await cycHost.register(svcDef('cyc:b', 'b', [], { reconcileAfter: ['cyc:a'], withReconcile: true }))
  await cycHost.start()
  await rejectsCode(() => cycHost.reconcile(), 'plugin_dependency_cycle', 409)

  const ran: string[] = []
  await host.register(svcDef('ext:bad-reconcile', 'ext', ran, { failReconcile: 'external reconcile boom' }), { isolateFailure: true })
  await host.register(svcDef('builtin:good-reconcile', 'good', ran, { withReconcile: true }))
  await host.start()
  await host.reconcile()
  assert.deepEqual(ran.filter((e) => e.startsWith('reconcile:')), ['reconcile:good'])
  assert.equal(host.get('ext:bad-reconcile')?.status, 'failed')
  assert.equal(host.get('ext:bad-reconcile')?.error?.code, 'plugin_service_reconcile_failed')
})

test('start barrier rollback stops started plugins in reverse after isolated failures and re-checks deps', async (t) => {
  // Case 1: isolated failure mid-list followed by built-in + isolated started plugins before built-in failure
  const { host: h1 } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-', deferServices: true })
  const e1: string[] = []
  await h1.register(svcDef('builtin:a', 'a', e1))
  await h1.register(svcDef('ext:b-fail', 'b', e1, { withPrepare: true, failStart: 'isolated start boom' }), { isolateFailure: true })
  await h1.register(svcDef('builtin:c', 'c', e1))
  await h1.register(svcDef('ext:d-ok', 'd', e1), { isolateFailure: true })
  await h1.register(svcDef('builtin:e-fail', 'e', e1, { failStart: 'builtin start boom' }))
  await rejectsCode(() => h1.start(), 'plugin_service_start_failed', 500)
  assert.equal(h1.get('ext:b-fail')?.status, 'failed')
  assert.equal(h1.get('ext:b-fail')?.error?.code, 'plugin_service_start_failed')
  assert.deepEqual(e1, ['prepare:b', 'start:a', 'start:b-fail', 'start:c', 'start:d', 'start:e-fail', 'stop:d', 'stop:c', 'stop:a'])

  // Case 2: isolated failure is first, followed by started built-in then failing built-in
  const { host: h2 } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-', deferServices: true })
  const e2: string[] = []
  await h2.register(svcDef('ext:first-fail', '1', e2, { failStart: 'first isolated fail' }), { isolateFailure: true })
  await h2.register(svcDef('builtin:second-ok', '2', e2))
  await h2.register(svcDef('builtin:third-fail', '3', e2, { failStart: 'third builtin fail' }))
  await rejectsCode(() => h2.start(), 'plugin_service_start_failed', 500)
  assert.equal(h2.get('ext:first-fail')?.status, 'failed')
  assert.deepEqual(e2, ['start:1-fail', 'start:2', 'start:3-fail', 'stop:2'])

  // Case 3: isolated base failure skips dependent start & reconcile
  const { host: h3 } = await openTestPluginHost(t, { prefix: 'helmx-plugin-deps-', deferServices: true })
  const trace: string[] = []
  await h3.register(svcDef('ext:iso-base', 'base', trace, { failStart: 'base start failed', withReconcile: true }), { isolateFailure: true })
  await h3.register(svcDef('ext:iso-dep', 'dep', trace, { dependencies: ['ext:iso-base'], withReconcile: true }), { isolateFailure: true })
  await h3.start()
  assert.deepEqual(trace, ['start:base-fail'])
  assert.equal(h3.get('ext:iso-base')?.status, 'failed')
  assert.equal(h3.get('ext:iso-dep')?.status, 'failed')
  assert.equal(h3.get('ext:iso-dep')?.error?.code, 'plugin_dependency_not_enabled')
})
