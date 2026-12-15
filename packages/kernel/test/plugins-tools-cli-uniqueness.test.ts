/**
 * PluginHost tool, CLI command & core-action tests: cli.command semantic paths, provider-safe tool names,
 * cross-plugin tool/CLI collision guards, concurrent register/enable races, and reserved core:* actions.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { assertExternalDefinition } from '@helmx/plugin-build'
import { HelmxError, type PluginActionSpec, type PluginDefinition } from '@helmx/protocol'
import { actionToolAlias } from '../src/plugins/index.js'
import { deferred } from './helpers.js'
import { openTestPluginHost, rejectsCode, throwsCode } from './helpers/plugin-fixture.js'

const emptySchema = { type: 'object', properties: {} } as const

function action(
  id: string,
  extra: Partial<Omit<PluginActionSpec<unknown, unknown>, 'id'>> = {},
): PluginActionSpec<unknown, unknown> {
  return { id, description: id, inputSchema: emptySchema, outputSchema: emptySchema, handler: () => ({}), ...extra }
}

test('cli.command semantic path validation and dot-free action ID constraint', async (t) => {
  const { host } = await openTestPluginHost(t)
  await host.register({
    id: 'builtin:triggers',
    definePlugin: (ctx) => { ctx.action(action('cron_create', { cli: { command: ['cron', 'create'] } })) },
  })
  assert.deepEqual(host.listActions().find((a) => a.id === 'cron_create')?.cli?.command, ['cron', 'create'])

  // Action ID forbids dots; invalid cli.command arrays reject with full rollback
  for (const [pluginId, spec] of [
    ['p:dot-action', action('cron.create')],
    ['p:bad-cli', action('x', { cli: { command: [] } })],
    ['p:bad-cli2', action('x', { cli: { command: ['ok', ''] } })],
  ] as const) {
    await rejectsCode(() => host.register({ id: pluginId, definePlugin: (ctx) => { ctx.action(spec) } }), 'invalid_action_spec')
  }
  assert.equal(host.list().length, 1)

  // Doc & service IDs still permit dots
  await host.register({
    id: 'p:dot-ok',
    definePlugin: (ctx) => {
      ctx.doc('cron.create', { n: 0 })
      ctx.service({ id: 'tick.keep', start: () => {}, stop: () => {} })
    },
  })
  assert.equal(host.list().length, 2)
})

test('provider-safe tool names, exposeAsTool aliases, and collision-free hashing', async (t) => {
  const { host } = await openTestPluginHost(t)
  await host.register({
    id: 'builtin:test',
    definePlugin: (ctx) => {
      ctx.action(action('do_thing', { exposeAsTool: true, handler: () => ({ ok: true }) }))
      ctx.tool({ name: 'plain_tool', description: 'x', inputSchema: emptySchema, execute: () => 'ok' })
    },
  })
  const tools = host.listTools()
  for (const tool of tools) assert.match(tool.name, /^[a-zA-Z0-9_-]{1,64}$/)
  const derived = tools.find((tool) => tool.sourceKind === 'action')!
  assert.equal(derived.qualifiedId, 'builtin:test.do_thing')
  assert.equal(derived.name, actionToolAlias('builtin:test', 'do_thing'))
  assert.equal(host.listActions().find((a) => a.id === 'do_thing')!.pluginId, 'builtin:test')
  assert.deepEqual(await host.executeTool(derived.name, {}, { conversationId: 1 }), { ok: true })
  assert.deepEqual(await host.executeTool('builtin:test.do_thing', {}, { conversationId: 1 }), { ok: true })

  // Invalid tool names rejected; 64-char and valid chars accepted
  const badNames: Array<[string, string]> = [
    ['has.dot', 'invalid_tool_spec'],
    ['a'.repeat(65), 'invalid_tool_spec'],
    ['has:colon', 'invalid_identifier'],
    ['has space', 'invalid_identifier'],
    ['', 'invalid_identifier'],
  ]
  for (const [i, [name, code]] of badNames.entries()) {
    await rejectsCode(
      () => host.register({ id: `p:tn-${i}`, definePlugin: (ctx) => void ctx.tool({ name, description: 'x', inputSchema: emptySchema, execute: () => 'ok' }) }),
      code,
    )
  }
  await host.register({
    id: 'p:tn-ok',
    definePlugin: (ctx) => {
      ctx.tool({ name: 'a'.repeat(64), description: 'x', inputSchema: emptySchema, execute: () => 'ok' })
      ctx.tool({ name: 'ab-01_XY', description: 'x', inputSchema: emptySchema, execute: () => 'ok' })
    },
  })
  assert.equal(host.listTools().length, 4)

  // Distinct plugins/actions with colliding sanitized prefixes yield unique aliases
  const { host: h2 } = await openTestPluginHost(t)
  await h2.register({
    id: 'p:one',
    definePlugin: (ctx) => { ctx.action(action('run', { exposeAsTool: true })); ctx.action(action('run_x', { exposeAsTool: true })) },
  })
  await h2.register({ id: 'p:on-e', definePlugin: (ctx) => { ctx.action(action('run', { exposeAsTool: true })) } })
  const names = h2.listTools().map((tool) => tool.name)
  assert.equal(new Set(names).size, 3)
})

test('tool & CLI uniqueness: kernel/core/intra-plugin collisions at register and cross-plugin at enable commit', async (t) => {
  const { host } = await openTestPluginHost(t)

  // 1. Kernel & intra-plugin tool collisions -> 409 duplicate_tool_name
  const toolConflicts: Array<[string, PluginDefinition['definePlugin']]> = [
    ['p:k-tool', (ctx) => { ctx.tool({ name: 'bash', description: 'x', inputSchema: emptySchema, execute: () => 'x' }) }],
    ['p:k-act', (ctx) => { ctx.action(action('shadow', { exposeAsTool: { name: 'run_action' } })) }],
    ['p:intra-tt', (ctx) => {
      ctx.tool({ name: 'dup_local', description: 'a', inputSchema: emptySchema, execute: () => 'a' })
      ctx.tool({ name: 'dup_local', description: 'b', inputSchema: emptySchema, execute: () => 'b' })
    }],
    ['p:intra-ta', (ctx) => {
      ctx.tool({ name: 'shared_fn', description: 'a', inputSchema: emptySchema, execute: () => 'a' })
      ctx.action(action('op', { exposeAsTool: { name: 'shared_fn' } }))
    }],
    ['p:intra-aa', (ctx) => {
      ctx.action(action('op1', { exposeAsTool: { name: 'same_exposed' } }))
      ctx.action(action('op2', { exposeAsTool: { name: 'same_exposed' } }))
    }],
  ]
  for (const [id, definePlugin] of toolConflicts) {
    await rejectsCode(() => host.register({ id, definePlugin }), 'duplicate_tool_name', 409)
  }

  // 2. Core & intra-plugin CLI collisions -> 409 duplicate_cli_command
  const coreCliConflicts: Array<[string, string, readonly string[] | undefined]> = [
    ['p:cli-1', 'a', ['plugins', 'list']],
    ['p:cli-2', 'a', ['search']],
    ['p:cli-3', 'a', ['plugins']],
    ['p:cli-4', 'a', ['plugins', 'list', 'all']],
    ['p:cli-5', 'a', ['status', 'detail']],
    ['builtin:plugins', 'list', undefined],
  ]
  for (const [id, actId, command] of coreCliConflicts) {
    await rejectsCode(
      () => host.register({ id, definePlugin: (ctx) => { ctx.action(action(actId, command ? { cli: { command: [...command] } } : {})) } }),
      'duplicate_cli_command',
      409,
    )
  }
  for (const [id, c1, c2] of [
    ['p:cli-intra-exact', ['alpha', 'run'], ['alpha', 'run']],
    ['p:cli-intra-prefix', ['alpha', 'run'], ['alpha']],
  ] as const) {
    await rejectsCode(
      () => host.register({ id, definePlugin: (ctx) => { ctx.action(action('a1', { cli: { command: [...c1] } })); ctx.action(action('a2', { cli: { command: [...c2] } })) } }),
      'duplicate_cli_command',
      409,
    )
  }

  // 3. Hidden / ui / non-colliding sibling allowed
  await host.register({
    id: 'p:cli-ok',
    definePlugin: (ctx) => {
      ctx.action(action('ui_list', { visibility: 'ui' }))
      ctx.action(action('hidden_list', { cli: { hidden: true, command: ['plugins', 'list'] } }))
      ctx.action(action('sibling', { cli: { command: ['plugins', 'custom-ext'] } }))
    },
  })

  // 4. Cross-plugin collisions: disabled plugins don't reserve names; enable commit checks & disables release
  await host.register({
    id: 'p:tool-holder',
    definePlugin: (ctx) => {
      ctx.tool({ name: 'global_unique_tool', description: 'h', inputSchema: emptySchema, execute: () => 'ok' })
      ctx.action(action('do_thing', { cli: { command: ['team', 'deploy'] } }))
    },
  }, { enabled: false })
  await host.register({
    id: 'p:tool-active',
    definePlugin: (ctx) => { ctx.action(action('deploy', { cli: { command: ['team', 'deploy', 'prod'] }, exposeAsTool: { name: 'global_unique_tool' } })) },
  })
  assert.deepEqual(host.listTools().map((tool) => tool.name), ['global_unique_tool'])

  await rejectsCode(() => host.enable('p:tool-holder'), 'duplicate_tool_name', 409)
  assert.equal(host.get('p:tool-holder')?.enabled, false)
  assert.deepEqual(host.listTools().map((tool) => tool.name), ['global_unique_tool'])

  await host.register({
    id: 'p:cli-prefix-rival',
    definePlugin: (ctx) => { ctx.action(action('root', { cli: { command: ['team', 'deploy'] } })) },
  }, { enabled: false })
  await rejectsCode(() => host.enable('p:cli-prefix-rival'), 'duplicate_cli_command', 409)
  assert.equal(host.get('p:cli-prefix-rival')?.enabled, false)

  await host.disable('p:tool-active')
  await host.enable('p:tool-holder')
  assert.equal(host.get('p:tool-holder')?.enabled, true)
  assert.deepEqual(host.listTools().map((tool) => tool.name), ['global_unique_tool'])
})

test('concurrent enable & register races commit exactly one winner and roll back loser', async (t) => {
  for (const mode of ['enable', 'register'] as const) {
    for (const kind of ['tool', 'cli'] as const) {
      let arrived = 0
      const gate = deferred()
      const ready = deferred()
      const stopped: string[] = []
      const enabled = new Map<string, boolean>()

      const { host } = await openTestPluginHost(t, mode === 'enable' ? {
        config: {
          get: () => ({}),
          set: () => {},
          getEnabled: (id) => enabled.get(id),
          setEnabled: async (id, value) => {
            enabled.set(id, value)
            if (!value) return
            if (++arrived === 2) ready.resolve()
            await gate.promise
          },
        },
      } : {})
      if (mode === 'register') await host.start()

      const makeDef = (id: string): PluginDefinition => ({
        id,
        definePlugin(ctx) {
          if (kind === 'tool') ctx.tool({ name: `${mode}_race_tool`, description: id, inputSchema: emptySchema, execute: () => id })
          else ctx.action(action('op', { cli: { command: [`${mode}race`, 'run'] } }))
          if (mode === 'register') {
            ctx.service({
              id: 'svc',
              async start() { if (++arrived === 2) ready.resolve(); await gate.promise },
              stop() { stopped.push(id) },
            })
          }
        },
      })

      const idA = `p:${mode}-${kind}-a`
      const idB = `p:${mode}-${kind}-b`
      try {
        let settled: Promise<PromiseSettledResult<unknown>[]>
        if (mode === 'enable') {
          await host.register(makeDef(idA), { enabled: false })
          await host.register(makeDef(idB), { enabled: false })
          settled = Promise.allSettled([host.enable(idA), host.enable(idB)])
        } else {
          settled = Promise.allSettled([host.register(makeDef(idA), { enabled: true }), host.register(makeDef(idB), { enabled: true })])
        }
        await ready.promise
        gate.resolve()
        const results = await settled
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
        const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!
        assert.ok(failed.reason instanceof HelmxError)
        assert.equal(failed.reason.status, 409)
        assert.equal(failed.reason.code, kind === 'tool' ? 'duplicate_tool_name' : 'duplicate_cli_command')
        const enabledPlugins = host.list().filter((p) => p.enabled)
        assert.equal(enabledPlugins.length, 1)
        if (mode === 'register') {
          assert.equal(stopped.length, 1)
          assert.notEqual(stopped[0], enabledPlugins[0]!.id)
        }
        assert.doesNotThrow(() => host.listTools())
        assert.doesNotThrow(() => host.listActions())
      } finally {
        gate.resolve()
      }
    }
  }
})

test('PluginHost.registerCoreAction: reserves core:* namespace, enforces CLI contract, stays invisible in plugin listings', async (t) => {
  const { host } = await openTestPluginHost(t)
  assert.deepEqual(host.listActions(), [])
  assert.deepEqual(host.list(), [])

  // core:* blocked on plugin registration & external loader
  await rejectsCode(() => host.register({ id: 'core:spoof', definePlugin: () => {} }), 'invalid_plugin_definition')
  throwsCode(() => host.registerFailed({ id: 'core:spoof', error: { code: 'boom', message: 'boom', stage: 'load' } }), 'invalid_plugin_definition')
  throwsCode(() => assertExternalDefinition({ id: 'core:evil', definePlugin: () => {} }, '/tmp/fake-ext'), 'invalid_plugin_definition')

  const strictSchema = { type: 'object', properties: {}, additionalProperties: false }
  for (const badOwner of ['', 'builtin:foo', 'custom', 'core:', 'core:bad.name', 'core:a:b']) {
    throwsCode(() => host.registerCoreAction(badOwner, action('ping', { inputSchema: strictSchema, outputSchema: strictSchema })), 'invalid_core_action_owner')
  }

  for (const badSpec of [
    action('missing_cli', { inputSchema: strictSchema, outputSchema: strictSchema }),
    action('bogus_cli', { cli: { command: ['demo', 'echo'] }, inputSchema: strictSchema, outputSchema: strictSchema }),
    action('bogus_hidden_cli', { cli: { hidden: true, command: ['demo', 'echo'] }, inputSchema: strictSchema, outputSchema: strictSchema }),
    action('tool_forbidden', { exposeAsTool: true, cli: { command: ['status'] }, inputSchema: strictSchema, outputSchema: strictSchema }),
  ]) {
    throwsCode(() => host.registerCoreAction('core:demo', badSpec), 'invalid_action_spec')
  }

  host.registerCoreAction('core:demo', {
    id: 'echo', description: 'Echo', idempotent: true, exposeToPrompt: false, cli: { command: ['status'] },
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    outputSchema: { type: 'object', properties: { echoed: { type: 'string' } }, required: ['echoed'] },
    handler: (input: { text: string }) => ({ echoed: input.text }),
  })
  host.registerCoreAction('core:demo', action('echo_shared', { idempotent: true, exposeToPrompt: false, cli: { command: ['status'] } }))
  host.registerCoreAction('core:demo', action('internal_only', { exposeToPrompt: false, cli: { hidden: true } }))

  assert.equal(host.list().length, 0)
  assert.equal(host.get('core:demo'), undefined)
  assert.equal(host.listManifests().length, 0)
  assert.equal(host.listTools().length, 0)
  assert.deepEqual(host.listActions().map((m) => `${m.pluginId}.${m.id}`), ['core:demo.echo', 'core:demo.echo_shared', 'core:demo.internal_only'])
  // `readOnly` is the transport-level read-only declaration (#151): undeclared actions report `false`, and the
  // Plan Mode guard keeps consuming only `idempotent` (a read-only action must also be idempotent).
  assert.deepEqual(host.prepareAction('core:demo', 'echo', { text: 'hi' }), { idempotent: true, readOnly: false })
  assert.deepEqual(await host.invokeAction('core:demo', 'echo', { text: 'hi' }), { echoed: 'hi' })

  await host.dispose()
  throwsCode(() => host.listActions(), 'plugin_host_disposed')
  await rejectsCode(async () => host.invokeAction('core:demo', 'echo', { text: 'hi' }), 'plugin_host_disposed')
})
