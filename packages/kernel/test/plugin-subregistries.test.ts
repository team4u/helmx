/**
 * Direct unit tests for decoupled sub-registries: PluginDocRegistry, CapabilityRegistry, and UiRegistry.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { PluginDocRegistry } from '../src/plugins/doc-registry.js'
import { actionToolAlias, CapabilityRegistry, type CapabilityExecutionOptions } from '../src/plugins/capability-registry.js'
import { UiRegistry } from '../src/plugins/ui-registry.js'
import { assertUiCompleterActionBindings } from '../src/plugins/ui-validation.js'
import { PluginTaskTracker } from '../src/plugins/tracking.js'
import { MemoryDocStore } from './helpers.js'
import { MemorySessionDocStore, makeConversation } from './helpers/plugin-fixture.js'

class TrackedDocStore extends MemoryDocStore {
  flushed = false
  override async flush(): Promise<void> { this.flushed = true }
}

function createDocFixture() {
  const store = new TrackedDocStore()
  const sessionStore = new MemorySessionDocStore()
  const existing = new Set<number>([101, 202])
  const docEvents: Array<{ pluginId: string; name: string; value: unknown }> = []
  const sessionEvents: Array<Record<string, unknown>> = []
  const registry = new PluginDocRegistry(
    store,
    (pluginId, name, value) => { docEvents.push({ pluginId, name, value }) },
    {
      sessionStore,
      assertConversationExists: (conversationId) => {
        if (!existing.has(conversationId)) {
          throw new HelmxError('conversation_not_found', `conversation ${conversationId} missing`, 404, { conversationId })
        }
      },
      emitSessionDocUpdated: (doc) => { sessionEvents.push({ ...doc }) },
    },
  )
  let usable = true
  const assertUsable = () => {
    if (!usable) throw new HelmxError('plugin_context_expired', 'doc handle expired', 409)
  }
  return { registry, store, sessionStore, docEvents, sessionEvents, existing, setUsable: (v: boolean) => (usable = v), assertUsable }
}

test('PluginDocRegistry: global & sessionDoc CRUD, events, validation, lifecycle guards, and missing ports', async () => {
  // 1. Global doc lifecycle & guards
  const g = createDocFixture()
  const gHandle = g.registry.registerDoc('test-plugin', 'myDoc', { count: 0 }, { public: true }, g.assertUsable)
  assert.equal(g.registry.hasPublicDoc('test-plugin', 'myDoc'), true)
  assert.equal(g.registry.hasPublicDoc('test-plugin', 'nonExistent'), false)
  assert.deepEqual(gHandle.get(), { count: 0 })
  gHandle.set({ count: 1 })
  gHandle.update((p) => ({ count: p.count + 1 }))
  assert.equal(g.docEvents.length, 2)
  assert.deepEqual(g.docEvents[0], { pluginId: 'test-plugin', name: 'myDoc', value: { count: 1 } })
  assert.deepEqual(gHandle.get(), { count: 2 })
  await gHandle.flush()
  assert.equal(g.store.flushed, true)

  const pubDoc = g.registry.getPublicDoc('test-plugin', 'myDoc', true)
  assert.deepEqual(pubDoc, { pluginId: 'test-plugin', name: 'myDoc', value: { count: 2 } })
  assert.deepEqual(g.registry.listPublicDocs(['test-plugin']), [pubDoc])
  throwsCode(() => g.registry.getPublicDoc('test-plugin', 'myDoc', false), 'plugin_doc_not_found')
  g.setUsable(false)
  throwsCode(() => gHandle.get(), 'plugin_context_expired')

  // 2. SessionDoc CRUD, isolation, delete events (written & unwritten), invalid/missing convs, expired guard
  const f = createDocFixture()
  const sHandle = f.registry.registerSessionDoc('test-plugin', 'convState', { text: 'init' }, { public: true }, f.assertUsable)
  assert.equal(f.registry.hasPublicSessionDoc('test-plugin', 'convState'), true)
  assert.equal(f.registry.hasPublicSessionDoc('test-plugin', 'nonExistent'), false)
  assert.deepEqual(sHandle.get(101), { text: 'init' })
  sHandle.set(101, { text: 'updated' })
  sHandle.set(202, { text: 'other' })
  assert.deepEqual([sHandle.get(101), sHandle.get(202)], [{ text: 'updated' }, { text: 'other' }])
  assert.deepEqual(sHandle.listConversationIds(), [101, 202])
  sHandle.update(101, (p) => ({ text: `${p.text}!` }))
  assert.equal(f.sessionEvents.length, 3)
  assert.deepEqual(f.sessionEvents[0], { pluginId: 'test-plugin', name: 'convState', conversationId: 101, value: { text: 'updated' } })

  sHandle.delete(101)
  assert.deepEqual(sHandle.get(101), { text: 'init' })
  assert.deepEqual(f.sessionEvents.at(-1), { pluginId: 'test-plugin', name: 'convState', conversationId: 101, value: { text: 'init' }, deleted: true })
  assert.deepEqual(sHandle.listConversationIds(), [202])
  f.existing.add(303)
  sHandle.delete(303)
  assert.deepEqual(f.sessionEvents.at(-1), { pluginId: 'test-plugin', name: 'convState', conversationId: 303, value: { text: 'init' }, deleted: true })
  await sHandle.flush()
  assert.equal(f.sessionStore.flushed, true)

  throwsCode(() => sHandle.get(999), 'conversation_not_found')
  throwsCode(() => sHandle.set(999, { text: 'orphan' }), 'conversation_not_found')
  for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) throwsCode(() => sHandle.get(bad), 'invalid_conversation_id')
  f.setUsable(false)
  throwsCode(() => sHandle.get(101), 'plugin_context_expired')
  throwsCode(() => sHandle.listConversationIds(), 'plugin_context_expired')

  // 3. Shared namespace collisions & missing session ports (501)
  const ns = createDocFixture()
  ns.registry.registerDoc('p', 'shared', { a: 1 }, undefined, ns.assertUsable)
  throwsCode(() => ns.registry.registerSessionDoc('p', 'shared', { b: 2 }, undefined, ns.assertUsable), 'duplicate_doc')
  ns.registry.registerSessionDoc('p', 'shared2', { b: 2 }, undefined, ns.assertUsable)
  throwsCode(() => ns.registry.registerDoc('p', 'shared2', { a: 1 }, undefined, ns.assertUsable), 'duplicate_doc')
  throwsCode(() => ns.registry.registerSessionDoc('p', 'shared2', {}, undefined, ns.assertUsable), 'duplicate_doc')
  throwsCode(() => ns.registry.registerSessionDoc('p', 'ok', {}, { extra: 1 } as never, ns.assertUsable), 'invalid_doc_spec')

  const bare = new PluginDocRegistry(new MemoryDocStore(), () => {})
  throwsCode(() => bare.registerSessionDoc('p', 'doc1', {}, undefined, () => {}), 'session_doc_store_unavailable', 501)
  bare.registerDoc('p', 'globalOnly', { ok: true }, undefined, () => {})
  const noAssert = new PluginDocRegistry(new MemoryDocStore(), () => {}, { sessionStore: new MemorySessionDocStore(), emitSessionDocUpdated: () => {} })
  throwsCode(() => noAssert.registerSessionDoc('p', 'doc1', {}, undefined, () => {}), 'session_doc_port_unavailable', 501)
  const noEmit = new PluginDocRegistry(new MemoryDocStore(), () => {}, { sessionStore: new MemorySessionDocStore(), assertConversationExists: () => {} })
  throwsCode(() => noEmit.registerSessionDoc('p', 'doc1', {}, { public: true }, () => {}), 'session_doc_port_unavailable', 501)
  noEmit.registerSessionDoc('p', 'privateDoc', {}, undefined, () => {})
})

test('PluginDocRegistry: getPublicSessionDoc kind-mismatch diagnostics, clone/clear isolation, null values, and re-entrant guards', () => {
  // 1. Kind-mismatch & visibility matrix
  const f = createDocFixture()
  f.registry.registerSessionDoc('p', 'convState', { text: 'init' }, { public: true }, f.assertUsable)
  f.registry.registerSessionDoc('p', 'privateConv', { secret: 1 }, undefined, f.assertUsable)
  f.registry.registerDoc('p', 'globalDoc', { g: 1 }, { public: true }, f.assertUsable)
  assert.deepEqual(f.registry.getPublicSessionDoc('p', 'convState', 101, true), { pluginId: 'p', name: 'convState', conversationId: 101, value: { text: 'init' } })
  f.sessionStore.put('p', 'convState', 101, JSON.stringify({ text: 'real' }))
  assert.deepEqual(f.registry.getPublicSessionDoc('p', 'convState', 101, true).value, { text: 'real' })

  const errCases: Array<[() => unknown, string]> = [
    [() => f.registry.getPublicSessionDoc('p', 'convState', 101, false), 'plugin_doc_not_found'],
    [() => f.registry.getPublicSessionDoc('p', 'privateConv', 101, true), 'plugin_doc_not_found'],
    [() => f.registry.getPublicSessionDoc('p', 'nonExistent', 101, true), 'plugin_doc_not_found'],
    [() => f.registry.getPublicSessionDoc('p', 'convState', 999, true), 'conversation_not_found'],
    [() => f.registry.getPublicSessionDoc('p', 'convState', 0, true), 'invalid_conversation_id'],
    [() => f.registry.getPublicDoc('p', 'convState', true), 'session_doc_requires_conversation'],
    [() => f.registry.getPublicDoc('p', 'privateConv', true), 'plugin_doc_not_found'],
    [() => f.registry.getPublicSessionDoc('p', 'globalDoc', 101, true), 'global_doc_unexpected_conversation'],
    [() => f.registry.getPublicSessionDoc('p', 'noGlobal', 101, true), 'plugin_doc_not_found'],
  ]
  for (const [fn, code] of errCases) throwsCode(fn, code)

  // 2. Deep-clone isolation, stale eviction, clear/removePlugin, explicit null, and durable/transient separation
  const iso = createDocFixture()
  type State = { v: number } | null
  const { registry: reg, assertUsable: ok } = iso
  const init = { n: 0 }
  const mutateN = (v: unknown) => { (v as { n: number }).n = 77 }
  const durG = reg.registerDoc('p1', 'durG', init, { public: true }, ok)
  const trG = reg.registerDoc('p1', 'trG', init, { public: true, durable: false }, ok)
  const durS = reg.registerSessionDoc('p1', 'durS', init, { public: true }, ok)
  const trS = reg.registerSessionDoc('p1', 'trS', init, { public: true, durable: false }, ok)
  init.n = 99
  assert.deepEqual([trG.get(), trS.get(101)], [{ n: 0 }, { n: 0 }])
  durG.set({ n: 1 }); mutateN(iso.docEvents.at(-1)!.value); mutateN(reg.getPublicDoc('p1', 'durG', true).value)
  trG.set({ n: 2 }); mutateN(iso.docEvents.at(-1)!.value)
  durS.set(101, { n: 3 }); durS.get(101).n = 42; mutateN(iso.sessionEvents.at(-1)!.value)
  assert.deepEqual(durS.get(101), { n: 3 })
  durS.delete(101); mutateN(iso.sessionEvents.at(-1)!.value)
  assert.deepEqual([durG.get(), trG.get(), durS.get(101)], [{ n: 1 }, { n: 2 }, { n: 0 }])

  for (const id of [101, 202]) { durS.set(id, { n: id }); trS.set(id, { n: id }) }
  iso.existing.delete(101)
  throwsCode(() => trS.get(101), 'conversation_not_found')
  assert.deepEqual([trS.listConversationIds(), durS.listConversationIds()], [[202], [202]])
  reg.deleteConversation(202)
  assert.deepEqual([trS.listConversationIds(), durS.listConversationIds()], [[], []])
  reg.removePlugin('p1')
  assert.equal(reg.hasPublicDoc('p1', 'durG'), false)
  assert.equal(reg.hasPublicSessionDoc('p1', 'durS'), false)

  // Public/private, null, durable/transient clear isolation
  const n = createDocFixture()
  const privG = n.registry.registerDoc('p1', 'privG', { v: 0 }, { public: false }, n.assertUsable)
  const pubT = n.registry.registerDoc<State>('p1', 'pubT', { v: 1 }, { public: true, durable: false }, n.assertUsable)
  const pubD = n.registry.registerDoc<State>('p1', 'pubD', { v: 1 }, { public: true }, n.assertUsable)
  const privS = n.registry.registerSessionDoc('p1', 'privS', { v: 0 }, { public: false }, n.assertUsable)
  const pubTS = n.registry.registerSessionDoc<State>('p1', 'pubTS', { v: 1 }, { public: true, durable: false }, n.assertUsable)
  const pubDS = n.registry.registerSessionDoc<State>('p1', 'pubDS', { v: 1 }, { public: true }, n.assertUsable)
  const peer = n.registry.registerDoc('p2', 'keep', { v: 1 }, { public: true, durable: false }, n.assertUsable)
  privG.set({ v: 1 }); privS.set(101, { v: 1 }); privS.delete(101)
  assert.equal(n.docEvents.length + n.sessionEvents.length, 0)
  throwsCode(() => n.registry.getPublicSessionDoc('p1', 'privG', 101, true), 'plugin_doc_not_found')
  assert.deepEqual(n.registry.listPublicDocDescriptors('p1').map((d) => [d.kind, d.name, d.durable]), [
    ['doc', 'pubD', true], ['doc', 'pubT', false], ['sessionDoc', 'pubDS', true], ['sessionDoc', 'pubTS', false],
  ])
  assert.deepEqual([n.registry.hasTransientSessionDocs('p1'), n.registry.hasTransientSessionDocs('p2')], [true, false])
  pubD.set(null); pubT.set(null); pubDS.set(101, null); pubTS.set(101, null)
  assert.deepEqual([pubD.get(), pubT.get(), n.registry.getPublicDoc('p1', 'pubT', true).value, pubDS.get(101), pubTS.get(101), n.registry.getPublicSessionDoc('p1', 'pubTS', 101, true).value], [null, null, null, null, null, null])
  assert.deepEqual(Object.fromEntries(n.registry.listPublicDocs(['p1']).map((d) => [d.name, d.value])), { pubD: null, pubT: null })
  assert.deepEqual([pubDS.listConversationIds(), pubTS.listConversationIds()], [[101], [101]])
  pubT.update((p) => (p === null ? { v: 2 } : { v: 9 }))
  pubTS.update(101, (p) => (p === null ? { v: 2 } : { v: 9 }))
  assert.deepEqual([pubT.get(), pubTS.get(101)], [{ v: 2 }, { v: 2 }])
  peer.set({ v: 9 })
  n.registry.clear('p1')
  assert.deepEqual(peer.get(), { v: 9 })
  assert.equal(n.registry.registerDoc<State>('p1', 'pubD', { v: 1 }, { public: true }, n.assertUsable).get(), null)
  assert.deepEqual(n.registry.registerDoc<State>('p1', 'pubT', { v: 1 }, { public: true, durable: false }, n.assertUsable).get(), { v: 1 })
  assert.equal(n.registry.registerSessionDoc<State>('p1', 'pubDS', { v: 1 }, { public: true }, n.assertUsable).get(101), null)
  assert.deepEqual(n.registry.registerSessionDoc<State>('p1', 'pubTS', { v: 1 }, { public: true, durable: false }, n.assertUsable).get(101), { v: 1 })

  // 3. Re-entrant getter duplicate check & single port read
  for (const [outer, inner] of [['doc', 'sessionDoc'], ['sessionDoc', 'doc']] as const) {
    const r = createDocFixture()
    const opts = { public: true, durable: false }
    const register = (kind: 'doc' | 'sessionDoc', val: unknown) =>
      kind === 'doc' ? r.registry.registerDoc('p', 'state', val, opts, r.assertUsable) : r.registry.registerSessionDoc('p', 'state', val, opts, r.assertUsable)
    let innerErr: unknown
    register(outer, { get trap() { try { register(inner, {}) } catch (e) { innerErr = e } return 1 } })
    assert.ok(innerErr instanceof HelmxError && innerErr.code === 'duplicate_doc')
    assert.deepEqual(r.registry.listPublicDocDescriptors('p').map((d) => d.kind), [outer])
    r.registry.clear('p')
    assert.deepEqual(r.registry.listPublicDocDescriptors('p'), [])
  }
  const bomb = createDocFixture()
  throwsCode(() => bomb.registry.registerDoc('p', 'state', { get trap(): never { return bomb.registry.registerSessionDoc('p', 'state', {}, undefined, bomb.assertUsable) as never } }, undefined, bomb.assertUsable), 'duplicate_doc')
  assert.deepEqual(bomb.registry.listPublicDocDescriptors('p'), [])

  let reads = 0
  const tricky = new PluginDocRegistry(bomb.store, () => {}, {
    get sessionStore() { if (++reads === 2) tricky.registerDoc('p2', 'state', {}, { public: true }, () => {}); return bomb.sessionStore },
    assertConversationExists: () => {},
    emitSessionDocUpdated: () => {},
  })
  tricky.registerSessionDoc('p2', 'state', {}, { public: true }, () => {})
  assert.equal(reads, 1)
  assert.deepEqual(tricky.listPublicDocDescriptors('p2').map((d) => d.kind), ['sessionDoc'])

  let sessionPortReads = 0
  const globalOnly = new PluginDocRegistry(bomb.store, () => {}, {
    get sessionStore(): never { sessionPortReads += 1; throw new Error('must not read sessionStore') },
  })
  assert.deepEqual(globalOnly.registerDoc('p3', 'state', { ok: true }, { public: true }, () => {}).get(), { ok: true })
  assert.equal(sessionPortReads, 0)
})

test('CapabilityRegistry: CRUD, scope, presentationMetaSchema, visibility matrix, and exposeAsTool object form', async () => {
  const cap = new CapabilityRegistry()
  const tracker = new PluginTaskTracker()
  const conv = makeConversation(1, { profileId: 'agent', tags: ['allowed-tag'] })
  const mismatch = { ...conv, tags: ['other'] }
  const opts = (caller?: CapabilityExecutionOptions['caller'], c = conv): CapabilityExecutionOptions => ({
    assertActive: () => {},
    getConversation: (id) => (id === c.id ? c : (() => { throw new HelmxError('conversation_not_found', 'missing', 404) })()),
    tracker,
    isPluginRegistered: () => true,
    ...(caller !== undefined ? { caller } : {}),
  })

  // 1. Action/tool declaration, list projection & scope enforcement
  cap.registerAction('p1', {
    id: 'doSomething', description: 'test action',
    inputSchema: { type: 'object', properties: { val: { type: 'string' } }, required: ['val'] },
    outputSchema: { type: 'object', properties: { res: { type: 'string' } } },
    exposeAsTool: true, scope: { tags: ['allowed-tag'] },
    handler: (input: { val: string }) => ({ res: `handled:${input.val}` }),
  })
  cap.registerTool('p1', {
    name: 'customTool', description: 'test tool',
    inputSchema: { type: 'object', properties: { num: { type: 'number' } }, required: ['num'] },
    execute: (input: { num: number }) => `tool:${input.num}`,
  })
  assert.deepEqual(cap.getActionIds('p1'), ['doSomething'])
  assert.deepEqual(cap.getToolNames('p1'), ['customTool', actionToolAlias('p1', 'doSomething')])
  const [act] = cap.listActions(['p1'])
  assert.equal(act!.id, 'doSomething')
  assert.equal('promptSnippet' in act! || 'promptGuidelines' in act!, false)
  assert.equal(cap.listTools(['p1'], conv).length, 2)
  assert.equal(cap.listTools(['p1'], mismatch).length, 1)
  assert.deepEqual(await cap.invokeAction('p1', 'doSomething', { val: 'hello' }, { conversationId: 1 }, opts()), { res: 'handled:hello' })
  assert.deepEqual(await cap.executeTool('p1.doSomething', { val: 'via-tool' }, { conversationId: 1 }, opts()), { res: 'handled:via-tool' })
  assert.equal(await cap.executeTool('customTool', { num: 42 }, { conversationId: 1 }, opts()), 'tool:42')
  await rejectsCode(() => cap.invokeAction('p1', 'doSomething', { val: 'hello' }, { conversationId: 1 }, opts(undefined, mismatch)), 'conversation_scope_violation')

  // 2. presentationMetaSchema & structuredOutputSchema
  const capM = new CapabilityRegistry()
  const outSchema = { type: 'object', properties: { output: { type: 'number' }, isError: { type: 'string' } }, required: ['output'] }
  const metaSchema = { type: 'object', properties: { badge: { type: 'string' } }, required: ['badge'], additionalProperties: false }
  const project = (_i: unknown, o: { output: number }) => ({ badge: `#${o.output}` })

  for (const [id, extra, code, status] of [
    ['ne_s', { presentationMetaSchema: metaSchema }, 'invalid_action_spec', 400],
    ['ne_p', { projectPresentationMeta: project }, 'invalid_action_spec', 400],
    ['ms', { exposeAsTool: true, projectPresentationMeta: project }, 'invalid_action_spec', 400],
    ['bp', { exposeAsTool: true, presentationMetaSchema: metaSchema, projectPresentationMeta: 'nope' as never }, 'invalid_action_spec', 400],
    ['as', { exposeAsTool: true, presentationMetaSchema: { type: 'object', $async: true } }, 'invalid_plugin_schema', 500],
  ] as const) {
    throwsCode(() => capM.registerAction('p1', { id, description: 'b', inputSchema: { type: 'object' }, outputSchema: outSchema, ...extra, handler: () => ({ output: 1 }) }), code, status)
  }
  throwsCode(() => capM.registerTool('p1', { name: 'bt', description: 'b', inputSchema: { type: 'object' }, presentationMetaSchema: 'nope' as never, execute: () => ({ output: 'ok' }) }), 'invalid_tool_spec', 400)
  throwsCode(() => capM.registerTool('p1', { name: 'at', description: 'b', inputSchema: { type: 'object' }, presentationMetaSchema: { type: 'object', $async: true }, execute: () => ({ output: 'ok' }) }), 'invalid_plugin_schema', 500)

  capM.registerAction('p1', { id: 'exposed_with_meta', description: 'ok', inputSchema: { type: 'object' }, outputSchema: outSchema, exposeAsTool: true, presentationMetaSchema: metaSchema, projectPresentationMeta: project, handler: () => ({ output: 7 }) })
  capM.registerTool('p1', { name: 'direct_with_meta', description: 'ok', inputSchema: { type: 'object' }, structuredOutputSchema: outSchema, presentationMetaSchema: metaSchema, execute: () => ({ output: 'ok' }) })
  assert.deepEqual(capM.listActions(['p1'])[0]!.presentationMetaSchema, metaSchema)
  const derivedTool = capM.listTools(['p1']).find((t) => t.sourceKind === 'action')!
  const directTool = capM.listTools(['p1']).find((t) => t.sourceKind === 'tool')!
  assert.deepEqual([derivedTool.structuredOutputSchema, derivedTool.presentationMetaSchema, derivedTool.projectPresentationMeta], [outSchema, metaSchema, project])
  assert.deepEqual([directTool.structuredOutputSchema, directTool.presentationMetaSchema], [outSchema, metaSchema])

  // 3. Visibility matrix & unforgeable callerPluginId/callId
  const capV = new CapabilityRegistry()
  throwsCode(() => capV.registerAction('p1', { id: 'badV', description: 'b', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, visibility: 'secret' as never, handler: () => ({}) }), 'invalid_action_spec', 400)
  for (const vis of ['ui', 'internal'] as const) {
    for (const extra of [{ exposeAsTool: true }, { exposeToPrompt: true }, { cli: { command: ['p1', 'x'] } }]) {
      throwsCode(() => capV.registerAction('p1', { id: `b_${vis}`, description: 'b', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, visibility: vis, ...extra, handler: () => ({}) }), 'invalid_action_spec')
    }
  }
  for (const vis of ['public', 'ui', 'internal'] as const) {
    capV.registerAction('p1', {
      id: `act_${vis}`, description: vis, inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, visibility: vis,
      ...(vis === 'public' ? { exposeAsTool: { name: 'pub_tool' } } : {}),
      handler: (_i, ctx) => ({ callerPluginId: ctx.callerPluginId ?? null, callId: ctx.callId ?? null }),
    })
  }
  assert.deepEqual(await capV.invokeAction('p1', 'act_public', {}, { callerPluginId: 'spoof', callId: 'spoof' }, opts({ surface: 'http' })), { callerPluginId: null, callId: null })
  assert.deepEqual(await capV.invokeAction('p1', 'act_public', {}, { callerPluginId: 'spoof', callId: 'spoof' }, opts({ surface: 'plugin', callerPluginId: 'trusted:caller' })), { callerPluginId: 'trusted:caller', callId: null })
  assert.deepEqual(await capV.executeTool('pub_tool', {}, { conversationId: 1, callId: 'real-call-42' }, opts()), { callerPluginId: null, callId: 'real-call-42' })

  assert.deepEqual(await capV.invokeAction('p1', 'act_ui', {}, { callerPluginId: 'spoof' }, opts()), { callerPluginId: null, callId: null })
  assert.deepEqual(await capV.invokeAction('p1', 'act_ui', {}, {}, opts({ surface: 'plugin', callerPluginId: 'ui:peer' })), { callerPluginId: 'ui:peer', callId: null })
  for (const surface of ['run_action', 'tool'] as const) {
    await rejectsCode(() => capV.invokeAction('p1', 'act_ui', {}, {}, opts({ surface })), 'action_visibility_forbidden', 403)
  }
  for (const badCaller of [undefined, { surface: 'http' as const }, { surface: 'run_action' as const }, { surface: 'tool' as const }, { surface: 'plugin' as const }, { surface: 'plugin' as const, callerPluginId: '   ' }]) {
    await rejectsCode(() => capV.invokeAction('p1', 'act_internal', {}, { callerPluginId: 'spoof' }, opts(badCaller)), 'action_visibility_forbidden', 403)
  }
  assert.deepEqual(await capV.invokeAction('p1', 'act_internal', {}, { callerPluginId: 'spoof', callId: 'spoof' }, opts({ surface: 'plugin', callerPluginId: 'builtin:swarm' })), { callerPluginId: 'builtin:swarm', callId: null })

  // 4. exposeAsTool object form validation & projection
  const capE = new CapabilityRegistry()
  for (const badExpose of ['yes', [], { unknownKey: true }, { name: 'bad.name' }, { name: 'bad:name' }, { name: '' }, { description: '   ' }, { replay: 'always' }, { formatOutput: 'not-a-fn' }]) {
    assert.throws(
      () => capE.registerAction('p1', { id: 'bad', description: 'd', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, exposeAsTool: badExpose as never, handler: () => ({}) }),
      (err: unknown) => err instanceof HelmxError && (err.code === 'invalid_action_spec' || err.code === 'invalid_identifier') && err.status === 400,
    )
  }
  capE.registerAction<{ who: string }, { greeted: string }>('p1', {
    id: 'greet', description: 'Action desc',
    inputSchema: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
    outputSchema: { type: 'object', properties: { greeted: { type: 'string' } }, required: ['greeted'] },
    exposeAsTool: { name: 'friendly_greet', description: 'Model tool desc', replay: 'safe', formatOutput: (_i, o) => `Hi ${o.greeted}!` },
    handler: (input) => ({ greeted: input.who }),
  })
  const greetM = capE.listActions(['p1']).find((a) => a.id === 'greet')!
  assert.deepEqual([greetM.visibility, greetM.exposeAsTool, greetM.toolName], ['public', true, 'friendly_greet'])
  const greetT = capE.listTools(['p1']).find((t) => t.name === 'friendly_greet')!
  assert.deepEqual([greetT.description, greetT.replay, greetT.sourceKind, greetT.qualifiedId], ['Model tool desc', 'safe', 'action', 'p1.greet'])
  assert.equal(greetT.formatOutput?.({ who: 'Ada' }, { greeted: 'Ada' }), 'Hi Ada!')
  assert.deepEqual(capE.getToolNames('p1'), ['friendly_greet'])
  assert.deepEqual(await capE.executeTool('friendly_greet', { who: 'Ada' }, { conversationId: 1 }, opts()), { greeted: 'Ada' })
  assert.deepEqual(await capE.executeTool('p1.greet', { who: 'Lin' }, { conversationId: 1 }, opts()), { greeted: 'Lin' })
})

test('UiRegistry: registration, duplicate rejection, ordering, and assertUiCompleterActionBindings', () => {
  const ui = new UiRegistry()
  ui.registerUi('p1', 'sidebar.item', { id: 'p1Sidebar', label: 'Test Tab', icon: 'Terminal' })
  throwsCode(() => ui.registerUi('p1', 'sidebar.item', { id: 'p1Sidebar', label: 'Dup' }), 'duplicate_ui')
  assert.equal(ui.listUi(['p1']).length, 1)
  assert.equal(ui.listUi(['p1'])[0]!.surface, 'sidebar.item')

  const uiOrd = new UiRegistry()
  uiOrd.registerUi('B', 'sidebar.item', { id: 'bItem', label: 'B' })
  uiOrd.registerUi('A', 'sidebar.item', { id: 'aItem', label: 'A' })
  assert.deepEqual(uiOrd.listUi(['A', 'B']).map((u) => [u.pluginId, (u.spec as { id: string }).id]), [['A', 'aItem'], ['B', 'bItem']])
  assert.deepEqual(uiOrd.listUi(['B', 'A']).map((u) => u.pluginId), ['B', 'A'])
  assert.deepEqual(uiOrd.listUi().map((u) => u.pluginId), ['B', 'A'])

  const cap = new CapabilityRegistry()
  const uiComp = new UiRegistry()
  cap.registerAction('p1', { id: 'ui_comp', description: 'UI', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, visibility: 'ui', idempotent: true, handler: () => ({}) })
  cap.registerAction('p1', { id: 'internal_op', description: 'Int', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, visibility: 'internal', idempotent: true, handler: () => ({}) })
  uiComp.registerUi('p1', 'composer.completer', { id: 'c_ui', trigger: '@', label: 'UI', source: { kind: 'action', actionId: 'ui_comp' } })
  assert.doesNotThrow(() => assertUiCompleterActionBindings('p1', uiComp, cap, new Map(), false))
  uiComp.registerUi('p1', 'composer.completer', { id: 'c_internal', trigger: '#', label: 'Int', source: { kind: 'action', actionId: 'internal_op' } })
  throwsCode(() => assertUiCompleterActionBindings('p1', uiComp, cap, new Map(), false), 'invalid_ui_spec', 400)
})
