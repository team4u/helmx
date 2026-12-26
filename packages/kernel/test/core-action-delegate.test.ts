import { rejectsCode, throwsCode } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, type PluginActionContext } from '@helmx/protocol'
import { ActionRegistry } from '../src/plugins/capability-registry/action-registry.js'
import { assertRejectsCode, createPluginHostBackendFixture, deferred, useTempDir, type CleanupRegistrar } from './helpers.js'
import { createTestPluginHost, makeTestPlugin } from './helpers/plugin-fixture.js'

const ECHO_INPUT = { type: 'object', properties: { value: { type: 'number' } }, required: ['value'], additionalProperties: false }
const ECHO_OUTPUT = { type: 'object', properties: { value: { type: 'number' }, by: { type: 'string' } }, required: ['value', 'by'] }
const coreEchoSpec = (id: string) => ({ id, description: `Delegated ${id}`, exposeToPrompt: false, idempotent: true, cli: { hidden: true }, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT })

function useDelegationHost(t: CleanupRegistrar, prefix: string) {
  const { host } = createTestPluginHost({
    dataDir: useTempDir(t, prefix),
    host: { ...createPluginHostBackendFixture(), onEvent: () => () => {}, emitEvent: () => {} },
  })
  t.onTestFinished(() => host.dispose())
  return host
}

const recordPlanModeGuard = (calls: unknown[]) => makeTestPlugin('test:guard', (ctx) => {
  ctx.provide(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
    assertActionAllowed(input: unknown) { calls.push(input) },
  })
})

test('delegated core actions: catalog/visibility/guard/missing-target/disable-enable lifecycle and live-task tracking', async (t) => {
  const seen: Array<{ input: unknown; context: PluginActionContext }> = []
  const guardCalls: unknown[] = []
  const entered = deferred<void>()
  const gate = deferred<void>()
  const host = useDelegationHost(t, 'helmx-core-delegate-')
  t.onTestFinished(() => gate.resolve())

  await host.register(makeTestPlugin('test:impl', (ctx) => {
    ctx.action({
      id: 'echo', description: 'Internal impl', visibility: 'internal', inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
      handler: (input: { value: number }, context) => { seen.push({ input, context }); return { value: input.value, by: 'plugin' } },
    })
  }), { enabled: true })
  await host.register(recordPlanModeGuard(guardCalls), { enabled: true })
  await host.register(makeTestPlugin('test:slow', (ctx) => {
    ctx.action({
      id: 'wait', description: 'Slow impl', visibility: 'internal', inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
      async handler(input: { value: number }) { entered.resolve(); await gate.promise; return { value: input.value, by: 'slow' } },
    })
  }), { enabled: true })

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
  for (const [action, code] of [['missing_plugin', 'unknown_plugin'], ['missing_action', 'unknown_action']] as const) {
    await assertRejectsCode(async () => host.prepareAction('core:demo', action, { value: 1 }, {}), code, 404)
    await assertRejectsCode(() => host.invokeAction('core:demo', action, { value: 1 }, {}, { surface: 'http' }), code, 404)
  }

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
  await entered.promise
  assert.equal(host.activeTaskCount('core:demo'), 0)
  assert.equal(host.activeTaskCount('test:slow'), 1)
  await assertRejectsCode(() => host.disable('test:slow'), 'plugin_has_live_tasks', 409)
  gate.resolve()
  assert.deepEqual(await pending, { value: 1, by: 'slow' })
  await host.disable('test:slow')
  assert.equal(host.activeTaskCount('test:slow'), 0)

  throwsCode(
    () => host.registerCoreAction('core:demo', coreEchoSpec('nested'), { delegate: { pluginId: 'core:other', actionId: 'x' } }),
    'invalid_action_spec', 400, /delegate\.pluginId must be a non-core plugin id/,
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

const query = { surface: 'http', intent: 'query' } as const
const conversation = { conversationId: 7 }

test('readOnly distinguishes idempotent writes and undeclared actions and validates input first', async (t) => {
  const host = useDelegationHost(t, 'helmx-readonly-gate-')
  const executed: string[] = []
  const cases = [
    ['pure_read', { idempotent: true, readOnly: true }],
    ['idempotent_write', { idempotent: true }],
    ['plain', {}],
  ] as const
  await host.register(makeTestPlugin('test:ro', (ctx) => {
    for (const [id, flags] of cases) {
      ctx.action({
        id, description: id, ...flags, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
        handler: ({ value }: { value: number }) => { executed.push(id); return { value, by: 'plugin' } },
      })
    }
  }))
  const listed = host.listActions()
  assert.equal(listed.find((m) => m.pluginId === 'test:ro' && m.id === 'pure_read')?.readOnly, true)
  assert.equal(listed.find((m) => m.pluginId === 'test:ro' && m.id === 'idempotent_write')?.readOnly, undefined)
  assert.deepEqual(host.prepareAction('test:ro', 'pure_read', { value: 1 }, {}), { idempotent: true, readOnly: true })
  for (const [id] of cases) {
    assert.deepEqual(await host.invokeAction('test:ro', id, { value: 1 }, {}, { surface: 'http' }), { value: 1, by: 'plugin' })
  }
  executed.length = 0
  assert.deepEqual(await host.invokeAction('test:ro', 'pure_read', { value: 2 }, {}, query), { value: 2, by: 'plugin' })
  for (const action of ['idempotent_write', 'plain']) {
    await rejectsCode(host.invokeAction('test:ro', action, { value: 2 }, {}, query), 'action_not_read_only', 403)
  }
  await rejectsCode(host.invokeAction('test:ro', 'pure_read', { value: 'x' }, {}, query), 'validation_error', 400)
  assert.deepEqual(executed, ['pure_read'])

  // Keep the owner registered so a rejected declaration must resolve as unknown_action.
  host.registerCoreAction('core:demo', coreEchoSpec('to_pure'), { delegate: { pluginId: 'test:ro', actionId: 'pure_read' } })
  for (const [id, flags, message] of [
    ['bad_ro', { idempotent: undefined, readOnly: true }, /readOnly: true requires idempotent: true/],
    ['bad_ro2', { readOnly: 'yes' as never }, /readOnly must be a boolean/],
  ] as const) {
    throwsCode(() => host.registerCoreAction('core:demo', {
      ...coreEchoSpec(id), ...flags, handler: () => ({ value: 0, by: 'k' }),
    }), 'validation_error', 400, message)
    await rejectsCode(host.invokeAction('core:demo', id, { value: 1 }, {}, { surface: 'http' }), 'unknown_action', 404)
  }
})

// The final action decides read-only access. Plan Mode sees only the entry and the true caller.
for (const [visibility, target, read, write, writeFlags, entryFlags] of [
  ['internal', 'test:leaf', 'read', 'write', {}, { visibility: 'public' }],
  ['public', 'test:ro', 'pure_read', 'idempotent_write', { idempotent: true }, { readOnly: false }],
] as const) {
  test(`intent=query checks ${visibility} delegate access, liveness and the real caller once`, async (t) => {
    const host = useDelegationHost(t, 'helmx-readonly-hop-')
    const guardCalls: unknown[] = []
    const executed: string[] = []
    const internal = visibility === 'internal'
    await host.register(makeTestPlugin(target, (ctx) => {
      for (const [id, flags] of [[read, { idempotent: true, readOnly: true }], [write, writeFlags]] as const) {
        ctx.action({
          id, description: id, visibility, ...flags, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
          handler: ({ value }: { value: number }, context) => {
            executed.push(`${id}:${context.callerPluginId}`)
            return { value, by: target }
          },
        })
      }
    }))
    await host.register(recordPlanModeGuard(guardCalls))
    host.registerCoreAction('core:demo', { ...coreEchoSpec('to_pure'), ...entryFlags }, { delegate: { pluginId: target, actionId: read } })
    host.registerCoreAction('core:demo', { ...coreEchoSpec('to_write'), visibility: 'public', readOnly: true }, { delegate: { pluginId: target, actionId: write } })
    const invoke = (id: string) => host.invokeAction('core:demo', id, { value: 3 }, {}, query)
    assert.deepEqual(await host.invokeAction('core:demo', 'to_write', { value: 1 }, {}, { surface: 'http' }), { value: 1, by: target })
    executed.length = 0
    assert.deepEqual(await invoke('to_pure'), { value: 3, by: target })
    assert.deepEqual(executed, [`${read}:core:demo`])
    executed.length = 0
    if (internal) {
      await rejectsCode(host.invokeAction(target, read, { value: 1 }, {}, query), 'action_visibility_forbidden', 403)
      assert.deepEqual(executed, [])
    }
    await host.disable(target)
    await rejectsCode(invoke('to_pure'), 'plugin_disabled', 409)
    await host.enable(target)
    const refused = await rejectsCode(invoke('to_write'), 'action_not_read_only', 403)
    const details = refused.details as Record<string, unknown>
    assert.equal(details.pluginId, target)
    assert.equal(details.actionId, write)
    assert.deepEqual(executed, [])

    const [owner, allowed, denied] = internal ? ['core:demo', 'to_pure', 'to_write'] : [target, read, write]
    await host.invokeAction(owner, allowed, { value: 5 }, conversation, { ...query, authKind: 'process' })
    assert.deepEqual(guardCalls, [{ ...conversation, pluginId: owner, actionId: allowed, idempotent: true, surface: 'run_action' }])
    guardCalls.length = 0
    executed.length = 0
    await rejectsCode(host.invokeAction(owner, denied, { value: 4 }, conversation, { ...query, authKind: 'user' }), 'action_not_read_only', 403)
    assert.deepEqual(guardCalls, [])
    assert.deepEqual(executed, [])
  })
}
