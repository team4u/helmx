/**
 * PluginHost core tests: HookPipeline ordering/results/isolation, action bus schemas, LocalizedText copy,
 * configSchema validation, $async schema guards, hook payload boundary tightening, and action guard capability.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  COMPOSER_INTENT_META_KEY,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  s,
  pluginConfigProperties,
  type PluginDefinition,
} from '@helmx/protocol'
import { PluginHost, validatePluginInput } from '../src/plugins/index.js'
import { HookPipeline } from '../src/plugins/hooks.js'
import { prepareInput } from '../src/runtime/conversation-service/input-rewind.js'
import { makeConversation, makeInput, openTestPluginHost, rejectsCode, throwsCode } from './helpers/plugin-fixture.js'

const beforeTurnPayload = (conv = makeConversation(1), inputs: unknown[] = []) => ({
  conversation: conv, inputs: inputs as never[], tools: [], sections: [], messages: [],
})

test('HookPipeline: priority/order, transform, handled, block, error isolation, and mid-run mutation safety', async (t) => {
  // 1. Priority + registration order, transform propagation, handled short-circuit
  const { host: h1 } = await openTestPluginHost(t)
  const order: string[] = []
  await h1.register({
    id: 'p:a',
    definePlugin: (ctx) => {
      ctx.hook.onInput(() => { order.push('a-p0'); return { action: 'continue' } })
      ctx.hook.onInput(() => { order.push('a-p10'); return { action: 'continue' } }, { priority: 10 })
    },
  })
  await h1.register({ id: 'p:b', definePlugin: (ctx) => { ctx.hook.onInput(() => { order.push('b-p10'); return { action: 'continue' } }, { priority: 10 }) } })
  await h1.runHook('input', makeInput())
  assert.deepEqual(order, ['a-p10', 'b-p10', 'a-p0'])

  const { host: h2 } = await openTestPluginHost(t)
  const seen: string[] = []
  await h2.register({
    id: 'p:route',
    definePlugin: (ctx) => {
      ctx.hook.onInput((p) => ({ action: 'transform', value: { ...p, input: { ...p.input, text: 'rewritten' } } }), { priority: 10 })
      ctx.hook.onInput((p) => { seen.push(`low:${p.input.text}`); return { action: 'continue' } })
    },
  })
  const tx = await h2.runHook('input', makeInput())
  assert.equal(tx.action, 'transform')
  if (tx.action === 'transform') assert.equal(tx.value.input.text, 'rewritten')
  assert.deepEqual(seen, ['low:rewritten'])

  const { host: h3 } = await openTestPluginHost(t)
  let downstreamRan = false
  await h3.register({
    id: 'p:gate',
    definePlugin: (ctx) => {
      ctx.hook.onInput(() => ({ action: 'handled', result: { dropped: true } }), { priority: 10 })
      ctx.hook.onInput(() => { downstreamRan = true; return { action: 'continue' } })
    },
  })
  assert.deepEqual(await h3.runHook('input', makeInput()), { action: 'handled', result: { dropped: true } })
  assert.equal(downstreamRan, false)

  // 2. input block, void=continue, invalid results -> invalid_hook_result, throw -> hook_execution_failed
  const { host: hBlock } = await openTestPluginHost(t)
  await hBlock.register({
    id: 'p:guard',
    definePlugin: (ctx) => {
      ctx.hook.onInput((p) => (p.input.text.startsWith('/swarm') ? { action: 'block', reason: 'ineligible conversation' } : undefined))
    },
  })
  assert.deepEqual(await hBlock.runHook('input', makeInput({ input: { id: 'i1', text: '/swarm task', origin: 'human', createdAt: 1 } })), {
    action: 'block', reason: 'ineligible conversation',
  })
  assert.equal((await hBlock.runHook('input', makeInput())).action, 'transform')

  for (const [slug, fn, code, msg] of [
    ['empty-block', () => ({ action: 'block', reason: '' }), 'invalid_hook_result'],
    ['no-value', () => ({ action: 'transform' }), 'invalid_hook_result'],
    ['broken-id', (p: ReturnType<typeof makeInput>) => ({ action: 'transform', value: { ...p, input: { ...p.input, id: '' } } }), 'invalid_hook_result'],
    ['unknown-act', () => ({ action: 'resend' }), 'invalid_hook_result'],
    ['throw', () => { throw new Error('plugin internal crash') }, 'hook_execution_failed', /plugin internal crash/],
  ] as Array<[string, (p: ReturnType<typeof makeInput>) => unknown, string, RegExp?]>) {
    const { host } = await openTestPluginHost(t)
    await host.register({ id: `p:${slug}`, definePlugin: (ctx) => { ctx.hook.onInput(fn as never) } })
    await rejectsCode(() => host.runHook('input', makeInput()), code, 500, msg)
  }

  // 3. before_turn block rejects; turn_settled block isolated as warning notification
  const { host: hBt } = await openTestPluginHost(t)
  await hBt.register({ id: 'p:illegal', definePlugin: (ctx) => { ctx.hook.onBeforeTurn(() => ({ action: 'block', reason: 'no' }) as never) } })
  await rejectsCode(() => hBt.runHook('before_turn', beforeTurnPayload()), 'invalid_hook_result')

  const { host: hTs, eventPayloads } = await openTestPluginHost(t)
  const settled: string[] = []
  await hTs.register({ id: 'p:settle-bad', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => ({ action: 'block', reason: 'no' }) as never, { priority: 10 }) } })
  await hTs.register({ id: 'p:settle-ok', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => { settled.push('ok'); return { action: 'continue' } }) } })
  assert.equal((await hTs.runHook('turn_settled', { conversation: makeConversation(1), inputs: [], outcome: 'completed', settledAt: 1 })).action, 'transform')
  assert.deepEqual(settled, ['ok'])
  const [note] = eventPayloads.filter((e) => e.type === 'notification')
  assert.ok(note)
  assert.equal((note.payload as { level: string }).level, 'warning')
  assert.match((note.payload as { title: string }).title, /p:settle-bad turn compute hook exception/)

  // 4. Concurrent add+sort during HookPipeline.run() never disturbs active iteration
  const pipeline = new HookPipeline('input')
  const calls: string[] = []
  const p = makeInput()
  pipeline.add('p:a', async () => { calls.push('a'); pipeline.add('p:c', () => { calls.push('c') }, 10); pipeline.entries(); return { action: 'continue' as const } })
  pipeline.add('p:b', () => { calls.push('b'); return { action: 'continue' as const } })
  await pipeline.run(p)
  assert.deepEqual(calls, ['a', 'b'])
  await pipeline.run(p)
  assert.deepEqual(calls, ['a', 'b', 'c', 'a', 'b'])
})

test('action bus: invokeAction schemas, parseQualifiedActionId, listActions/listTools, and $async schema guards', async (t) => {
  assert.deepEqual(PluginHost.parseQualifiedActionId('builtin:mentions.list_mentionable'), { pluginId: 'builtin:mentions', actionId: 'list_mentionable' })
  assert.deepEqual(PluginHost.parseQualifiedActionId('triggers.cron.create'), { pluginId: 'triggers', actionId: 'cron.create' })
  assert.throws(() => PluginHost.parseQualifiedActionId('no-dot'), HelmxError)
  assert.throws(() => PluginHost.parseQualifiedActionId('trailing.'), HelmxError)

  const { host } = await openTestPluginHost(t)
  await host.register({
    id: 'builtin:demo',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'echo', description: 'echo', exposeAsTool: true,
        inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
        outputSchema: { type: 'object', properties: { greeting: { type: 'string' } }, required: ['greeting'] },
        handler: (input: { name: string }) => ({ greeting: `hello ${input.name}` }),
      })
      ctx.action({
        id: 'bad-output', description: 'bad',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object', properties: { must: { type: 'number' } }, required: ['must'] },
        handler: () => ({ must: 'not-a-number' }) as never,
      })
      ctx.tool({ name: 'dedicated_tool', description: 'tool', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, execute: () => 'ok' })
    },
  })

  assert.deepEqual(await host.invokeAction('builtin:demo', 'echo', { name: 'helmx' }), { greeting: 'hello helmx' })
  await rejectsCode(() => host.invokeAction('builtin:demo', 'echo', {}), 'validation_error', 400)
  await rejectsCode(() => host.invokeAction('builtin:demo', 'bad-output', {}), 'invalid_plugin_output', 500)
  await rejectsCode(() => host.invokeAction('builtin:demo', 'missing', {}), 'unknown_action', 404)

  const actions = host.listActions()
  assert.equal(actions.length, 2)
  assert.equal(actions.find((a) => a.id === 'echo')?.exposeAsTool, true)
  const tools = host.listTools()
  assert.ok(tools.some((tool) => tool.name === 'dedicated_tool'))
  const derived = tools.find((tool) => tool.sourceKind === 'action')!
  assert.equal(derived.qualifiedId, 'builtin:demo.echo')
  assert.match(derived.name, /^[A-Za-z0-9_-]{1,64}$/)
  assert.ok(!derived.name.includes(':') && !derived.name.includes('.'))
  assert.ok(!tools.some((tool) => tool.name === 'builtin:demo.bad-output'))
  assert.deepEqual(await host.executeTool(derived.name, { name: 'a' }, { conversationId: 1 }), { greeting: 'hello a' })
  assert.deepEqual(await host.executeTool('builtin:demo.echo', { name: 'b' }, { conversationId: 1 }), { greeting: 'hello b' })
  await rejectsCode(() => host.executeTool('dedicated_tool', { q: 123 }, { conversationId: 1 }), 'validation_error')

  // Missing / $async / uncompilable schemas roll back cleanly at register boundary
  const { host: hBad } = await openTestPluginHost(t)
  const badSchemas: Array<[string, unknown, string]> = [
    ['p:missing', undefined, 'invalid_action_spec'],
    ['p:async', { type: 'object', $async: true }, 'invalid_plugin_schema'],
    ['p:uncomp', { type: 'quux' }, 'invalid_plugin_schema'],
  ]
  for (const [id, inputSchema, code] of badSchemas) {
    await rejectsCode(
      () => hBad.register({ id, definePlugin: (ctx) => { ctx.action({ id: 'a', description: 'x', inputSchema: inputSchema as never, outputSchema: { type: 'object' }, handler: () => ({}) }) } }),
      code,
    )
  }
  assert.equal(hBad.list().length, 0)
  throwsCode(() => validatePluginInput('p', 'a', { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], $async: true } as never, { n: 'bad' }), 'invalid_plugin_schema')
})

test('LocalizedText validation on plugin definitions and ctx.configSchema fields/formats/enums', async (t) => {
  const { host } = await openTestPluginHost(t)
  const badCopy: unknown[] = ['', '   ', 42, true, null, [], {}, { fr: 'x' }, { 'zh-cn': 'x' }, { en: 1 }, { en: '' }, { en: 'Hi', 'zh-CN': ' ' }]

  for (const id of ['builtin:copy-demo', 'copy-demo']) {
    for (const field of ['name', 'description'] as const) {
      for (const value of badCopy) {
        await rejectsCode(
          () => host.register({ id, [field]: value, definePlugin: () => {} } as unknown as PluginDefinition),
          'invalid_plugin_definition',
          undefined,
          field,
        )
      }
    }
  }
  for (const copyField of ['title', 'description'] as const) {
    for (const value of badCopy) {
      await rejectsCode(
        () => host.register({
          id: `p:cfg-copy-${copyField}`,
          definePlugin: (ctx) => {
            ctx.configSchema({ type: 'object', additionalProperties: false, properties: { token: { type: 'string', 'x-helmx': { [copyField]: value } } } })
          },
        }),
        'invalid_config_schema',
        undefined,
        copyField,
      )
    }
  }
  assert.equal(host.list().length, 0)

  // Valid definitions pass raw localized shape through
  await host.register({ id: 'builtin:copy-demo', name: { en: 'Demo', 'zh-CN': '演示' }, description: 'demo plugin', definePlugin: () => {} })
  await host.register({ id: 'copy-demo-ext', name: 'Plain', description: { en: 'desc', 'zh-CN': '描述' }, definePlugin: () => {} })
  await host.register({ id: 'copy-demo-min', definePlugin: () => {} })
  const byId = (id: string) => host.list().find((s) => s.id === id)!
  assert.deepEqual([byId('builtin:copy-demo').name, byId('builtin:copy-demo').description], [{ en: 'Demo', 'zh-CN': '演示' }, 'demo plugin'])
  assert.deepEqual([byId('copy-demo-ext').name, byId('copy-demo-ext').description], ['Plain', { en: 'desc', 'zh-CN': '描述' }])
  assert.deepEqual([byId('copy-demo-min').name, byId('copy-demo-min').description], ['copy-demo-min', undefined])

  await host.register({
    id: 'p:cfg-copy-ok',
    definePlugin: (ctx) => {
      ctx.configSchema(s.object({
        token: s.optional(s.string({ 'x-helmx': { title: { en: 'Token', 'zh-CN': '令牌' }, description: 'API token' } })),
        model: s.string({ format: 'model', default: '' }),
        node: s.string({ format: 'node', default: 'local' }),
        profile: s.string({ format: 'profile', default: '' }),
      }))
    },
  })
  const fields = pluginConfigProperties(host.getConfigSchema('p:cfg-copy-ok'))!
  assert.deepEqual(fields.token, { type: 'string', 'x-helmx': { title: { en: 'Token', 'zh-CN': '令牌' }, description: 'API token' } })
  assert.deepEqual([fields.model?.['format'], fields.node?.['format'], fields.profile?.['format']], ['model', 'node', 'profile'])

  await host.register({
    id: 'p:cfg-enum-arr',
    definePlugin: (ctx) => {
      ctx.configSchema(s.object({
        mode: s.optional(s.enum(['fast', 'balanced'], { default: 'fast' })),
        retries: s.optional({ ...s.integer({ minimum: 1, maximum: 4, default: 2 }), enum: [1, 2, 4] }),
        tags: s.optional(s.array(s.string(), { default: ['alpha'] })),
        channels: s.optional(s.array(s.enum(['cron', 'webhook', 'manual']), { default: ['cron'] })),
      }))
    },
  })
  const cfg = host.getConfig('p:cfg-enum-arr')
  assert.deepEqual(cfg, { mode: 'fast', retries: 2, tags: ['alpha'], channels: ['cron'] })
  ;(cfg['tags'] as string[]).push('mutated')
  assert.deepEqual(host.getConfig('p:cfg-enum-arr')['tags'], ['alpha'])
  assert.deepEqual(host.getManifest('p:cfg-enum-arr').configFields, [
    { key: 'channels', path: ['channels'], type: 'array', secret: false, required: false, enum: ['cron', 'webhook', 'manual'], default: ['cron'] },
    { key: 'mode', path: ['mode'], type: 'string', secret: false, required: false, enum: ['fast', 'balanced'], default: 'fast' },
    { key: 'retries', path: ['retries'], type: 'integer', secret: false, required: false, enum: [1, 2, 4], default: 2, minimum: 1, maximum: 4 },
    { key: 'tags', path: ['tags'], type: 'array', secret: false, required: false, default: ['alpha'] },
  ])
})

test('composerIntent: transforms named human input and owns agent section lifetime', async (t) => {
  const { host } = await openTestPluginHost(t)
  const cleared: number[] = []
  await host.register({
    id: 'p:intent',
    definePlugin: (ctx) => {
      ctx.composerIntent({
        id: 'deploy',
        metaKey: 'p:intent.deploy',
        match: (input) => {
          const hit = /^\/deploy:(\S+)(?:\s+([\s\S]*))?$/.exec(input.text.trim())
          return input.origin === 'human' && hit !== null ? { name: hit[1]!, ...(hit[2] ? { context: hit[2] } : {}) } : undefined
        },
        resolve: ({ match }) => ({
          data: { name: match.name },
          section: `<deploy_request name="${match.name}">${match.context ?? ''}</deploy_request>`,
        }),
        clear: (conversationId) => { cleared.push(conversationId) },
      })
    },
  })
  await host.register({
    id: 'p:intent-two',
    definePlugin: (ctx) => ctx.composerIntent({
      id: 'audit', metaKey: 'p:intent-two.audit',
      match: (input) => input.origin === 'human' && input.text.startsWith('/deploy:') ? { name: 'audit' } : undefined,
      resolve: () => ({ data: { enabled: true }, section: '<audit_request>enabled</audit_request>' }),
    }),
  })
  const transformed = await host.runHook('input', { conversationId: 7, input: { id: 'intent-1', text: '/deploy:staging check logs', origin: 'human', createdAt: 1 } })
  assert.equal(transformed.action, 'transform')
  if (transformed.action === 'transform') {
    assert.deepEqual(transformed.value.input.meta?.['p:intent.deploy'], { name: 'staging' })
    assert.deepEqual(transformed.value.input.meta?.['helmx.composer.intent'], {
      'p:intent:deploy': { name: 'staging', sectionId: 'composer.intent.p:intent:deploy', section: '<deploy_request name="staging">check logs</deploy_request>' },
      'p:intent-two:audit': { name: 'audit', sectionId: 'composer.intent.p:intent-two:audit', section: '<audit_request>enabled</audit_request>' },
    })
    const before = await host.runHook('before_turn', beforeTurnPayload(makeConversation(7), [transformed.value.input]))
    assert.equal(before.action, 'transform')
    if (before.action === 'transform') assert.deepEqual(before.value.sections, [
      { id: 'composer.intent.p:intent:deploy', text: '<deploy_request name="staging">check logs</deploy_request>' },
      { id: 'composer.intent.p:intent-two:audit', text: '<audit_request>enabled</audit_request>' },
    ])
  }
  const ordinary = { id: 'intent-2', text: 'ordinary input', origin: 'human' as const, createdAt: 2 }
  assert.equal((await host.runHook('input', { conversationId: 7, input: ordinary })).action, 'transform')
  assert.deepEqual(cleared, [7])
  const clearedTurn = await host.runHook('before_turn', beforeTurnPayload(makeConversation(7), [ordinary]))
  assert.equal(clearedTurn.action, 'transform')
  if (clearedTurn.action === 'transform') assert.deepEqual(clearedTurn.value.sections, [])
})

test('hook payload boundaries: model empty string, integer/seq bounds, agent_spawn, attachments/meta, and input pipeline defense', async (t) => {
  const { host } = await openTestPluginHost(t)
  let ranBt = false
  let transformedInput: unknown
  await host.register({
    id: 'p:boundaries',
    definePlugin: (ctx) => {
      ctx.hook.onBeforeTurn(() => { ranBt = true })
      ctx.hook.onInput((payload) => (transformedInput !== undefined ? { action: 'transform', value: { ...payload, input: transformedInput as never } } : undefined))
      ctx.hook.onAgentSpawn(async (req, next) => { await next(req) })
    },
  })

  // Empty model & empty text with createdAt=0 allowed
  assert.equal((await host.runHook('before_turn', beforeTurnPayload(makeConversation(1, { model: '' })))).action, 'transform')
  assert.equal(ranBt, true)
  assert.equal((await host.runHook('input', { conversationId: 1, input: { id: 'i', text: '', origin: 'human', createdAt: 0 } })).action, 'transform')

  // Integer / non-negative bounds
  for (const conv of [makeConversation(1, { id: 1.5 }), makeConversation(1, { id: 0 }), makeConversation(1, { stateChangeSeq: -1 })]) {
    await rejectsCode(() => host.runHook('before_turn', beforeTurnPayload(conv)), 'invalid_hook_result')
  }
  for (const badIn of [
    { conversationId: 1, input: { id: 'i', text: 'hi', origin: 'human' as const, createdAt: -1 } },
    { conversationId: 1.5, input: { id: 'i', text: 'hi', origin: 'human' as const, createdAt: 1 } },
  ]) await rejectsCode(() => host.runHook('input', badIn), 'invalid_hook_result')

  // agent_spawn field validation
  const validSpawn = {
    parentConversationId: 1, prompt: 'build feature', gateTimeoutMs: 5_000,
    attachments: ['art-1', 'art-2'], meta: { trace: { ok: true } },
    onResolved: () => {}, onGateResult: () => {},
  }
  assert.deepEqual(await host.runHookAround('agent_spawn', validSpawn, async (r) => ({ output: r.prompt })), { output: 'build feature' })
  for (const bad of [
    { ...validSpawn, onResolved: 'not-a-fn' },
    { ...validSpawn, onGateResult: 123 },
    { ...validSpawn, attachments: [42] },
    { ...validSpawn, attachments: ['   '] },
    { ...validSpawn, meta: 'not-an-object' },
    { ...validSpawn, gateTimeoutMs: 0 },
  ]) await rejectsCode(() => host.runHookAround('agent_spawn', bad as never, async () => ({})), 'invalid_hook_result')

  // Attachments & meta schemas on input and before_turn
  const baseInput = { id: 'in-1', text: 'hello', origin: 'human' as const, createdAt: 1_000 }
  const validRef = { id: 'art-1', name: 'note.txt', mimeType: 'text/plain', size: 0 }
  transformedInput = { ...baseInput, meta: { trace: 'ok' }, attachments: [validRef] }
  assert.equal((await host.runHook('input', { conversationId: 1, input: baseInput })).action, 'transform')

  const badInputs: unknown[] = [
    { ...baseInput, attachments: 'not-array' }, { ...baseInput, attachments: [null] }, { ...baseInput, attachments: ['art-1'] },
    { ...baseInput, attachments: [{ ...validRef, id: '   ' }] }, { ...baseInput, attachments: [{ ...validRef, name: '' }] },
    { ...baseInput, attachments: [{ ...validRef, mimeType: '' }] }, { ...baseInput, attachments: [{ ...validRef, size: -1 }] },
    { ...baseInput, attachments: [{ ...validRef, size: 1.5 }] }, { ...baseInput, meta: 'not-an-object' }, { ...baseInput, meta: [] },
  ]
  for (const bad of badInputs) {
    transformedInput = bad
    await rejectsCode(() => host.runHook('input', { conversationId: 1, input: baseInput }), 'invalid_hook_result')
    await rejectsCode(() => host.runHook('before_turn', beforeTurnPayload(makeConversation(1), [bad])), 'invalid_hook_result')
  }

  await rejectsCode(() => prepareInput({
    stash: { redact: (value) => value },
    runInputHook: async () => ({ action: 'continue' }),
    resolveAuthorizedAttachments: async () => [],
  }, 1, 'hi', { meta: { [COMPOSER_INTENT_META_KEY]: {} } }, undefined), 'validation_error')

  // Input preparation checks attachments even when the hook result bypasses PluginHost.
  for (const badAttachments of ['not-array', [null], [{ id: '', name: 'a', mimeType: 'text/plain', size: 1 }]]) {
    await rejectsCode(() => prepareInput({
      stash: { redact: (text) => text },
      runInputHook: async (payload) => {
        const { conversationId, input } = payload as { conversationId: number; input: Record<string, unknown> }
        return { action: 'transform', value: { conversationId, input: { ...input, attachments: badAttachments } } }
      },
      resolveAuthorizedAttachments: async () => { assert.fail('invalid hook result reached attachment authorization') },
    }, 1, 'hi', undefined, undefined), 'invalid_hook_result')
  }
})

test('builtin runtime enable failure emits plugin.changed; plugin surface enforces CONVERSATION_ACTION_GUARD_CAPABILITY_ID', async (t) => {
  const { host, eventPayloads } = await openTestPluginHost(t)
  let shouldFailStart = false
  const guardCalls: Array<Record<string, unknown>> = []
  let callerHost!: Parameters<PluginDefinition['definePlugin']>[0]['host']

  await host.register({
    id: 'builtin:flaky-runtime',
    definePlugin: (ctx) => {
      ctx.service({
        id: 'svc',
        start() { if (shouldFailStart) throw new HelmxError('service_boot_failed', 'simulated enable failure', 500) },
        stop() {},
      })
    },
  })
  await host.disable('builtin:flaky-runtime')

  eventPayloads.length = 0
  shouldFailStart = true
  await rejectsCode(() => host.enable('builtin:flaky-runtime'), 'service_boot_failed')
  const failed = host.list().find((p) => p.id === 'builtin:flaky-runtime')
  assert.deepEqual(
    { enabled: failed?.enabled, status: failed?.status, stage: failed?.error?.stage, code: failed?.error?.code },
    { enabled: false, status: 'failed', stage: 'enable', code: 'service_boot_failed' },
  )
  const changed = eventPayloads.find(
    (e) => e.type === 'plugin.changed' && (e.payload as { plugin?: { id?: string } }).plugin?.id === 'builtin:flaky-runtime',
  )
  assert.ok(changed)
  assert.deepEqual(
    {
      stage: (changed.payload as { plugin?: { error?: { stage?: string } } }).plugin?.error?.stage,
      code: (changed.payload as { plugin?: { error?: { code?: string } } }).plugin?.error?.code,
    },
    { stage: 'enable', code: 'service_boot_failed' },
  )

  shouldFailStart = false
  await host.enable('builtin:flaky-runtime')
  assert.equal(host.list().find((p) => p.id === 'builtin:flaky-runtime')?.status, 'active')

  await host.register({
    id: 'builtin:action-guard',
    definePlugin: (ctx) => {
      ctx.provide(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
        assertActionAllowed(input: Record<string, unknown>) {
          guardCalls.push(input)
          if (input['idempotent'] !== true) throw new HelmxError('action_read_only_violation', 'blocked', 403)
        },
      })
    },
  })
  await host.register({
    id: 'builtin:caller-and-target',
    definePlugin: (ctx) => {
      callerHost = ctx.host
      ctx.action({ id: 'mutate', description: 'm', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({ ok: true }) })
      ctx.action({ id: 'query', description: 'q', idempotent: true, inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({ ok: true }) })
    },
  })

  assert.deepEqual(await callerHost.invokeAction('builtin:caller-and-target', 'query', {}, { conversationId: 1 }), { ok: true })
  assert.equal(guardCalls.length, 1)
  assert.equal(guardCalls[0]?.['surface'], 'plugin')
  await rejectsCode(() => callerHost.invokeAction('builtin:caller-and-target', 'mutate', {}, { conversationId: 1 }), 'action_read_only_violation')
  throwsCode(() => callerHost.prepareAction('builtin:caller-and-target', 'mutate', {}, { conversationId: 1 }), 'action_read_only_violation')
})
