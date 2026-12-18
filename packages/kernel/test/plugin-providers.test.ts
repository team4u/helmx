/** Lifecycle tests for `ctx.provider` declaration, mounting, unmounting, preflight, and rollback. */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { HelmxError, type HelmxPluginContext, type PluginDefinition } from '@helmx/protocol'
import type { Provider } from '@earendil-works/pi-ai'
import type { PluginProviderPort } from '../src/plugins/index.js'
import { deferred } from './helpers.js'
import { openTestPluginHost, rejectsCode, throwsCode } from './helpers/plugin-fixture.js'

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

const define = (id: string, definePlugin: (ctx: HelmxPluginContext) => void | Promise<void>): PluginDefinition =>
  ({ id, name: id, definePlugin })

test('provider declarations missing required shape or duplicating id are rejected explicitly', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: new FakeProviderRegistry() })
  for (const over of [{ name: undefined }, { auth: {} }, { streamSimple: undefined }]) {
    await rejectsCode(
      () => host.register(define('test:bad', (ctx) => { ctx.provider({ ...makeProvider('bad'), ...over } as unknown as Provider) })),
      'invalid_provider_spec',
    )
  }
  const p = makeProvider('dup')
  await rejectsCode(
    () => host.register(define('test:dup', (ctx) => { ctx.provider(p); ctx.provider({ ...p, name: 'again' }) })),
    'duplicate_provider',
  )
})

test('enable mounts, disable unmounts (with TOCTOU idle preflight), and re-enable remounts in order', async (t) => {
  const registry = new FakeProviderRegistry()
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: registry })
  const events: string[] = []
  await host.register(
    define('test:magpie', (ctx) => {
      ctx.provider(makeProvider('magpie-a'))
      ctx.provider(makeProvider('magpie-b'))
      ctx.service({ id: 'svc', start: () => { events.push('service-start') }, stop: () => { events.push('service-stop') } })
    }),
  )
  assert.deepEqual(events, ['service-start'])
  assert.deepEqual(registry.calls.map((c) => `${c.op}:${c.providerId ?? ''}`), ['register:magpie-a', 'register:magpie-b'])
  assert.deepEqual([...registry.mounted.entries()], [['magpie-a', 'test:magpie'], ['magpie-b', 'test:magpie']])

  await host.disable('test:magpie')
  assert.deepEqual(events, ['service-start', 'service-stop'])
  assert.equal(registry.mounted.size, 0)
  assert.equal(registry.calls.filter((c) => c.op === 'assertIdle').length, 2)

  await host.enable('test:magpie')
  assert.deepEqual(events, ['service-start', 'service-stop', 'service-start'])
  assert.deepEqual(registry.calls.filter((c) => c.op === 'register').map((c) => c.providerId), ['magpie-a', 'magpie-b', 'magpie-a', 'magpie-b'])
  assert.deepEqual([...registry.mounted.entries()], [['magpie-a', 'test:magpie'], ['magpie-b', 'test:magpie']])
})

test('default-disabled registration skips mounting while keeping configSchema, and fails 501 on enable without port', async (t) => {
  const registry = new FakeProviderRegistry()
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: registry })
  await host.register(
    define('test:off', (ctx) => {
      ctx.configSchema({ type: 'object', additionalProperties: false, properties: { token: { type: 'string', 'x-helmx': { secret: true } } } })
      ctx.provider(makeProvider('off-a'))
    }),
    { enabled: false },
  )
  assert.equal(registry.calls.length, 0)
  assert.equal(registry.mounted.size, 0)
  assert.equal(host.get('test:off')?.enabled, false)
  assert.deepEqual(host.getConfigSchema('test:off'), { type: 'object', additionalProperties: false, properties: { token: { type: 'string', 'x-helmx': { secret: true } } } })

  const { host: noPortHost } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-' })
  await noPortHost.register(define('test:noport', (ctx) => { ctx.provider(makeProvider('nop-a')) }), { enabled: false })
  await rejectsCode(() => noPortHost.enable('test:noport'), 'provider_port_unavailable', 501)
  assert.equal(noPortHost.get('test:noport')?.enabled, false)
})

test('service.start runs after provider mounting and capabilities stay hidden until mount commits atomically', async (t) => {
  const registry = new FakeProviderRegistry()
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: registry })
  const seen: string[] = []
  await host.register(
    define('test:order', (ctx) => {
      ctx.provider(makeProvider('first'))
      ctx.service({ id: 'boot', start: () => { seen.push(...registry.mounted.keys()) }, stop: () => {} })
    }),
  )
  assert.deepEqual(seen, ['first'])

  const mountGate = deferred<void>()
  const { host: gatedHost } = await openTestPluginHost(t, {
    prefix: 'helmx-plugin-providers-',
    providers: { register: async () => { await mountGate.promise; return async () => {} } },
  })
  const registering = gatedHost.register(
    define('p:late-mount', (ctx) => {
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
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(gatedHost.listActions().filter((a) => a.pluginId === 'p:late-mount'), [])
  assert.equal(gatedHost.get('p:late-mount')?.enabled, false)
  mountGate.resolve()
  await registering
  assert.equal(gatedHost.listActions().filter((a) => a.pluginId === 'p:late-mount').length, 1)
  assert.deepEqual(await gatedHost.invokeAction('p:late-mount', 'ping', {}), { pong: true })
})

test('mount and service.start failures roll back mounted providers in reverse order and preserve error codes', async (t) => {
  const reg1 = new FakeProviderRegistry()
  const { host: h1 } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: reg1 })
  await rejectsCode(
    () =>
      h1.register(
        define('test:svc-fail', (ctx) => {
          ctx.provider(makeProvider('p1'))
          ctx.provider(makeProvider('p2'))
          ctx.service({ id: 'boom', start: () => { throw new Error('start explode') }, stop: () => {} })
        }),
      ),
    'plugin_service_start_failed',
  )
  assert.equal(reg1.mounted.size, 0)
  assert.deepEqual(reg1.calls.map((c) => `${c.op}:${c.providerId}`), ['register:p1', 'register:p2', 'unregister:p2', 'unregister:p1'])
  assert.equal(h1.list().length, 0)

  const reg2 = new FakeProviderRegistry()
  reg2.failRegisterOn = 'second'
  const { host: h2 } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: reg2 })
  await rejectsCode(
    () => h2.register(define('test:second-fail', (ctx) => { ctx.provider(makeProvider('first')); ctx.provider(makeProvider('second')) })),
    'provider_register_conflict',
  )
  assert.equal(reg2.mounted.size, 0)
  assert.deepEqual(reg2.calls.map((c) => `${c.op}:${c.providerId}`), ['register:first', 'unregister:first'])
  assert.equal(h2.list().length, 0)
})

test('expired ctx (old epoch) rejects provider declarations across disable/re-enable cycles', async (t) => {
  const registry = new FakeProviderRegistry()
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: registry })
  let stolen!: (p: Provider) => void
  await host.register(define('test:stale', (ctx) => { stolen = (p) => ctx.provider(p); ctx.provider(makeProvider('live')) }))
  await host.disable('test:stale')
  throwsCode(() => stolen(makeProvider('ghost')), 'plugin_context_closed')
  assert.equal(registry.mounted.size, 0)

  await host.enable('test:stale')
  await host.disable('test:stale')
  throwsCode(() => stolen(makeProvider('ghost2')), 'plugin_context_closed')
  assert.equal(registry.mounted.size, 0)
  assert.ok(!registry.calls.some((c) => c.providerId === 'ghost' || c.providerId === 'ghost2'))
})

test('busy preflight rejects disable without stopping services; unregister preflights and unmounts in reverse', async (t) => {
  const registry = new FakeProviderRegistry()
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: registry })
  const events: string[] = []
  await host.register(
    define('test:busy', (ctx) => {
      ctx.provider(makeProvider('busy-p'))
      ctx.service({ id: 'svc', start: () => { events.push('started') }, stop: () => { events.push('stopped') } })
    }),
  )
  registry.busyOwners.add('test:busy')
  await rejectsCode(() => host.disable('test:busy'), 'provider_stream_in_flight')
  assert.deepEqual(events, ['started'])
  assert.equal(registry.mounted.size, 1)
  assert.equal(host.get('test:busy')?.enabled, true)

  registry.busyOwners.delete('test:busy')
  await host.disable('test:busy')
  assert.deepEqual(events, ['started', 'stopped'])
  assert.equal(registry.mounted.size, 0)

  const reg2 = new FakeProviderRegistry()
  const { host: h2 } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: reg2 })
  await h2.register(define('test:unreg', (ctx) => { ctx.provider(makeProvider('u1')); ctx.provider(makeProvider('u2')) }))
  await h2.unregister('test:unreg')
  assert.deepEqual(reg2.calls.map((c) => `${c.op}:${c.providerId ?? ''}`), [
    'register:u1', 'register:u2', 'assertIdle:', 'assertIdle:', 'unregister:u2', 'unregister:u1',
  ])
  assert.equal(reg2.mounted.size, 0)
  assert.equal(h2.list().length, 0)
})

test('unmount failure aggregates diagnostics; optional port and optional assertIdle degrade cleanly', async (t) => {
  const registry = new FakeProviderRegistry()
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-', providers: registry })
  await host.register(define('test:unreg-fail', (ctx) => { ctx.provider(makeProvider('sticky')) }))
  registry.failUnregisterOn = 'sticky'
  const err = await rejectsCode(() => host.disable('test:unreg-fail'), 'plugin_provider_unregister_failed')
  const details = err.details as { providerErrors?: Array<{ providerId: string }>; unregisterErrors?: Array<{ providerId: string }> }
  assert.ok((details.providerErrors ?? details.unregisterErrors)?.some((e) => e.providerId === 'sticky'))
  assert.equal(host.get('test:unreg-fail')?.enabled, false)

  // Plugin declaring no providers works without providers port
  const { host: plainHost } = await openTestPluginHost(t, { prefix: 'helmx-plugin-providers-' })
  await plainHost.register(define('test:plain', (ctx) => { ctx.service({ id: 'svc', start: () => {}, stop: () => {} }); ctx.doc('state', { n: 0 }) }))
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
  await noIdleHost.register(define('test:no-idle-check', (ctx) => { ctx.provider(makeProvider('ni')) }))
  await noIdleHost.disable('test:no-idle-check')
  assert.equal(reg3.mounted.size, 0)
})
