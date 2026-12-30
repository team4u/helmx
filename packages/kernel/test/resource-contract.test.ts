import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  HelmxError, pinAction, resourceKey, s, type HelmxHostApi, type PluginActionContext,
  type ResourceDelegation, type ResourceRef,
} from '@helmx/protocol'
import { createBarrier } from './helpers.js'
import { rejectsCode, throwsCode } from './helpers/errors.js'
import { makeTestPlugin, openTestPluginHost } from './helpers/plugin-fixture.js'
import { action } from './plugin-specs.js'

const provider = 'test:documents'
const target = (id: string): ResourceRef => ({ provider, kind: 'page', id })
const admin = { surface: 'http', authKind: 'user' } as const
const reader = { surface: 'run_action' } as const
const scoped = { surface: 'http', authKind: 'process', callerPrincipal: 'plugin:test:caller:job', allowActions: ['test:relay.forward'] } as const

test('resource interfaces bind the whole advertised method set to one active contract', async t => {
  const { host } = await openTestPluginHost(t)
  const stop = createBarrier(t)
  const id = `${provider}.document`
  const define = (pluginId: string, fault?: 'shape' | 'missing' | 'duplicate') => makeTestPlugin(pluginId, ctx => {
    if (pluginId === provider) ctx.service({ id: 'owner', start() {}, stop: () => stop.wait() })
    if (pluginId === provider) ctx.resourceInterface({ id, version: 1, methods: { read: 'get', save: 'set' } })
    const kind = pluginId === provider ? 'page' : 'text'
    const resolve = () => [{ provider: pluginId, kind, id: '1' }]
    const read = action('get', {
      idempotent: true, readOnly: true,
      ...(fault === 'shape' && { outputSchema: s.object({ other: s.string() }) }),
      resource: { kind, tick: 'read', resolve, interface: { id, version: 1, method: 'read' } },
    })
    ctx.action(read)
    if (fault === 'duplicate') ctx.action({ ...read, id: 'another' })
    if (fault !== 'missing') ctx.action(action('set', { resource: { kind, tick: 'write', resolve, interface: { id, version: 1, method: 'save' } } }))
  }, pluginId === provider ? {} : { dependencies: [provider] })
  await host.register(define(provider))
  for (const fault of ['shape', 'missing', 'duplicate'] as const) {
    await rejectsCode(host.register(define(`test:${fault}`, fault)), 'contract_mismatch', 409)
    assert.equal(host.listActions().length, 2)
  }
  await host.register(define('test:other'))
  const entries = host.listActions().filter(a => a.resource?.interface?.method === 'read')
  assert.deepEqual(entries.map(a => a.pluginId), [provider, 'test:other'])
  for (const entry of entries) {
    assert.deepEqual(entry.contract, pinAction(entry))
    assert.ok(!('resolve' in entry.resource!))
  }
  const closing = host.disable(provider, { force: true })
  await stop.entered
  try {
    assert.deepEqual(host.listActions(), [])
    await rejectsCode(host.invokeAction('test:other', 'get', {}), 'plugin_disabled', 409)
  } finally { stop.release(); await closing }
  await host.disable('test:other')
  assert.deepEqual(host.listActions(), [])
  await host.enable(provider)
  assert.equal(host.listActions().length, 2)
})

test('stable calls bind the requested contract, authorized resource and current target before dispatch', async t => {
  let writes = 0, id = 'A'
  const { host } = await openTestPluginHost(t, { hostOverrides: { resourceAccess: {
    revision: 0, withReadSnapshot: read => read(), assertAccess(actor, chain, tick) {
      assert.equal(resourceKey(chain[0]!), resourceKey(target(id)))
      if (actor === 'agent:2' && tick === 'write') throw new HelmxError('resource_forbidden', 'Read only', 403)
    },
  } } })
  await host.register(makeTestPlugin(provider, ctx => ctx.action(action('save', {
    stable: true, exposeAsTool: { name: 'save_doc' }, resource: { kind: 'page', tick: 'write', resolve: () => [target(id)] },
    handler: () => { writes++; return {} },
  }))))
  const contract = host.listActions()[0]!.contract!
  const call = (ctx: PluginActionContext) => host.invokeAction(provider, 'save', {}, ctx, admin)
  await rejectsCode(call({}), 'contract_required', 409)
  await rejectsCode(call({ expectedContract: { ...contract, fingerprint: 'a'.repeat(64) } }), 'contract_mismatch', 409)
  await rejectsCode(call({ expectedContract: contract, readResult: true }), 'validation_error', 400)
  const tool = host.listTools().find(t => t.name === 'save_doc')!
  assert.deepEqual(tool.contract, contract)
  await rejectsCode(host.executeTool('save_doc', {}, { conversationId: 1, expectedContract: { ...contract, fingerprint: 'b'.repeat(64) } }), 'contract_mismatch', 409)
  await rejectsCode(host.executeTool('save_doc', {}, { conversationId: 2, expectedContract: tool.contract }), 'resource_forbidden', 403)
  await rejectsCode(host.invokeAction(provider, 'save', {}, { conversationId: 1 }, reader), 'contract_required', 409)
  host.prepareAction(provider, 'save', {}, { conversationId: 2, expectedContract: contract, readResult: true }, reader)
  const expectedTarget = host.prepareAction(provider, 'save', {}, { expectedContract: contract }, admin).target
  assert.ok(expectedTarget)
  id = 'B'
  await rejectsCode(call({ expectedContract: contract, expectedTarget }), 'resource_changed', 409)
  assert.equal(writes, 0)
  await call({ expectedContract: contract })
  assert.equal(writes, 1)
})

test('caller-owned schemas cannot change a registered pin and stale tools cannot dispatch a replacement', async t => {
  const { host } = await openTestPluginHost(t)
  let calls = 0
  const schema = { type: 'object', properties: { value: { type: 'string' } } }
  const definition = () => makeTestPlugin(provider, ctx => ctx.action(action('write', {
    inputSchema: schema, stable: true, exposeAsTool: { name: 'doc_write' }, handler: () => { calls++; return {} },
  })))
  await host.register(definition())
  const previous = host.listTools().find(t => t.name === 'doc_write')!.contract!
  schema.properties.value.type = 'number'
  assert.deepEqual(pinAction(host.listActions()[0]!), previous)
  await host.unregister(provider)
  await host.register(definition())
  await rejectsCode(host.executeTool('doc_write', { value: 1 }, { conversationId: 1, expectedContract: previous }), 'contract_mismatch', 409)
  assert.equal(calls, 0)
})

test('two hosts register independent tool schemas, scope and presentation metadata from shared declarations', async t => {
  const schema = { type: 'object', properties: { value: { type: 'string' } } }
  const scope = { conversationIds: [1] }
  const plugin = makeTestPlugin(provider, ctx => {
    ctx.tool({ name: 'probe', description: 'probe', inputSchema: schema, structuredOutputSchema: schema, presentationMetaSchema: schema, scope,
      execute: () => ({ output: 'ok' }) })
    ctx.action(action('describe', { exposeAsTool: true, presentationMetaSchema: schema, cli: { command: ['probe', 'describe'] } }))
  })
  const { host: first } = await openTestPluginHost(t)
  const { host: second } = await openTestPluginHost(t)
  await first.register(plugin)
  schema.properties.value.type = 'number'
  scope.conversationIds[0] = 2
  await second.register(plugin)
  for (const [host, id, type] of [[first, 1, 'string'], [second, 2, 'number']] as const) {
    const tool = host.listTools().find(t => t.name === 'probe')!
    assert.deepEqual(tool.scope?.conversationIds, [id])
    for (const view of [tool.inputSchema, tool.structuredOutputSchema, tool.presentationMetaSchema, host.listActions()[0]!.presentationMetaSchema]) {
      const property = (view as typeof schema).properties.value
      assert.equal(property.type, type)
      assert.ok(Object.isFrozen(property))
    }
    assert.ok(Object.isFrozen(host.listActions()[0]!.cli!.command))
  }
})

test('delegation stays narrow across parallel calls, nested plugins, persisted snapshots and query intent', async t => {
  const { host } = await openTestPluginHost(t)
  const gate = createBarrier(t)
  let hits = 0
  let api!: HelmxHostApi
  let saved!: ResourceDelegation
  await host.register(makeTestPlugin(provider, ctx => ctx.action(action('save', { handler: () => { hits++; return {} } }))))
  await host.register(makeTestPlugin('test:relay', ctx => {
    api = ctx.host
    ctx.action(action('forward', { readOnly: true, idempotent: true, handler: async (_, call) => {
      if (call.callerPrincipal) {
        saved = ctx.host.captureDelegation()
        assert.deepEqual(ctx.host.listActions().map(a => a.id), ['forward'])
        await gate.wait()
      }
      return ctx.host.invokeAction(provider, 'save', {})
    } }))
  }))
  const blocked = host.invokeAction('test:relay', 'forward', {}, { conversationId: 2 }, scoped)
  await gate.entered
  try { await host.invokeAction('test:relay', 'forward', {}, {}, admin) } finally { gate.release() }
  await rejectsCode(blocked, 'process_token_action_forbidden', 403)
  const delegation = structuredClone(saved)
  assert.ok(delegation.subjects.includes('agent:2'))
  await rejectsCode(api.invokeAction(provider, 'save', {}, { delegation }), 'process_token_action_forbidden', 403)
  await rejectsCode(api.withDelegation(delegation, async () => {
    await Promise.resolve()
    return api.invokeAction(provider, 'save', {})
  }), 'process_token_action_forbidden', 403)
  await rejectsCode(api.withDelegation({ subjects: ['user:owner'], query: true }, () => api.invokeAction(provider, 'save', {})), 'action_not_read_only', 403)
  throwsCode(() => api.withDelegation({ subjects: [], query: false }, () => assert.fail()), 'resource_forbidden', 403)
  await rejectsCode(host.invokeAction('test:relay', 'forward', {}, {}, { ...admin, intent: 'query' }), 'action_not_read_only', 403)
  assert.equal(hits, 1)
})

test('restoring a delegation preserves the originating conversation inside another request', async t => {
  const { host } = await openTestPluginHost(t)
  let api!: HelmxHostApi
  let caller: number | undefined
  await host.register(makeTestPlugin('test:relay', ctx => { api = ctx.host }))
  host.registerCoreAction('core:fixture', action('change', { cli: { hidden: true }, handler: (_, context) => { caller = context.conversationId; return {} } }))
  const saved = host.withInvocation(reader, 2, () => api.captureDelegation())
  const change = () => api.invokeAction('core:fixture', 'change', {})
  await host.withInvocation(admin, undefined, () => api.withDelegation(saved, change))
  assert.equal(caller, 2)
  caller = undefined
  const combined = host.withInvocation(reader, 3, () => api.withDelegation(saved, () => api.captureDelegation()))
  await rejectsCode(api.withDelegation(combined, change), 'resource_forbidden', 403)
  assert.equal(caller, undefined)
  const guards: number[] = []
  host.assertConversationActionGuard = input => { guards.push(input.conversationId) }
  await host.register(makeTestPlugin(provider, ctx => ctx.action(action('save'))))
  await api.withDelegation(combined, () => api.invokeAction(provider, 'save', {}, { conversationId: 4 }))
  assert.deepEqual(guards.sort(), [2, 3, 4])
})

test('trusted receipt is recorded once before disclosure, a late revocation blocks the caller and stale target', async t => {
  const gate = createBarrier(t)
  let revoked = false
  const { host } = await openTestPluginHost(t, { hostOverrides: { resourceAccess: {
    revision: 0, withReadSnapshot: read => read(), assertAccess(actor, _, tick) {
      if (revoked && actor === 'agent:3' && tick === 'read') throw new HelmxError('resource_forbidden', 'Revoked', 403)
    },
  } } })
  let journal!: HelmxHostApi, external!: HelmxHostApi
  let calls = 0
  const receipts: unknown[] = []
  await host.register(makeTestPlugin('builtin:journal', ctx => { journal = ctx.host }))
  await host.register(makeTestPlugin(provider, ctx => {
    external = ctx.host
    ctx.action(action('edit', {
      resource: { kind: 'page', resolve: () => [target('A')], tick: 'write' },
      handler: async () => { calls++; await gate.wait(); return { count: calls } },
    }))
  }))
  const options = { conversationId: 3, onCommitted: async (result: unknown) => { receipts.push(result) } }
  await rejectsCode(external.invokeAction(provider, 'edit', {}, options), 'forbidden', 403)
  const pin = host.listActions().find(a => a.id === 'edit')!.contract!
  const { target: digest, resources } = journal.prepareAction(provider, 'edit', {}, { conversationId: 3 })
  assert.ok(digest && resources)
  assert.deepEqual(resources, [target('A')])
  assert.equal(external.prepareAction(provider, 'edit', {}).resources, undefined)
  journal.assertReceiptAccess(pin, resources, digest, 3)
  throwsCode(() => external.assertReceiptAccess(pin, resources, digest), 'forbidden', 403)
  throwsCode(() => journal.assertReceiptAccess(pin, [target('B')], digest), 'resource_changed', 409)
  const work = journal.invokeAction(provider, 'edit', {}, options)
  await gate.entered
  revoked = true
  gate.release()
  await rejectsCode(work, 'resource_forbidden', 403)
  assert.equal(calls, 1)
  assert.deepEqual(receipts, [{ count: 1 }])
  throwsCode(() => journal.assertReceiptAccess(pin, resources, digest, 3), 'resource_forbidden', 403)
  throwsCode(() => journal.prepareAction(provider, 'edit', {}, { conversationId: 3, readResult: true }), 'resource_forbidden', 403)
})
