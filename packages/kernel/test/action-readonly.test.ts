import { rejectsCode, throwsCode } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { CONVERSATION_ACTION_GUARD_CAPABILITY_ID } from '@helmx/protocol'
import { createPluginHostBackendFixture, useTempDir, type CleanupRegistrar } from './helpers.js'
import { createTestPluginHost, makeTestPlugin } from './helpers/plugin-fixture.js'

const ECHO_INPUT = { type: 'object', properties: { value: { type: 'number' } }, required: ['value'], additionalProperties: false }
const ECHO_OUTPUT = { type: 'object', properties: { value: { type: 'number' }, by: { type: 'string' } }, required: ['value', 'by'] }
const coreEchoSpec = (id: string) => ({ id, description: `Echo ${id}`, exposeToPrompt: false, idempotent: true, cli: { hidden: true }, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT })

function useActionHost(t: CleanupRegistrar, prefix: string) {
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

const query = { surface: 'http', intent: 'query' } as const
const conversation = { conversationId: 7 }

test('readOnly distinguishes idempotent writes and undeclared actions and validates input first', async (t) => {
  const host = useActionHost(t, 'helmx-readonly-gate-')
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
  host.registerCoreAction('core:demo', { ...coreEchoSpec('echo'), handler: () => ({ value: 0, by: 'kernel' }) })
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

test('intent=query checks visibility, lifecycle and the process guard once', async (t) => {
  const host = useActionHost(t, 'helmx-readonly-guard-')
  const guardCalls: unknown[] = []
  const executed: string[] = []
  const target = 'test:ro'
  const read = 'pure_read', write = 'idempotent_write'
  await host.register(makeTestPlugin(target, (ctx) => {
    for (const id of [read, write, 'private_read']) {
      ctx.action({
        ...coreEchoSpec(id), visibility: id === 'private_read' ? 'internal' : 'public', readOnly: id !== write,
        handler: ({ value }: { value: number }) => { executed.push(id); return { value, by: target } },
      })
    }
  }))
  await host.register(recordPlanModeGuard(guardCalls))
  const invoke = (id: string) => host.invokeAction(target, id, { value: 3 }, {}, query)
  await rejectsCode(invoke('private_read'), 'action_visibility_forbidden', 403)
  await host.disable(target)
  await rejectsCode(invoke(read), 'plugin_disabled', 409)
  await host.enable(target)
  const refused = await rejectsCode(invoke(write), 'action_not_read_only', 403)
  const details = refused.details as Record<string, unknown>
  assert.equal(details.pluginId, target)
  assert.equal(details.actionId, write)
  assert.deepEqual(executed, [])

  await host.invokeAction(target, read, { value: 5 }, conversation, { ...query, authKind: 'process' })
  assert.deepEqual(guardCalls, [{ ...conversation, pluginId: target, actionId: read, idempotent: true, surface: 'run_action' }])
  guardCalls.length = 0
  executed.length = 0
  await rejectsCode(host.invokeAction(target, write, { value: 4 }, conversation, { ...query, authKind: 'user' }), 'action_not_read_only', 403)
  assert.deepEqual(guardCalls, [])
  assert.deepEqual(executed, [])
})
