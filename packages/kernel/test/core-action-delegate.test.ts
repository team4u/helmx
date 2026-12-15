import { test } from 'vitest'
import assert from 'node:assert/strict'
import { CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, type PluginActionContext } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { ActionRegistry } from '../src/plugins/capability-registry/action-registry.js'
import { PluginHost } from '../src/plugins/plugin-host.js'
import { assertRejectsCode, createPluginHostBackendFixture, MemoryDocStore, useTempDir } from './helpers.js'

const ECHO_INPUT = { type: 'object', properties: { value: { type: 'number' } }, required: ['value'], additionalProperties: false }
const ECHO_OUTPUT = { type: 'object', properties: { value: { type: 'number' }, by: { type: 'string' } }, required: ['value', 'by'] }
const coreEchoSpec = (id: string) => ({ id, description: `Delegated ${id}`, exposeToPrompt: false, idempotent: true, cli: { hidden: true }, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT })

test('delegated core actions: catalog/visibility/guard/missing-target/disable-enable lifecycle and live-task tracking', async (t) => {
  const dataDir = useTempDir(t, 'helmx-core-delegate-')
  const seen: Array<{ input: unknown; context: PluginActionContext }> = []
  const guardCalls: unknown[] = []
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })

  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: Object.assign(createPluginHostBackendFixture(), { onEvent: () => () => {}, emitEvent: () => {} }),
    docs: new MemoryDocStore(),
  })
  t.onTestFinished(() => host.dispose())

  await host.register({
    id: 'test:impl',
    definePlugin(ctx) {
      ctx.action({
        id: 'echo', description: 'Internal impl', visibility: 'internal', inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
        handler: (input: { value: number }, context) => { seen.push({ input, context }); return { value: input.value, by: 'plugin' } },
      })
    },
  }, { enabled: true })
  await host.register({
    id: 'test:guard',
    definePlugin(ctx) { ctx.provide(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, { assertActionAllowed(input: unknown) { guardCalls.push(input) } }) },
  }, { enabled: true })
  await host.register({
    id: 'test:slow',
    definePlugin(ctx) {
      ctx.action({
        id: 'wait', description: 'Slow impl', visibility: 'internal', inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
        async handler(input: { value: number }) { await gate; return { value: input.value, by: 'slow' } },
      })
    },
  }, { enabled: true })

  host.registerCoreAction('core:demo', coreEchoSpec('echo'), { delegate: { pluginId: 'test:impl', actionId: 'echo' } })
  host.registerCoreAction('core:demo', coreEchoSpec('missing_action'), { delegate: { pluginId: 'test:impl', actionId: 'nope' } })
  host.registerCoreAction('core:demo', coreEchoSpec('missing_plugin'), { delegate: { pluginId: 'test:missing', actionId: 'nope' } })
  host.registerCoreAction('core:demo', { ...coreEchoSpec('wait'), idempotent: false }, { delegate: { pluginId: 'test:slow', actionId: 'wait' } })

  // 1. Catalog & visibility
  const listed = host.listActions()
  const echo = listed.find((m) => m.pluginId === 'core:demo' && m.id === 'echo')!
  assert.ok(echo.idempotent === true && echo.exposeToPrompt === false)
  assert.deepEqual(echo.cli, { hidden: true })
  assert.equal(listed.find((m) => m.pluginId === 'test:impl' && m.id === 'echo')?.visibility, 'internal')
  assert.equal(listed.some((m) => m.pluginId === 'core:demo' && m.id === 'missing_action'), true)
  assert.equal(listed.some((m) => m.pluginId === 'core:demo' && m.id === 'missing_plugin'), false)

  // 2. Invocation, delegate stamping, visibility & schema validation
  assert.deepEqual(host.prepareAction('core:demo', 'echo', { value: 1 }, {}), { idempotent: true, readOnly: false })
  assert.deepEqual(await host.invokeAction('core:demo', 'echo', { value: 1 }, { conversationId: 7 }, { surface: 'http', authKind: 'process' }), { value: 1, by: 'plugin' })
  assert.equal(seen[0]!.context.callerPluginId, 'core:demo')
  assert.equal(seen[0]!.context.conversationId, 7)
  assert.equal(seen[0]!.context.authKind, undefined)
  await assertRejectsCode(() => host.invokeAction('test:impl', 'echo', { value: 1 }, {}, { surface: 'http' }), 'action_visibility_forbidden', 403)
  await assertRejectsCode(() => host.invokeAction('core:demo', 'echo', { value: 'x' }, {}, { surface: 'http' }), 'validation_error', 400)

  // 3. Plan Mode guard runs once with caller's true surface
  guardCalls.length = 0
  await host.invokeAction('core:demo', 'echo', { value: 2 }, { conversationId: 7 }, { surface: 'http', authKind: 'user' })
  assert.equal(guardCalls.length, 0)
  await host.invokeAction('core:demo', 'echo', { value: 3 }, { conversationId: 7 }, { surface: 'http', authKind: 'process' })
  assert.deepEqual(guardCalls, [{ conversationId: 7, pluginId: 'core:demo', actionId: 'echo', idempotent: true, surface: 'run_action' }])
  await host.invokeAction('core:demo', 'echo', { value: 4 }, { conversationId: 7 }, { surface: 'plugin', callerPluginId: 'test:guard' })
  assert.equal(guardCalls.length, 2)
  assert.equal((guardCalls[1] as { surface: string }).surface, 'plugin')
  assert.equal(seen.at(-1)!.context.callerPluginId, 'core:demo')

  // 4. Missing delegate targets -> 404
  await assertRejectsCode(async () => host.prepareAction('core:demo', 'missing_plugin', { value: 1 }, {}), 'unknown_plugin', 404)
  await assertRejectsCode(() => host.invokeAction('core:demo', 'missing_plugin', { value: 1 }, {}, { surface: 'http' }), 'unknown_plugin', 404)
  await assertRejectsCode(async () => host.prepareAction('core:demo', 'missing_action', { value: 1 }, {}), 'unknown_action', 404)
  await assertRejectsCode(() => host.invokeAction('core:demo', 'missing_action', { value: 1 }, {}, { surface: 'http' }), 'unknown_action', 404)

  // 5. Disable hides identity & rejects with 409 plugin_disabled; enable restores
  await host.disable('test:impl')
  const disabled = host.listActions()
  assert.equal(disabled.some((m) => (m.pluginId === 'core:demo' && (m.id === 'echo' || m.id === 'missing_plugin')) || m.pluginId === 'test:impl'), false)
  await assertRejectsCode(async () => host.prepareAction('core:demo', 'echo', { value: 1 }, {}), 'plugin_disabled', 409)
  await assertRejectsCode(() => host.invokeAction('core:demo', 'echo', { value: 1 }, {}, { surface: 'http' }), 'plugin_disabled', 409)
  await host.enable('test:impl')
  assert.deepEqual(await host.invokeAction('core:demo', 'echo', { value: 5 }, {}, { surface: 'http' }), { value: 5, by: 'plugin' })

  // 6. Live task tracking lands on delegate plugin & blocks disable; core target rejected
  const pending = host.invokeAction('core:demo', 'wait', { value: 1 }, {}, { surface: 'http' })
  await new Promise((r) => setImmediate(r))
  assert.equal(host.activeTaskCount('core:demo'), 0)
  assert.equal(host.activeTaskCount('test:slow'), 1)
  await assertRejectsCode(() => host.disable('test:slow'), 'plugin_has_live_tasks', 409)
  release()
  assert.deepEqual(await pending, { value: 1, by: 'slow' })
  await host.disable('test:slow')
  assert.equal(host.activeTaskCount('test:slow'), 0)

  assert.throws(
    () => host.registerCoreAction('core:demo', coreEchoSpec('bad1'), { delegate: { pluginId: 'core:other', actionId: 'x' } }),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_action_spec' && err.status === 400,
  )
})

test('ActionRegistry rejects handler + delegate together without registering either', () => {
  const registry = new ActionRegistry()
  const spec = coreEchoSpec('echo')
  const delegate = { pluginId: 'test:impl', actionId: 'echo' }
  const siblingTools = new Map<string, unknown>()
  assert.throws(
    () => registry.register('core:demo', { ...spec, handler: () => ({ value: 0, by: 'kernel' }) }, siblingTools, delegate),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_action_spec' && err.status === 400 && /cannot declare both a handler and a delegate/.test(err.message),
  )
  assert.equal(registry.get('core:demo', 'echo'), undefined)
  registry.register('core:demo', spec, siblingTools, delegate)
  assert.deepEqual(registry.get('core:demo', 'echo')?.delegate, delegate)
  assert.equal(registry.get('core:demo', 'echo')?.handler, undefined)
})

test('readOnly declaration + intent:query gate: server-side, re-checked on the final delegate target, never borrowed from Plan Mode', async (t) => {
  const dataDir = useTempDir(t, 'helmx-readonly-gate-')
  const executed: string[] = []
  const guardCalls: unknown[] = []

  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: Object.assign(createPluginHostBackendFixture(), { onEvent: () => () => {}, emitEvent: () => {} }),
    docs: new MemoryDocStore(),
  })
  t.onTestFinished(() => host.dispose())

  await host.register({
    id: 'test:ro',
    definePlugin(ctx) {
      ctx.action({
        id: 'pure_read', description: 'Read only', idempotent: true, readOnly: true, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
        handler: (input: { value: number }) => { executed.push('pure_read'); return { value: input.value, by: 'plugin' } },
      })
      // Idempotent *write* (e.g. mark-as-read): replay-safe but NOT read-only. Must be refused for `query`.
      ctx.action({
        id: 'idempotent_write', description: 'Idempotent write', idempotent: true, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
        handler: (input: { value: number }) => { executed.push('idempotent_write'); return { value: input.value, by: 'plugin' } },
      })
      // Undeclared action: neither idempotent nor readOnly.
      ctx.action({
        id: 'plain', description: 'Plain', inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
        handler: (input: { value: number }) => { executed.push('plain'); return { value: input.value, by: 'plugin' } },
      })
    },
  }, { enabled: true })
  await host.register({
    id: 'test:guard',
    definePlugin(ctx) { ctx.provide(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, { assertActionAllowed(input: unknown) { guardCalls.push(input) } }) },
  }, { enabled: true })

  // A delegating core action: its own metadata is irrelevant to the gate — the *final* target decides.
  host.registerCoreAction('core:demo', { ...coreEchoSpec('to_pure'), readOnly: false }, { delegate: { pluginId: 'test:ro', actionId: 'pure_read' } })
  host.registerCoreAction('core:demo', { ...coreEchoSpec('to_write'), readOnly: true }, { delegate: { pluginId: 'test:ro', actionId: 'idempotent_write' } })

  // 1. Declaration is in the catalog (same trust level as `idempotent`: plugin self-declared, but hard-constrained server-side)
  const listed = host.listActions()
  assert.equal(listed.find((m) => m.pluginId === 'test:ro' && m.id === 'pure_read')?.readOnly, true)
  assert.equal(listed.find((m) => m.pluginId === 'test:ro' && m.id === 'idempotent_write')?.readOnly, undefined)
  assert.deepEqual(host.prepareAction('test:ro', 'pure_read', { value: 1 }, {}), { idempotent: true, readOnly: true })

  // 2. Default intent: zero behaviour change — every action still runs as before
  for (const id of ['pure_read', 'idempotent_write', 'plain']) {
    assert.deepEqual(await host.invokeAction('test:ro', id, { value: 1 }, {}, { surface: 'http' }), { value: 1, by: 'plugin' })
  }
  assert.deepEqual(await host.invokeAction('core:demo', 'to_write', { value: 1 }, {}, { surface: 'http' }), { value: 1, by: 'plugin' })
  executed.length = 0

  // 3. intent:query — only `readOnly: true` runs; idempotent writes and undeclared actions are refused 403 before any handler runs
  assert.deepEqual(await host.invokeAction('test:ro', 'pure_read', { value: 2 }, {}, { surface: 'http', intent: 'query' }), { value: 2, by: 'plugin' })
  await assertRejectsCode(() => host.invokeAction('test:ro', 'idempotent_write', { value: 2 }, {}, { surface: 'http', intent: 'query' }), 'action_not_read_only', 403)
  await assertRejectsCode(() => host.invokeAction('test:ro', 'plain', { value: 2 }, {}, { surface: 'http', intent: 'query' }), 'action_not_read_only', 403)
  assert.deepEqual(executed, ['pure_read'])

  // 4. Delegation: intent survives the hop and is re-verified against the FINAL action, not the delegating entry's metadata
  assert.deepEqual(await host.invokeAction('core:demo', 'to_pure', { value: 3 }, {}, { surface: 'http', intent: 'query' }), { value: 3, by: 'plugin' })
  const refused = await host.invokeAction('core:demo', 'to_write', { value: 3 }, {}, { surface: 'http', intent: 'query' }).then(() => 'ran', (err: unknown) => err)
  assert.ok(refused instanceof HelmxError && refused.code === 'action_not_read_only' && refused.status === 403)
  const details = (refused as HelmxError).details as Record<string, unknown>
  assert.equal(details['pluginId'], 'test:ro')
  assert.equal(details['actionId'], 'idempotent_write')
  assert.deepEqual(executed, ['pure_read', 'pure_read'])

  // 5. Normal permission checks still run first: `query` never widens visibility or input validation
  await host.register({
    id: 'test:internal',
    definePlugin(ctx) {
      ctx.action({
        id: 'hidden_read', description: 'Hidden', visibility: 'internal', idempotent: true, readOnly: true, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
        handler: (input: { value: number }) => ({ value: input.value, by: 'plugin' }),
      })
    },
  }, { enabled: true })
  await assertRejectsCode(() => host.invokeAction('test:internal', 'hidden_read', { value: 1 }, {}, { surface: 'http', intent: 'query' }), 'action_visibility_forbidden', 403)
  await assertRejectsCode(() => host.invokeAction('test:ro', 'pure_read', { value: 'x' }, {}, { surface: 'http', intent: 'query' }), 'validation_error', 400)

  // 6. The read-only gate is NOT the Plan Mode guard: a `query` refusal happens even for a user-surface HTTP call
  //    (where the conversation guard is not invoked at all) and the guard still receives the unchanged `idempotent` flag.
  guardCalls.length = 0
  executed.length = 0
  await assertRejectsCode(() => host.invokeAction('test:ro', 'idempotent_write', { value: 4 }, { conversationId: 7 }, { surface: 'http', authKind: 'user', intent: 'query' }), 'action_not_read_only', 403)
  assert.equal(guardCalls.length, 0)
  assert.deepEqual(executed, [])
  await host.invokeAction('test:ro', 'pure_read', { value: 5 }, { conversationId: 7 }, { surface: 'http', authKind: 'process', intent: 'query' })
  assert.deepEqual(guardCalls, [{ conversationId: 7, pluginId: 'test:ro', actionId: 'pure_read', idempotent: true, surface: 'run_action' }])

  // 7. Declaration validation: readOnly must be boolean, and readOnly:true requires idempotent:true
  assert.throws(
    () => host.registerCoreAction('core:demo', { ...coreEchoSpec('bad_ro'), idempotent: undefined, readOnly: true, handler: () => ({ value: 0, by: 'k' }) }),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400 && /readOnly: true requires idempotent: true/.test(err.message),
  )
  assert.throws(
    () => host.registerCoreAction('core:demo', { ...coreEchoSpec('bad_ro2'), readOnly: 'yes' as unknown as boolean, handler: () => ({ value: 0, by: 'k' }) }),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400 && /readOnly must be a boolean/.test(err.message),
  )
  await assertRejectsCode(() => host.invokeAction('core:demo', 'bad_ro', { value: 1 }, {}, { surface: 'http' }), 'unknown_action', 404)
})

test('intent=query delegate hop: invocable range is preserved per hop (liveness, visibility, scope) and the guard runs on the true caller exactly once', async (t) => {
  const dataDir = useTempDir(t, 'helmx-readonly-hop-')
  const executed: string[] = []
  const guardCalls: unknown[] = []

  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: Object.assign(createPluginHostBackendFixture(), { onEvent: () => () => {}, emitEvent: () => {} }),
    docs: new MemoryDocStore(),
  })
  t.onTestFinished(() => host.dispose())

  await host.register({
    id: 'test:leaf',
    definePlugin(ctx) {
      ctx.action({
        id: 'read', description: 'Leaf read', visibility: 'internal', idempotent: true, readOnly: true, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
        handler: (input: { value: number }, context: PluginActionContext) => { executed.push(`leaf:${String(context.callerPluginId)}`); return { value: input.value, by: 'leaf' } },
      })
      ctx.action({
        id: 'write', description: 'Leaf write', visibility: 'internal', inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
        handler: (input: { value: number }) => { executed.push('write'); return { value: input.value, by: 'leaf' } },
      })
    },
  }, { enabled: true })
  await host.register({
    id: 'test:guard',
    definePlugin(ctx) { ctx.provide(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, { assertActionAllowed(input: unknown) { guardCalls.push(input) } }) },
  }, { enabled: true })

  // Production shape of a delegate: core action → plugin action (a 2nd hop is impossible by construction, asserted below)
  host.registerCoreAction('core:chain', { ...coreEchoSpec('read'), visibility: 'public' }, { delegate: { pluginId: 'test:leaf', actionId: 'read' } })
  host.registerCoreAction('core:chain', { ...coreEchoSpec('write'), visibility: 'public', readOnly: true }, { delegate: { pluginId: 'test:leaf', actionId: 'write' } })
  // A core delegate can only target a non-core plugin, so no chain can exceed one hop and no hop can hide behind another
  assert.throws(
    () => host.registerCoreAction('core:chain', coreEchoSpec('nested'), { delegate: { pluginId: 'core:other', actionId: 'x' } }),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_action_spec' && /delegate\.pluginId must be a non-core plugin id/.test(err.message),
  )

  // 1. `query` crosses the hop; the leaf is stamped with the delegating plugin (existing), not the HTTP caller
  assert.deepEqual(await host.invokeAction('core:chain', 'read', { value: 1 }, {}, { surface: 'http', intent: 'query' }), { value: 1, by: 'leaf' })
  assert.deepEqual(executed, ['leaf:core:chain'])
  executed.length = 0

  // 2. Visibility is re-checked at the hop: the internal leaf is not HTTP-callable even with `query` (intent grants no visibility)
  await assertRejectsCode(() => host.invokeAction('test:leaf', 'read', { value: 1 }, {}, { surface: 'http', intent: 'query' }), 'action_visibility_forbidden', 403)
  assert.deepEqual(executed, [])

  // 3. Liveness is re-checked at the hop: disabling the leaf stops the chain with 409 before any handler
  await host.disable('test:leaf')
  await assertRejectsCode(() => host.invokeAction('core:chain', 'read', { value: 1 }, {}, { surface: 'http', intent: 'query' }), 'plugin_disabled', 409)
  await host.enable('test:leaf')

  // 4. A write at the end of a read-only-looking entry is refused at the hop target; details name the FINAL action, not the entry
  const refused = await host.invokeAction('core:chain', 'write', { value: 1 }, {}, { surface: 'http', intent: 'query' }).then(() => 'ran', (err: unknown) => err)
  assert.ok(refused instanceof HelmxError && refused.code === 'action_not_read_only' && refused.status === 403)
  const details = (refused as HelmxError).details as Record<string, unknown>
  assert.equal(details['pluginId'], 'test:leaf')
  assert.equal(details['actionId'], 'write')
  assert.deepEqual(executed, [])

  // 5. The guard runs exactly once per call, on the entry with the true caller identity; `query` neither skips nor duplicates it
  guardCalls.length = 0
  await host.invokeAction('core:chain', 'read', { value: 2 }, { conversationId: 7 }, { surface: 'http', authKind: 'process', intent: 'query' })
  assert.deepEqual(guardCalls, [{ conversationId: 7, pluginId: 'core:chain', actionId: 'read', idempotent: true, surface: 'run_action' }])
  // And a `query` refusal still happens when the guard is NOT invoked (plain user surface) — the two mechanisms are independent
  guardCalls.length = 0
  executed.length = 0
  await assertRejectsCode(() => host.invokeAction('core:chain', 'write', { value: 2 }, { conversationId: 7 }, { surface: 'http', authKind: 'user', intent: 'query' }), 'action_not_read_only', 403)
  assert.equal(guardCalls.length, 0)
  assert.deepEqual(executed, [])
})
