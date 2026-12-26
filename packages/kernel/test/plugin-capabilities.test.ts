/** Typed capability registry (`ctx.provide`/`ctx.consume`/`ctx.onCapabilityChanged`) and `helmx.model-tiers` tests. */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import type { ModelTiersCapability, ModelTierSpec } from '@helmx/protocol'
import { makeTestPlugin, openTestPluginHost } from './helpers/plugin-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

test('ctx.provide / ctx.consume: typed sharing, manual release, disable/re-enable, and disabled/rollback zero-leak', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-cap-basic-' })
  interface Greeter { greet(name: string): string }

  const changes: number[] = []
  const unsub = host.onCapabilityChanged('demo.greeter', () => {
    changes.push(host.consumeCapability<Greeter>('demo.greeter').length)
  })

  let releaseA!: () => void
  await host.register(makeTestPlugin('p:alpha', (ctx) => { releaseA = ctx.provide<Greeter>('demo.greeter', { greet: (n) => `hi ${n}` }) }))
  assert.deepEqual(changes, [1])
  await host.register(makeTestPlugin('p:beta', (ctx) => { ctx.provide<Greeter>('demo.greeter', { greet: (n) => `hello ${n}` }) }))
  assert.deepEqual(changes, [1, 2])

  await host.register(
    makeTestPlugin('p:consumer', (ctx) => {
      ctx.action({
        id: 'run',
        description: 'run greeters',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'object', properties: { out: { type: 'array', items: { type: 'string' } } }, required: ['out'] },
        handler: () => ({ out: ctx.consume<Greeter>('demo.greeter').map((e) => `${e.pluginId}:${e.impl.greet('world')}`) }),
      })
    }),
  )
  assert.deepEqual(((await host.invokeAction('p:consumer', 'run', {})) as { out: string[] }).out, ['p:alpha:hi world', 'p:beta:hello world'])

  const ids = () => host.consumeCapability<Greeter>('demo.greeter').map((e) => e.pluginId)
  releaseA(); releaseA()
  assert.deepEqual(changes, [1, 2, 1])
  assert.deepEqual(ids(), ['p:beta'])

  await host.disable('p:beta')
  assert.deepEqual(changes, [1, 2, 1, 0])
  assert.deepEqual(ids(), [])

  await host.enable('p:beta')
  assert.deepEqual(changes, [1, 2, 1, 0, 1])
  assert.deepEqual(ids(), ['p:beta'])

  const before = changes.length
  await host.register(makeTestPlugin('p:disabled', (ctx) => { ctx.provide<Greeter>('demo.greeter', { greet: () => 'ghost' }) }), { enabled: false })
  assert.equal(changes.length, before)
  assert.deepEqual(ids(), ['p:beta'])

  await rejectsCode(
    () => host.register(makeTestPlugin('p:crash', (ctx) => { ctx.provide<Greeter>('demo.greeter', { greet: () => 'crash' }); throw new Error('define boom') })),
    'plugin_registration_failed',
  )
  assert.equal(changes.length, before)
  assert.deepEqual(ids(), ['p:beta'])
  unsub()
})

test('ctx.provide / ctx.consume: capabilityId validation, null impl, epoch guards, and force-disable dependent hiding', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-cap-guards-' })
  const badIds = ['', 'Upper.case', '.leading-dot', '-leading-dash', 'bad:colon', 'bad/slash', 'a'.repeat(65)]
  for (const [i, badId] of badIds.entries()) {
    throwsCode(() => host.consumeCapability(badId), 'invalid_capability_id', 400)
    await rejectsCode(() => host.register(makeTestPlugin(`p:bad-${i}`, (ctx) => { ctx.provide(badId, { ok: true }) })), 'invalid_capability_id', 400)
  }
  await rejectsCode(() => host.register(makeTestPlugin('p:null-impl', (ctx) => { ctx.provide('demo.valid', null) })), 'invalid_capability_impl', 400)

  let staleProvide!: <T>(id: string, impl: T) => () => void
  let staleConsume!: <T>(id: string) => ReadonlyArray<{ pluginId: string; impl: T }>
  await host.register(makeTestPlugin('p:epoch', (ctx) => { staleProvide = ctx.provide; staleConsume = ctx.consume }))
  await host.disable('p:epoch')
  throwsCode(() => staleProvide('demo.after-disable', { ok: true }), 'plugin_context_expired', 409)
  throwsCode(() => staleConsume('demo.after-disable'), 'plugin_context_expired', 409)

  let depEvents = 0
  host.onCapabilityChanged('demo.dep-cap', () => { depEvents += 1 })
  await host.register(makeTestPlugin('p:base'))
  await host.register(makeTestPlugin('p:dependent', (ctx) => { ctx.provide('demo.dep-cap', { ok: true }) }, { dependencies: ['p:base'] }))
  assert.equal(host.consumeCapability('demo.dep-cap').length, 1)
  const beforeForce = depEvents
  await host.disable('p:base', { force: true })
  assert.equal(host.consumeCapability('demo.dep-cap').length, 0)
  assert.ok(depEvents > beforeForce)
})

test('KernelRuntime ModelRegistry consumes helmx.model-tiers (mount, onChanged realign, conflict 409, disable unmount)', async (t) => {
  const faux = fauxProvider({
    provider: 'faux-cap',
    models: [
      { id: 'fast', name: 'Fast', reasoning: true },
      { id: 'smart', name: 'Smart', reasoning: true },
    ],
  })
  const kernel = await openTestRuntime(t, { prefix: 'helmx-cap-tiers-', useFaux: false, model: 'faux-cap/fast', providers: [faux.provider] })

  let catalogReads = 0
  let currentTiers: Record<string, ModelTierSpec> = {
    worker: { model: 'faux-cap/fast', thinkingLevel: 'low', description: 'Fast worker' },
  }
  const listeners = new Set<() => Promise<void> | void>()

  await kernel.plugins.register(
    makeTestPlugin('test:tiers-provider', (ctx) => {
      ctx.provide<ModelTiersCapability>('helmx.model-tiers', {
        getTiers: () => { catalogReads += 1; return currentTiers },
        onChanged: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      })
    }),
  )

  const readsBefore = catalogReads
  assert.equal(kernel.models.resolveModelRef('tier/worker').canonicalRef, 'faux-cap/fast')
  assert.equal(catalogReads - readsBefore, 1, 'tier lookup must use one snapshot for ownership and resolution')
  const catalog = await kernel.models.listModels()
  assert.deepEqual(
    catalog.modelTiers?.map((tier) => ({ id: tier.id, model: tier.model, thinkingLevel: tier.thinkingLevel })),
    [{ id: 'worker', model: 'faux-cap/fast', thinkingLevel: 'low' }],
  )
  const profile = await kernel.profiles.get('assistant')
  assert.ok(profile)
  await kernel.profiles.save({ ...profile, model: 'tier/worker' })
  const inherited = await kernel.conversations.createConversation({ title: 'inherits-tier' })
  assert.equal(inherited.model, 'faux-cap/fast')
  assert.equal(inherited.thinkingLevel, 'low')

  currentTiers = { worker: { model: 'faux-cap/smart', thinkingLevel: 'high', description: 'Upgraded worker' } }
  for (const listener of [...listeners]) await listener()
  assert.equal(kernel.conversations.getConversation(inherited.id).model, 'faux-cap/smart')
  assert.equal(kernel.conversations.getConversation(inherited.id).thinkingLevel, 'high')

  await kernel.plugins.register(
    makeTestPlugin('test:tiers-conflict', (ctx) => {
      ctx.provide<ModelTiersCapability>('helmx.model-tiers', { getTiers: () => ({ worker: { model: 'faux-cap/fast' } }) })
    }),
  )
  await rejectsCode(() => kernel.models.listModels(), 'model_tier_conflict', 409)
  await kernel.plugins.disable('test:tiers-conflict')

  await kernel.plugins.disable('test:tiers-provider')
  assert.equal(listeners.size, 0)
  assert.equal((await kernel.models.listModels()).modelTiers, undefined)
})

test('ctx.onCapabilityChanged: notifications, idempotent unsub, auto-release, epoch guard, rollback, and validation', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-cap-onchanged-' })
  const events: Array<{ at: string; providers: string[] }> = []
  let manualUnsub!: () => void
  let staleOnChanged!: (id: string, fn: () => void) => () => void

  await host.register(
    makeTestPlugin('p:watcher', (ctx) => {
      staleOnChanged = ctx.onCapabilityChanged
      ctx.onCapabilityChanged('demo.watch', () => {
        events.push({ at: 'auto', providers: ctx.consume<{ ok: true }>('demo.watch').map((e) => e.pluginId) })
      })
      manualUnsub = ctx.onCapabilityChanged('demo.watch', () => {
        events.push({ at: 'manual', providers: ctx.consume<{ ok: true }>('demo.watch').map((e) => e.pluginId) })
      })
    }),
  )

  await host.register(makeTestPlugin('p:src', (ctx) => { ctx.provide('demo.watch', { ok: true }) }))
  assert.deepEqual(events, [{ at: 'auto', providers: ['p:src'] }, { at: 'manual', providers: ['p:src'] }])

  manualUnsub(); manualUnsub()
  await host.disable('p:src')
  assert.deepEqual(events.slice(2), [{ at: 'auto', providers: [] }])

  await host.disable('p:watcher')
  const countBefore = events.length
  await host.enable('p:src')
  assert.equal(events.length, countBefore)
  throwsCode(() => staleOnChanged('demo.watch', () => {}), 'plugin_context_expired', 409)

  let leakedCalls = 0
  await rejectsCode(
    () => host.register(makeTestPlugin('p:rollback-watch', (ctx) => { ctx.onCapabilityChanged('demo.watch', () => { leakedCalls += 1 }); throw new Error('define boom') })),
    'plugin_registration_failed',
  )
  await host.register(makeTestPlugin('p:disabled-watch', (ctx) => { ctx.onCapabilityChanged('demo.watch', () => { leakedCalls += 1 }) }), { enabled: false })
  await host.disable('p:src')
  await host.enable('p:src')
  assert.equal(leakedCalls, 0)

  await rejectsCode(() => host.register(makeTestPlugin('p:bad-cap-id', (ctx) => { ctx.onCapabilityChanged('Bad:Id', () => {}) })), 'invalid_capability_id', 400)
  await rejectsCode(
    () => host.register(makeTestPlugin('p:bad-cap-fn', (ctx) => { ctx.onCapabilityChanged('demo.watch', 'not-a-fn' as unknown as () => void) })),
    'invalid_capability_listener',
    400,
  )
})
