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
  assert.deepEqual(host.prepareAction('core:demo', 'echo', { value: 1 }, {}), { idempotent: true })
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
