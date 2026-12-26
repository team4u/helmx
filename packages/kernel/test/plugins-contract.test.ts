/**
 * Core plugin contract tests: conversation scopes, public documents, host lifecycle ports,
 * relative routes, and action CLI metadata extensions.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { CONVERSATION_TOOL_POLICY_CAPABILITY_ID, HelmxError, type ConversationToolPolicyCapability, type ConversationScope, type ConversationSummary, type PluginDefinition, type PluginDocHandle } from '@helmx/protocol'
import { createBarrier, type CleanupRegistrar } from './helpers.js'
import { action } from './plugin-specs.js'
import { captureHostApi, makeTestPlugin, makeConversation, openTestPluginHost } from './helpers/plugin-fixture.js'

async function openContractHost(t: CleanupRegistrar) {
  const conversations = new Map<number, ConversationSummary>([
    [1, makeConversation(1, { profileId: 'assistant', tags: ['root'] })],
    [2, makeConversation(2, { profileId: 'superagent', tags: ['router'] })],
    [3, makeConversation(3, { profileId: 'watchdog', tags: ['watchdog'] })],
    [5, makeConversation(5, { profileId: 'worker', tags: ['worker'] })],
  ])
  const managed = new Map<string, { conversationId: number; pluginId: string }>()
  const workflowListeners = new Set<(run: unknown) => void | Promise<void>>()
  const marked: Array<{ id: number; owner: string }> = []
  const updatedCalls: Array<{ id: number; patch: unknown }> = []

  const getConversation = (id: number) => {
    const found = conversations.get(id)
    if (!found) throw new HelmxError('not_found', `conversation missing: ${id}`, 404)
    return found
  }
  const bundle = await openTestPluginHost(t, {
    prefix: 'helmx-plugins-contract-',
    hostOverrides: {
      listConversations: () => [...conversations.values()],
      getConversation,
      updateConversation: async (id, patch) => { updatedCalls.push({ id, patch }); return getConversation(id) },
      manageConversation: (id, pluginId) => {
        const key = `${id}:${pluginId}`
        managed.set(key, { conversationId: id, pluginId })
        return () => { managed.delete(key) }
      },
      markConversationOwnership: (id, owner) => { marked.push({ id, owner }) },
      onEvent: (_type: string, listener: (payload: unknown) => void) => {
        workflowListeners.add(listener)
        return () => { workflowListeners.delete(listener) }
      },
    },
  })
  return { ...bundle, conversations, managed, workflowListeners, marked, updatedCalls }
}

const scopedToolName = (pluginId: string) => `scoped_tool_${pluginId.replaceAll(/[^A-Za-z0-9]/g, '_')}`

function registerScoped(ctx: Parameters<PluginDefinition['definePlugin']>[0], name: string, scope: { tool?: ConversationScope; action?: ConversationScope }) {
  const schema = { type: 'object' }
  const ok = () => ({ ok: true })
  ctx.tool({ name, description: 'x', inputSchema: schema, scope: scope.tool, execute: ok })
  ctx.action(action('scoped_action', { description: 'x', inputSchema: schema, outputSchema: schema, scope: scope.action, handler: ok }))
}

function scopedPlugin(id: string, scope: Parameters<typeof registerScoped>[2]) {
  return makeTestPlugin(id, ctx => registerScoped(ctx, scopedToolName(id), scope))
}

// --- 1. ConversationScope registration & UI matchMeta ---

test('scope & timeline matchMeta registration boundaries validate strictly and roll back', async (t) => {
  const { host } = await openContractHost(t)
  const badScopes: unknown[] = [
    'not-object', 42, null, new Map([['tags', ['a']]]), ['tags'],
    { conversationIds: '2,3' }, { tags: [1, 'ok'] }, { profileIds: [''] },
    { modelProviders: 'example' }, { modelProviders: [''] }, { modelProviders: [42] },
    { conversationIds: [0] }, { conversationIds: [1.5] }, { conversationIds: [-1] },
    { unknownField: ['x'] }, { tags: 'worker' }, { ownedBy: 'bot' }, { ownedBy: 1 },
    { topLevelOnly: 'true' }, { topLevelOnly: 1 },
  ]
  for (const [i, scope] of badScopes.entries()) {
    await rejectsCode(() => host.register(scopedPlugin(`p:bad-${i}`, { tool: scope as ConversationScope })), 'invalid_plugin_scope', 400)
  }
  await rejectsCode(() => host.register(scopedPlugin('p:bad-act', { action: { tags: [new Date() as never] } })), 'invalid_plugin_scope')
  await rejectsCode(() => host.register({ id: 'p:ui-scope', definePlugin: (ctx) => { ctx.ui.screen({ id: 's', label: 'x', scope: { bogus: [1] } as never }) } }), 'invalid_plugin_scope')
  for (const [i, matchMeta] of [{ renderer: '' }, { renderer: 1 }, { renderer: 'ok', extra: 1 }, 'nope', {}].entries()) {
    await rejectsCode(
      () => host.register({ id: `p:mm-${i}`, definePlugin: (ctx) => { ctx.ui.timelineRenderer({ id: 'r', kinds: ['x'], matchMeta: matchMeta as never }) } }),
      'invalid_ui_spec',
    )
  }
  assert.equal(host.list().length, 0)

  await host.register(scopedPlugin('p:ok', { tool: { conversationIds: [1, 2], tags: ['worker'], ownedBy: 'human', topLevelOnly: true } }))
  await host.register(makeTestPlugin('p:ui-ok', (ctx) => {
    ctx.ui.screen({ id: 's', label: 'x', scope: { profileIds: ['superagent'] } })
    ctx.ui.timelineRenderer({ id: 'r', kinds: ['worker.report'], matchMeta: { renderer: 'card' } })
  }))
  assert.equal(host.list().length, 2)
  assert.deepEqual((host.listUi().find((u) => u.surface === 'screen')?.spec as { scope?: unknown }).scope, { profileIds: ['superagent'] })
  assert.deepEqual((host.listUi().find((u) => u.surface === 'timeline.renderer')?.spec as { matchMeta?: unknown }).matchMeta, { renderer: 'card' })
})

// --- 2. Scope filtering & execution double-validation ---

test('conversation tool policies intersect, cover process admission and expire with their providers', async t => {
  const { host, conversations } = await openContractHost(t)
  const conversationId = 1
  const current = conversations.get(conversationId)!
  const context = { conversationId }
  await host.register(makeTestPlugin('p:actions', ctx => {
    ctx.action(action('replace', { idempotent: true, exposeAsTool: { name: 'do_replace' } }))
    ctx.action(action('check', { idempotent: true, readOnly: true, exposeAsTool: { name: 'do_check' } }))
  }))
  for (const readOnlyActions of [true, false]) {
    await host.register(makeTestPlugin(readOnlyActions ? 'p:readonly' : 'p:exclude', ctx => {
      ctx.provide<ConversationToolPolicyCapability>(CONVERSATION_TOOL_POLICY_CAPABILITY_ID, {
        appliesTo: id => id === conversationId,
        resolve: () => ({ allowsTool: name => readOnlyActions || name !== 'do_check', readOnlyActions }),
      })
    }))
  }
  assert.equal(host.listTools(current).length, 0)
  assert.equal(host.requiresHostTools(conversationId), true)
  assert.equal(host.requiresHostTools(2), false)
  assert.equal(host.listActions(conversationId).length, 0)
  assert.equal(host.listTools(conversations.get(2)!).length, 2)
  assert.equal(host.listActions().length, 2)
  const guard = (actionId: string) => host.assertConversationActionGuard({ conversationId, pluginId: 'p:actions', actionId, idempotent: true, surface: 'run_action' })
  throwsCode(() => guard('replace'), 'action_read_only_violation')
  throwsCode(() => guard('check'), 'conversation_scope_violation')
  await rejectsCode(() => host.executeTool('do_replace', {}, context), 'action_read_only_violation', 403)
  await rejectsCode(() => host.executeTool('p:actions.check', {}, context), 'conversation_scope_violation', 403)
  await host.disable('p:exclude')
  assert.deepEqual(host.listTools(current).map(t => t.name), ['do_check'])
  assert.deepEqual(await host.executeTool('do_check', {}, context), {})
  await host.disable('p:readonly')
  assert.equal(host.toolPolicy(conversationId), undefined)
  assert.equal(host.requiresHostTools(conversationId), false)
  assert.deepEqual(await host.executeTool('do_replace', {}, context), {})
})

test('scope enforcement: ownedBy/topLevelOnly, modelProviders, profileIds/tags, empty arrays, live lookup, and exposeAsTool', async (t) => {
  const { host, conversations } = await openContractHost(t)

  async function checkScope(id: string, cid: number, allowed: boolean, name = scopedToolName(id)) {
    assert.equal(host.listTools(conversations.get(cid)!).some(t => t.name === name), allowed)
    for (const call of [() => host.executeTool(name, {}, { conversationId: cid }), () => host.invokeAction(id, 'scoped_action', {}, { conversationId: cid })]) {
      if (allowed) assert.deepEqual(await call(), { ok: true })
      else await rejectsCode(call, 'conversation_scope_violation', 403)
    }
  }

  // ownedBy + topLevelOnly
  const hrScope = { topLevelOnly: true, ownedBy: 'human' as const }
  const rootTool = 'scoped_tool_human_root'
  await host.register(makeTestPlugin('p:human-root', ctx => {
    registerScoped(ctx, rootTool, { tool: hrScope, action: hrScope })
    ctx.ui.workbenchPanel({ id: 'panel', label: 'Panel', scope: hrScope })
  }))
  conversations.set(11, makeConversation(11, { profileId: 'worker', parentConversationId: 1, ownedBy: 'human' }))
  conversations.set(12, makeConversation(12, { profileId: 'assistant', ownedBy: 'helmx' }))
  for (const [cid, allowed] of [[1, true], [11, false], [12, false]] as const) await checkScope('p:human-root', cid, allowed, rootTool)
  assert.deepEqual(host.listActions().find((a) => a.pluginId === 'p:human-root')?.scope, hrScope)
  assert.deepEqual((host.listUi().find((u) => u.pluginId === 'p:human-root')?.spec as { scope?: unknown }).scope, hrScope)

  // modelProviders tracks live model switches
  const mpScope = { modelProviders: ['example'] }
  await host.register(scopedPlugin('p:mp', { tool: mpScope, action: mpScope }))
  for (const [model, allowed] of [['example/group/nested-model', true], ['another/model', false]] as const) {
    conversations.get(1)!.model = model
    await checkScope('p:mp', 1, allowed)
  }

  // profileIds / tags / exposeAsTool / empty array / undefined / no-conversationId / live delete 404
  const { host: h2, conversations: c2 } = await openContractHost(t)
  await h2.register(scopedPlugin('p:super', { tool: { profileIds: ['superagent', 'watchdog'] }, action: { profileIds: ['superagent', 'watchdog'] } }))
  await h2.register(makeTestPlugin('p:worker', (ctx) => {
    ctx.action({ id: 'archive', description: 'a', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, scope: { tags: ['worker'] }, exposeAsTool: true, handler: () => ({ archived: true }) })
  }))
  await h2.register(makeTestPlugin('p:derived', (ctx) => {
    ctx.action({ id: 'patrol', description: 'p', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, scope: { profileIds: ['watchdog'] }, exposeAsTool: true, handler: () => ({ patrolled: true }) })
  }))
  await h2.register(scopedPlugin('p:none', { tool: { conversationIds: [] } }))
  await h2.register(scopedPlugin('p:partial', { tool: { profileIds: ['superagent'], tags: [] } }))
  await h2.register(scopedPlugin('p:open', { tool: { profileIds: undefined } }))

  assert.equal(h2.listTools().length, 6)
  assert.deepEqual(h2.listTools(c2.get(2)!).map((x) => x.sourcePluginId).sort(), ['p:open', 'p:super'])
  assert.deepEqual(h2.listTools(c2.get(5)!).map((x) => x.sourcePluginId).sort(), ['p:open', 'p:worker'])
  assert.deepEqual(h2.listTools(c2.get(1)!).map((x) => x.sourcePluginId), ['p:open'])

  // Execution double-validation + missing conversationId allowed + unscoped everywhere
  await rejectsCode(() => h2.executeTool(scopedToolName('p:super'), {}, { conversationId: 1 }), 'conversation_scope_violation', 403)
  await rejectsCode(() => h2.invokeAction('p:super', 'scoped_action', {}, { conversationId: 1 }), 'conversation_scope_violation', 403)
  assert.deepEqual(await h2.executeTool(scopedToolName('p:super'), {}, { conversationId: 2 }), { ok: true })
  assert.deepEqual(await h2.invokeAction('p:super', 'scoped_action', {}, { conversationId: 2 }), { ok: true })
  assert.deepEqual(await h2.invokeAction('p:super', 'scoped_action', {}), { ok: true })
  assert.deepEqual(await h2.executeTool(scopedToolName('p:open'), {}, { conversationId: 1 }), { ok: true })

  // exposeAsTool derived tool inherits scope + manifest preserves scope
  const patrolAlias = h2.listTools(c2.get(3)!).find((x) => x.sourcePluginId === 'p:derived')!.name
  assert.deepEqual(await h2.executeTool(patrolAlias, {}, { conversationId: 3 }), { patrolled: true })
  await rejectsCode(() => h2.executeTool(patrolAlias, {}, { conversationId: 1 }), 'conversation_scope_violation')
  assert.deepEqual(h2.listActions().find((a) => a.id === 'patrol')?.scope, { profileIds: ['watchdog'] })

  // Missing / deleted conversation -> 404 not_found
  await h2.register(scopedPlugin('p:gone', { tool: { conversationIds: [999] }, action: { conversationIds: [999] } }))
  await rejectsCode(() => h2.executeTool(scopedToolName('p:gone'), {}, { conversationId: 999 }), 'not_found', 404)
  c2.delete(1)
  await rejectsCode(() => h2.invokeAction('p:gone', 'scoped_action', {}, { conversationId: 1 }), 'not_found')
})

// --- 3. Public documents ---

test('public docs: events, getPublicDoc 404 unification, JSON validation, duplicate rollback, and opts check', async (t) => {
  const { host, eventPayloads } = await openContractHost(t)
  const docEvents = () =>
    eventPayloads.filter((e) => e.type === 'plugin.doc.updated').map((e) => (e.payload as { doc: { pluginId: string; name: string; value: { n: number } } }).doc)

  // Duplicate doc rolls back completely
  await rejectsCode(() => host.register(makeTestPlugin('p:dup', (ctx) => { ctx.doc('w', { n: 0 }, { public: true }); ctx.doc('w', { n: 0 }, { public: true }) })), 'duplicate_doc')
  assert.equal(host.list().length, 0)

  // Invalid opts rejected
  for (const [id, opts] of [['p:do1', { public: true, extra: 1 }], ['p:do2', { public: 'yes' }]] as const) {
    await rejectsCode(() => host.register({ id, definePlugin: (ctx) => { ctx.doc('k', { n: 0 }, opts as never) } }), 'invalid_doc_spec')
  }

  let pubH!: PluginDocHandle<{ n: number }>
  let privH!: PluginDocHandle<{ n: number }>
  await host.register(makeTestPlugin('p:docs', (ctx) => {
    ctx.doc('fresh', { n: 7 }, { public: true })
    pubH = ctx.doc('pub', { n: 0 }, { public: true })
    privH = ctx.doc('secret', { n: 0 })
  }))

  assert.deepEqual(host.getPublicDoc('p:docs', 'fresh'), { pluginId: 'p:docs', name: 'fresh', value: { n: 7 } })
  assert.deepEqual(host.getPublicDoc('p:docs', 'pub'), { pluginId: 'p:docs', name: 'pub', value: { n: 0 } })
  pubH.set({ n: 1 })
  pubH.update((c) => ({ n: c.n + 1 }))
  privH.set({ n: 9 })
  assert.deepEqual(docEvents().map((d) => [d.pluginId, d.name, d.value.n]), [['p:docs', 'pub', 1], ['p:docs', 'pub', 2]])

  throwsCode(() => pubH.set({ n: NaN }), 'invalid_json_value')
  assert.equal(docEvents().length, 2)

  for (const [pid, name] of [['p:docs', 'secret'], ['p:docs', 'missing'], ['p:none', 'any']] as const) {
    throwsCode(() => host.getPublicDoc(pid, name), 'plugin_doc_not_found')
  }
  await host.disable('p:docs')
  throwsCode(() => host.getPublicDoc('p:docs', 'fresh'), 'plugin_doc_not_found')
})

// --- 4. Host lifecycle ports ---

test('host lifecycle ports: manageConversation, rollback, onEvent in-flight guard, stale epoch, and forwarding', async (t) => {
  const { host, managed, workflowListeners, marked, updatedCalls } = await openContractHost(t)

  // manageConversation injects pluginId, manual release idempotent, auto-release on disable
  let release!: () => void
  await host.register({ id: 'p:mgr', definePlugin: (ctx) => { release = ctx.host.manageConversation(2) } })
  assert.ok(managed.has('2:p:mgr'))
  release(); release()
  assert.ok(!managed.has('2:p:mgr'))
  await host.register({ id: 'p:mgr2', definePlugin: (ctx) => { void ctx.host.manageConversation(3) } })
  assert.ok(managed.has('3:p:mgr2'))
  await host.disable('p:mgr2')
  assert.ok(!managed.has('3:p:mgr2'))

  // definePlugin throw & service.start failure roll back lifecycle assets
  await rejectsCode(() => host.register(makeTestPlugin('p:leak', (ctx) => {
    void ctx.host.manageConversation(2)
    void ctx.host.onEvent('workflow.settled', () => {})
    throw new Error('definePlugin crash')
  })), 'plugin_registration_failed')
  assert.equal(managed.size, 0)
  assert.equal(workflowListeners.size, 0)

  let failStart = false
  await host.register(makeTestPlugin('p:leak2', (ctx) => {
    void ctx.host.manageConversation(5)
    ctx.service({ id: 'svc', start: () => { if (failStart) throw new Error('start failed') }, stop: () => {} })
  }))
  await host.disable('p:leak2')
  failStart = true
  await rejectsCode(() => host.enable('p:leak2'), 'plugin_service_start_failed')
  assert.equal(managed.size, 0)

  // onEvent(workflow.settled): dispatch, live-task disable block, auto-unsubscribe
  const settledRuns: string[] = []
  const listenerGate = createBarrier(t)
  await host.register(makeTestPlugin('p:wf', (ctx) => {
    void ctx.host.onEvent('workflow.settled', async (raw) => {
      const { id } = raw as { id: string }
      if (id === 'wf_b') await listenerGate.wait()
      settledRuns.push(id)
    })
  }))
  for (const l of workflowListeners) await l({ id: 'wf_a' })
  assert.deepEqual(settledRuns, ['wf_a'])
  const firing = Promise.all([...workflowListeners].map((l) => l({ id: 'wf_b' })))
  await listenerGate.entered
  await rejectsCode(host.disable('p:wf'), 'plugin_has_live_tasks', 409)
  listenerGate.release()
  await firing
  assert.deepEqual(settledRuns, ['wf_a', 'wf_b'])
  const queued = [...workflowListeners]
  await host.disable('p:wf')
  assert.equal(workflowListeners.size, 0)
  for (const listener of queued) await listener({ id: 'wf_late' })
  assert.deepEqual(settledRuns, ['wf_a', 'wf_b'])

  // Stale epoch rejects lifecycle acquisitions
  const stolenHost = await captureHostApi(host, 'p:seq')
  await host.disable('p:seq')
  throwsCode(() => stolenHost.manageConversation(1), 'plugin_context_expired')
  throwsCode(() => stolenHost.onEvent('workflow.settled', () => {}), 'plugin_context_expired')

  // Forwarding updateConversation / markConversationOwnership / createAsk for builtin:* and external
  await host.register(makeTestPlugin('builtin:fwd', (ctx) => {
    void ctx.host.updateConversation(1, { title: 'renamed' })
    ctx.host.markConversationOwnership(5, 'helmx')
    void ctx.host.createAsk({ conversationId: 1, title: 'confirm', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', title: 'OK' } } } })
  }))
  const extHost = await captureHostApi(host, 'ext:fwd')
  extHost.markConversationOwnership(5, 'human')
  await extHost.updateConversation(1, { title: 'ext-renamed' })
  assert.deepEqual(updatedCalls, [{ id: 1, patch: { title: 'renamed' } }, { id: 1, patch: { title: 'ext-renamed' } }])
  assert.deepEqual(marked, [{ id: 5, owner: 'helmx' }, { id: 5, owner: 'human' }])
})

test('an event queued behind another listener cannot enter a disposed plugin host', async t => {
  const { host, workflowListeners } = await openContractHost(t)
  const received: unknown[] = []
  await host.register(makeTestPlugin('p:subscriber', (ctx) => {
    const doc = ctx.doc('index', {}, { durable: false })
    ctx.host.onEvent('conversation.deleted', () => { received.push(doc.get()) })
  }))
  const snapshot = [...workflowListeners]
  assert.equal(snapshot.length, 1)
  const closing = host.dispose()
  try {
    await snapshot[0]!({ conversationId: 1 })
    assert.deepEqual(received, [])
  } finally { await closing }
})

// --- 5. Relative routes & 6. Action CLI metadata extensions ---

test('relative routes and action CLI extensions (defaultCwd, jsonFileFields, resultExtract, positional)', async (t) => {
  const { host } = await openContractHost(t)

  // Routes
  await host.register({ id: 'builtin:triggers', definePlugin: (ctx) => { ctx.route({ method: 'POST', path: '/webhook/:id', public: true, handler: () => new Response('ok') }) } })
  assert.deepEqual(host.listRoutes().map((r) => [r.path, r.public]), [['/api/plugins/builtin%3Atriggers/routes/webhook/:id', true]])
  for (const [id, path] of [['p:e1', '/api/plugins/p%3Ae1/routes/x'], ['p:e2', '/%2e%2e/other'], ['p:e3', '/hook%zz']] as const) {
    await rejectsCode(() => host.register({ id, definePlugin: (ctx) => { ctx.route({ method: 'GET', path, handler: () => new Response('x') }) } }), 'invalid_route_path')
  }
  assert.equal(host.listRoutes().length, 1)

  // CLI extensions
  const baseSchema = {
    type: 'object',
    properties: { cwd: { type: 'string' }, nodeId: { type: 'string' }, conversationId: { type: 'integer' }, args: {}, wait: { type: 'boolean' } },
  } as const
  await host.register(makeTestPlugin('builtin:cliok', (ctx) => {
    ctx.action({
      id: 'run', description: 'ok', inputSchema: baseSchema, outputSchema: { type: 'object' },
      cli: { command: ['cliok', 'run'], defaultCwd: { field: 'cwd', nodeIdField: 'nodeId', unlessFields: ['conversationId'] }, jsonFileFields: ['args'], resultExtract: { path: ['run', 'result'], requiresFlag: 'wait' } },
      handler: async () => ({ ok: true }),
    })
  }))
  const m = host.listActions().find((x) => x.pluginId === 'builtin:cliok' && x.id === 'run')
  assert.deepEqual([m?.cli?.defaultCwd?.field, m?.cli?.jsonFileFields, m?.cli?.resultExtract], ['cwd', ['args'], { path: ['run', 'result'], requiresFlag: 'wait' }])

  const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>, 'ui'?]> = [
    ['p:badcwd', baseSchema, { defaultCwd: { field: 'missingField' } }],
    ['p:badjson', { type: 'object', properties: { args: {}, argsFile: { type: 'string' } } }, { jsonFileFields: ['args'] }],
    ['p:badext', baseSchema, { resultExtract: { path: ['res'], requiresFlag: 'cwd' } }],
    ['p:badvis', baseSchema, { resultExtract: { path: ['res'] } }, 'ui'],
    ['p:pos-dup', baseSchema, { positional: [{ field: 'cwd' }, { field: 'cwd' }] }],
    ['p:pos-ord', baseSchema, { positional: [{ field: 'cwd' }, { field: 'nodeId', required: true }] }],
    ['p:pos-proto', baseSchema, { positional: [{ field: '__proto__' }] }],
    ['p:pos-tgt', baseSchema, { positional: [{ field: 'cwd', readFileInto: 'wait' }] }],
    ['p:pos-noprop', { type: 'object' }, { positional: [] }],
    ['p:cwd-notype', { properties: { cwd: { type: 'string' } } }, { defaultCwd: { field: 'cwd' } }],
    ['p:timeout', baseSchema, { timeoutMs: -5 }],
  ]
  for (const [id, inputSchema, cli, visibility] of invalidCases) {
    await rejectsCode(
      () => host.register(makeTestPlugin(id, (ctx) => {
        ctx.action({ id: 'a', description: 'bad', ...(visibility ? { visibility } : {}), inputSchema, outputSchema: { type: 'object' }, cli: cli as never, handler: async () => ({}) })
      })),
      'invalid_action_spec',
    )
  }

  // Kernel boundary accepts positional `current` (reserved CLI flag guard belongs to CLI)
  await host.register(makeTestPlugin('p:pos-reserved-ok', (ctx) => {
    ctx.action({
      id: 'a', description: 'ok', inputSchema: { type: 'object', properties: { current: { type: 'string' } } },
      outputSchema: { type: 'object' }, cli: { command: ['posres', 'a'], positional: [{ field: 'current' }] }, handler: async () => ({}),
    })
  }))
})
