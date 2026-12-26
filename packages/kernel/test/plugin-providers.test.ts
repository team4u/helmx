/** Lifecycle tests for `ctx.provider` declaration, mounting, unmounting, preflight, and rollback. */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { HelmxError, type HelmxPluginContext, type PluginDefinition } from '@helmx/protocol'
import type { Provider } from '@earendil-works/pi-ai'
import type { PluginProviderPort } from '../src/plugins/index.js'
import { createBarrier, type CleanupRegistrar } from './helpers.js'
import { makeTestPlugin, openTestPluginHost } from './helpers/plugin-fixture.js'

function makeProvider(id: string): Provider {
  return {
    id,
    name: `Provider ${id}`,
    auth: { apiKey: { name: `${id} key`, resolve: async () => undefined } },
    getModels: () => [],
    stream: () => { throw new Error('fake provider does not implement stream') },
    streamSimple: () => { throw new Error('fake provider does not implement streamSimple') },
  } as unknown as Provider
}

class FakeProviderRegistry implements PluginProviderPort {
  calls: Array<{ op: 'register' | 'unregister' | 'assertIdle'; providerId?: string; pluginId: string }> = []
  mounted = new Map<string, string>()
  failRegisterOn: string | null = null
  failUnregisterOn: string | null = null
  busyOwners = new Set<string>()

  async register(provider: Provider, pluginId: string): Promise<() => Promise<void>> {
    if (provider.id === this.failRegisterOn) {
      throw new HelmxError('provider_register_conflict', `provider ${provider.id} rejected on mount`, 409)
    }
    this.calls.push({ op: 'register', providerId: provider.id, pluginId })
    this.mounted.set(provider.id, pluginId)
    return async () => {
      if (provider.id === this.failUnregisterOn) {
        throw new HelmxError('provider_unregister_rejected', `provider ${provider.id} rejected on unmount`, 409)
      }
      this.calls.push({ op: 'unregister', providerId: provider.id, pluginId })
      this.mounted.delete(provider.id)
    }
  }

  assertIdle(pluginId: string): void {
    this.calls.push({ op: 'assertIdle', pluginId })
    if (this.busyOwners.has(pluginId)) {
      throw new HelmxError('provider_stream_in_flight', `plugin ${pluginId} providers still busy`, 409)
    }
  }
}

function providers(id: string, names: readonly string[], setup?: (ctx: HelmxPluginContext) => void): PluginDefinition {
  return makeTestPlugin(id, ctx => {
    for (const name of names) ctx.provider(makeProvider(name))
    setup?.(ctx)
  }, { name: id })
}

async function openProviderHost(t: CleanupRegistrar, failRegisterOn: string | null = null) {
  const registry = new FakeProviderRegistry()
  registry.failRegisterOn = failRegisterOn
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: registry })
  return { host, registry }
}

test('provider declarations missing required shape or duplicating id are rejected explicitly', async (t) => {
  const { host } = await openProviderHost(t)
  for (const over of [{ name: undefined }, { auth: {} }, { streamSimple: undefined }]) {
    await rejectsCode(
      () => host.register(makeTestPlugin('test:bad', (ctx) => { ctx.provider({ ...makeProvider('bad'), ...over } as unknown as Provider) })),
      'invalid_provider_spec',
    )
  }
  const p = makeProvider('dup')
  await rejectsCode(
    () => host.register(makeTestPlugin('test:dup', (ctx) => { ctx.provider(p); ctx.provider({ ...p, name: 'again' }) })),
    'duplicate_provider',
  )
})

for (const [id, names, busy] of [
  ['test:magpie', ['magpie-a', 'magpie-b'], false],
  ['test:busy', ['busy-p'], true],
] as const) {
  test(`${id} idle preflight, reverse unmount and remount`, async t => {
    const { host, registry } = await openProviderHost(t)
    const events: string[] = []
    const mounted = names.map(name => [name, id])
    await host.register(providers(id, names, ctx => {
      ctx.service({ id: 'svc', start() { events.push('start') }, stop() { events.push('stop') } })
    }))
    const calls = () => registry.calls.map(c => `${c.op}:${c.providerId ?? ''}`)
    const registered = names.map(name => `register:${name}`)
    assert.deepEqual(calls(), registered)
    assert.deepEqual([...registry.mounted], mounted)
    if (busy) {
      registry.busyOwners.add(id)
      await rejectsCode(host.disable(id), 'provider_stream_in_flight', 409)
      assert.deepEqual([...registry.mounted], mounted)
      assert.equal(host.get(id)?.enabled, true)
      registry.busyOwners.delete(id)
    }
    assert.deepEqual(events, ['start'])
    await host.disable(id)
    assert.deepEqual(events, ['start', 'stop'])
    assert.equal(registry.mounted.size, 0)
    const stopped = [...registered, ...Array(busy ? 3 : 2).fill('assertIdle:'), ...[...names].reverse().map(n => `unregister:${n}`)]
    assert.deepEqual(calls(), stopped)
    await host.enable(id)
    assert.deepEqual(events, ['start', 'stop', 'start'])
    assert.deepEqual(calls(), [...stopped, ...registered])
    assert.deepEqual([...registry.mounted], mounted)
  })
}

test('default-disabled registration skips mounting while keeping configSchema, and fails 501 on enable without port', async (t) => {
  const { host, registry } = await openProviderHost(t)
  const schema = { type: 'object', additionalProperties: false, properties: { token: { type: 'string', 'x-helmx': { secret: true } } } }
  await host.register(makeTestPlugin('test:off', ctx => {
    ctx.configSchema(schema)
    ctx.provider(makeProvider('off-a'))
  }), { enabled: false })
  assert.equal(registry.calls.length, 0)
  assert.equal(registry.mounted.size, 0)
  assert.equal(host.get('test:off')?.enabled, false)
  assert.deepEqual(host.getConfigSchema('test:off'), schema)

  const { host: noPortHost } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-' })
  await noPortHost.register(providers('test:noport', ['nop-a']), { enabled: false })
  await rejectsCode(() => noPortHost.enable('test:noport'), 'provider_port_unavailable', 501)
  assert.equal(noPortHost.get('test:noport')?.enabled, false)
})

test('service.start runs after provider mounting and capabilities stay hidden until mount commits atomically', async (t) => {
  const { host, registry } = await openProviderHost(t)
  const seen: string[] = []
  await host.register(
    makeTestPlugin('test:order', (ctx) => {
      ctx.provider(makeProvider('first'))
      ctx.service({ id: 'boot', start: () => { seen.push(...registry.mounted.keys()) }, stop: () => {} })
    }),
  )
  assert.deepEqual(seen, ['first'])

  const mountGate = createBarrier(t)
  const { host: gatedHost } = await openTestPluginHost(t, {
    prefix: 'helmx-plugin-providers-',
    providers: { register: async () => { await mountGate.wait(); return async () => {} } },
  })
  const registering = gatedHost.register(
    makeTestPlugin('p:late-mount', (ctx) => {
      ctx.provider(makeProvider('late-provider'))
      ctx.action({
        id: 'ping',
        description: 'probe action',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'], additionalProperties: false },
        handler: () => ({ pong: true }),
      })
    }),
    { enabled: true },
  )
  await mountGate.entered
  assert.deepEqual(gatedHost.listActions().filter((a) => a.pluginId === 'p:late-mount'), [])
  assert.equal(gatedHost.get('p:late-mount')?.enabled, false)
  mountGate.release()
  await registering
  assert.equal(gatedHost.listActions().filter((a) => a.pluginId === 'p:late-mount').length, 1)
  assert.deepEqual(await gatedHost.invokeAction('p:late-mount', 'ping', {}), { pong: true })
})

test('mount and service.start failures roll back mounted providers in reverse order and preserve error codes', async (t) => {
  for (const [id, names, failMount, code, expected] of [
    ['test:svc-fail', ['p1', 'p2'], null, 'plugin_service_start_failed', ['register:p1', 'register:p2', 'unregister:p2', 'unregister:p1']],
    ['test:second-fail', ['first', 'second'], 'second', 'provider_register_conflict', ['register:first', 'unregister:first']],
  ] as const) {
    const { host, registry } = await openProviderHost(t, failMount)
    const plugin = providers(id, names, ctx => {
      if (!failMount) ctx.service({ id: 'boom', start: () => { throw new Error('start explode') }, stop: () => {} })
    })
    await rejectsCode(() => host.register(plugin), code)
    assert.equal(registry.mounted.size, 0)
    assert.deepEqual(registry.calls.map((c) => `${c.op}:${c.providerId}`), expected)
    assert.equal(host.list().length, 0)
  }
})

test('expired ctx (old epoch) rejects provider declarations across disable/re-enable cycles', async (t) => {
  const { host, registry } = await openProviderHost(t)
  let stolen!: (p: Provider) => void
  await host.register(makeTestPlugin('test:stale', (ctx) => { stolen = (p) => ctx.provider(p); ctx.provider(makeProvider('live')) }))
  await host.disable('test:stale')
  throwsCode(() => stolen(makeProvider('ghost')), 'plugin_context_closed')
  assert.equal(registry.mounted.size, 0)

  await host.enable('test:stale')
  await host.disable('test:stale')
  throwsCode(() => stolen(makeProvider('ghost2')), 'plugin_context_closed')
  assert.equal(registry.mounted.size, 0)
  assert.ok(!registry.calls.some((c) => c.providerId === 'ghost' || c.providerId === 'ghost2'))
})

test('unregister preflights and unmounts in reverse', async t => {
  const { host: h2, registry: reg2 } = await openProviderHost(t)
  await h2.register(providers('test:unreg', ['u1', 'u2']))
  await h2.unregister('test:unreg')
  assert.deepEqual(reg2.calls.map((c) => `${c.op}:${c.providerId ?? ''}`), [
    'register:u1', 'register:u2', 'assertIdle:', 'assertIdle:', 'unregister:u2', 'unregister:u1',
  ])
  assert.equal(reg2.mounted.size, 0)
  assert.equal(h2.list().length, 0)
})

test('unmount failure aggregates diagnostics; optional port and optional assertIdle degrade cleanly', async (t) => {
  const { host, registry } = await openProviderHost(t)
  await host.register(providers('test:unreg-fail', ['sticky']))
  registry.failUnregisterOn = 'sticky'
  const err = await rejectsCode(() => host.disable('test:unreg-fail'), 'plugin_provider_unregister_failed')
  const details = err.details as { providerErrors?: Array<{ providerId: string }>; unregisterErrors?: Array<{ providerId: string }> }
  assert.ok((details.providerErrors ?? details.unregisterErrors)?.some((e) => e.providerId === 'sticky'))
  assert.equal(host.get('test:unreg-fail')?.enabled, false)

  // Plugin declaring no providers works without providers port
  const { host: plainHost } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-' })
  await plainHost.register(makeTestPlugin('test:plain', (ctx) => { ctx.service({ id: 'svc', start: () => {}, stop: () => {} }); ctx.doc('state', { n: 0 }) }))
  assert.equal(plainHost.get('test:plain')?.enabled, true)
  await plainHost.disable('test:plain')
  await plainHost.enable('test:plain')
  assert.equal(plainHost.get('test:plain')?.enabled, true)

  // Providers port omitting optional assertIdle still unmounts cleanly
  const reg3 = new FakeProviderRegistry()
  const { host: noIdleHost } = await openTestPluginHost(t, {
    prefix: 'helmx-plugin-providers-',
    providers: { register: reg3.register.bind(reg3) },
  })
  await noIdleHost.register(providers('test:no-idle-check', ['ni']))
  await noIdleHost.disable('test:no-idle-check')
  assert.equal(reg3.mounted.size, 0)
})
