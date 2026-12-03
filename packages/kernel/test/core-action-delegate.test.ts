/**
 * Delegated core actions (`CoreOperationSpec.delegate`): the kernel keeps the original `core:*` identity /
 * schemas / auth, while execution is delegated to a plugin action through the action registry. The catalog gates
 * the identity on the delegate plugin's lifecycle (disabled -> gone from `listActions`, `409 plugin_disabled` on
 * prepare/invoke), the delegation is stamped with the core owner over the kernel `delegate` channel, task tracking
 * lands on the plugin (in-flight delegation blocks disabling it), and the Plan Mode guard runs exactly once with the
 * caller's true surface. No kernel code special-cases any plugin id.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, type PluginActionContext } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { ActionRegistry } from '../src/plugins/capability-registry/action-registry.js'
import { PluginHost } from '../src/plugins/plugin-host.js'
import { createPluginHostBackendFixture, MemoryDocStore, useTempDir } from './helpers.js'

const TIMEOUT = { timeout: 60_000 } as const

const ECHO_INPUT = { type: 'object', properties: { value: { type: 'number' } }, required: ['value'], additionalProperties: false }
const ECHO_OUTPUT = { type: 'object', properties: { value: { type: 'number' }, by: { type: 'string' } }, required: ['value', 'by'] }

function coreEchoSpec(id: string) {
  return {
    id,
    description: `Delegated ${id}`,
    exposeToPrompt: false,
    idempotent: true,
    cli: { hidden: true },
    inputSchema: ECHO_INPUT,
    outputSchema: ECHO_OUTPUT,
  }
}

async function rejectsCode(fn: () => unknown | Promise<unknown>, code: string, status: number): Promise<void> {
  await assert.rejects(async () => fn(), (err: unknown) => {
    assert.ok(err instanceof HelmxError, `expected HelmxError(${code}), got ${String(err)}`)
    assert.equal(err.code, code)
    assert.equal(err.status, status)
    return true
  })
}

test('delegated core actions: identity stays core, execution is the plugin action, catalog follows the delegate lifecycle', TIMEOUT, async (t) => {
  const dataDir = useTempDir(t, 'helmx-core-delegate-')
  const seen: Array<{ input: unknown; context: PluginActionContext }> = []
  const guardCalls: unknown[] = []
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: { ...createPluginHostBackendFixture(), onEvent: () => () => {}, emitEvent: () => {} },
    docs: new MemoryDocStore(),
  })
  t.after(async () => {
    await host.dispose()
  }, TIMEOUT)

  await host.register(
    {
      id: 'test:impl',
      definePlugin(ctx) {
        ctx.action({
          id: 'echo',
          description: 'Internal implementation of core:demo.echo',
          visibility: 'internal',
          inputSchema: ECHO_INPUT,
          outputSchema: ECHO_OUTPUT,
          handler: (input: { value: number }, context) => {
            seen.push({ input, context })
            return { value: input.value, by: 'plugin' }
          },
        })
      },
    },
    { enabled: true },
  )
  await host.register(
    {
      id: 'test:guard',
      definePlugin(ctx) {
        ctx.provide(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
          assertActionAllowed(input: unknown) {
            guardCalls.push(input)
          },
        })
      },
    },
    { enabled: true },
  )

  host.registerCoreAction('core:demo', coreEchoSpec('echo'), { delegate: { pluginId: 'test:impl', actionId: 'echo' } })
  host.registerCoreAction('core:demo', coreEchoSpec('missing_action'), { delegate: { pluginId: 'test:impl', actionId: 'nope' } })
  host.registerCoreAction('core:demo', coreEchoSpec('missing_plugin'), { delegate: { pluginId: 'test:missing', actionId: 'nope' } })

  // 1. Catalog: the core identity is public and listed while the delegate plugin is active; the plugin's own
  //    implementation stays `internal`. A delegate plugin that is not registered hides the identity entirely.
  const listed = host.listActions()
  const echo = listed.find((m) => m.pluginId === 'core:demo' && m.id === 'echo')
  assert.ok(echo, 'core:demo.echo must be listed while the delegate plugin is active')
  assert.equal(echo.idempotent, true)
  assert.equal(echo.exposeToPrompt, false)
  assert.deepEqual(echo.cli, { hidden: true })
  assert.equal(listed.find((m) => m.pluginId === 'test:impl' && m.id === 'echo')?.visibility, 'internal')
  assert.ok(listed.some((m) => m.pluginId === 'core:demo' && m.id === 'missing_action'), 'active delegate plugin lists the identity even when the action is absent (fails on invoke)')
  assert.equal(listed.some((m) => m.pluginId === 'core:demo' && m.id === 'missing_plugin'), false, 'unregistered delegate plugin hides the identity')

  // 2. Invocation delegates to the plugin action with the core owner stamped over the kernel `delegate` channel;
  //    the plugin's internal action is never reachable from HTTP / run_action directly.
  assert.deepEqual(host.prepareAction('core:demo', 'echo', { value: 1 }, {}), { idempotent: true })
  const out = await host.invokeAction('core:demo', 'echo', { value: 1 }, { conversationId: 7 }, { surface: 'http', authKind: 'process' })
  assert.deepEqual(out, { value: 1, by: 'plugin' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.context.callerPluginId, 'core:demo')
  assert.equal(seen[0]!.context.conversationId, 7)
  assert.equal(seen[0]!.context.authKind, undefined, 'process-token semantics stay with the delegating core identity')
  await rejectsCode(() => host.invokeAction('test:impl', 'echo', { value: 1 }, {}, { surface: 'http' }), 'action_visibility_forbidden', 403)
  await rejectsCode(() => host.invokeAction('core:demo', 'echo', { value: 'x' }, {}, { surface: 'http' }), 'validation_error', 400)

  // 3. Plan Mode guard runs once, at the core identity, with the caller's true surface; the delegation hop
  //    never re-runs it (user HTTP calls with a conversationId stay unguarded exactly as before).
  guardCalls.length = 0
  await host.invokeAction('core:demo', 'echo', { value: 2 }, { conversationId: 7 }, { surface: 'http', authKind: 'user' })
  assert.equal(guardCalls.length, 0, 'user-token HTTP call never triggers the guard (original contract)')
  await host.invokeAction('core:demo', 'echo', { value: 3 }, { conversationId: 7 }, { surface: 'http', authKind: 'process' })
  assert.deepEqual(guardCalls, [{ conversationId: 7, pluginId: 'core:demo', actionId: 'echo', idempotent: true, surface: 'run_action' }])
  await host.invokeAction('core:demo', 'echo', { value: 4 }, { conversationId: 7 }, { surface: 'plugin', callerPluginId: 'test:guard' })
  assert.equal(guardCalls.length, 2)
  assert.equal((guardCalls[1] as { surface: string }).surface, 'plugin')
  assert.equal(seen.at(-1)!.context.callerPluginId, 'core:demo', 'delegate channel stamps the core owner, not the original caller')

  // 4. Missing implementation is explicit: unknown delegate plugin -> 404 unknown_plugin; absent action -> 404 unknown_action.
  await rejectsCode(() => host.prepareAction('core:demo', 'missing_plugin', { value: 1 }, {}), 'unknown_plugin', 404)
  await rejectsCode(() => host.invokeAction('core:demo', 'missing_plugin', { value: 1 }, {}, { surface: 'http' }), 'unknown_plugin', 404)
  await rejectsCode(() => host.prepareAction('core:demo', 'missing_action', { value: 1 }, {}), 'unknown_action', 404)
  await rejectsCode(() => host.invokeAction('core:demo', 'missing_action', { value: 1 }, {}, { surface: 'http' }), 'unknown_action', 404)

  // 5. Disabling the delegate plugin removes the core identity from the catalog and rejects every call;
  //    the plugin's own action disappears with it; re-enabling restores both.
  await host.disable('test:impl')
  const disabled = host.listActions()
  assert.equal(disabled.some((m) => m.pluginId === 'core:demo' && m.id === 'echo'), false, 'identity must vanish on disable')
  assert.equal(disabled.some((m) => m.pluginId === 'test:impl'), false)
  assert.equal(disabled.some((m) => m.pluginId === 'core:demo' && m.id === 'missing_plugin'), false)
  await rejectsCode(() => host.prepareAction('core:demo', 'echo', { value: 1 }, {}), 'plugin_disabled', 409)
  await rejectsCode(() => host.invokeAction('core:demo', 'echo', { value: 1 }, {}, { surface: 'http' }), 'plugin_disabled', 409)
  await host.enable('test:impl')
  assert.ok(host.listActions().some((m) => m.pluginId === 'core:demo' && m.id === 'echo'))
  assert.deepEqual(await host.invokeAction('core:demo', 'echo', { value: 5 }, {}, { surface: 'http' }), { value: 5, by: 'plugin' })
})

test('delegated core actions: in-flight delegation is the plugin\'s live task and blocks disabling it; registration rejects core targets', TIMEOUT, async (t) => {
  const dataDir = useTempDir(t, 'helmx-core-delegate-live-')
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: { ...createPluginHostBackendFixture(), onEvent: () => () => {}, emitEvent: () => {} },
    docs: new MemoryDocStore(),
  })
  t.after(async () => {
    await host.dispose()
  }, TIMEOUT)
  await host.register(
    {
      id: 'test:slow',
      definePlugin(ctx) {
        ctx.action({
          id: 'wait',
          description: 'Slow internal implementation',
          visibility: 'internal',
          inputSchema: ECHO_INPUT,
          outputSchema: ECHO_OUTPUT,
          async handler(input: { value: number }) {
            await gate
            return { value: input.value, by: 'slow' }
          },
        })
      },
    },
    { enabled: true },
  )
  host.registerCoreAction('core:demo', { ...coreEchoSpec('wait'), idempotent: false }, { delegate: { pluginId: 'test:slow', actionId: 'wait' } })

  const pending = host.invokeAction('core:demo', 'wait', { value: 1 }, {}, { surface: 'http' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(host.activeTaskCount('core:demo'), 0, 'task tracking lands on the delegate plugin, not the core owner')
  assert.equal(host.activeTaskCount('test:slow'), 1)
  await rejectsCode(() => host.disable('test:slow'), 'plugin_has_live_tasks', 409)
  release()
  assert.deepEqual(await pending, { value: 1, by: 'slow' })
  await host.disable('test:slow')
  assert.equal(host.activeTaskCount('test:slow'), 0)

  // A core action cannot delegate to another core action.
  assert.throws(
    () => host.registerCoreAction('core:demo', coreEchoSpec('bad1'), { delegate: { pluginId: 'core:other', actionId: 'x' } }),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_action_spec' && err.status === 400,
  )
})

test('ActionRegistry rejects a handler plus a delegate without registering either implementation', TIMEOUT, () => {
  const registry = new ActionRegistry()
  const spec = coreEchoSpec('echo')
  const delegate = { pluginId: 'test:impl', actionId: 'echo' }
  const siblingTools = new Map<string, unknown>()
  assert.throws(
    () => registry.register('core:demo', { ...spec, handler: () => ({ value: 0, by: 'kernel' }) }, siblingTools, delegate),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'invalid_action_spec')
      assert.equal(err.status, 400)
      assert.match(err.message, /cannot declare both a handler and a delegate/)
      return true
    },
  )
  assert.equal(registry.get('core:demo', 'echo'), undefined)

  registry.register('core:demo', spec, siblingTools, delegate)
  const entry = registry.get('core:demo', 'echo')
  assert.ok(entry)
  assert.deepEqual(entry.delegate, delegate)
  assert.equal(entry.handler, undefined)
})
