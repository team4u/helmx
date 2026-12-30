import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { createHubHandler, handleApi } from '@helmx/hub-http'
import { createCoreRpcClient } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { SecretStash } from '@helmx/kernel'
import { CredentialService } from '@helmx/platform'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, test } from 'vitest'
import { createFastTestUserToken, createHubTestApp, heldResponse, openHubTestEnv, runTurn, useTempDir, type HubTestEnv } from './helpers/hub-test-env.js'

let fixture: HubTestEnv
beforeAll(async () => { fixture = await openHubTestEnv({ prefix: 'helmx-runtime-boundary-' }) })
afterAll(async () => { await fixture?.close().catch(() => {}) })

const collectStrings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(collectStrings) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...collectStrings(x)]) : []

test('真实组合：插件对象工具输出、全局机密脱敏、超长输出 Spill 与 before_turn 筛选/改写边界', async () => {
  const { kernel } = fixture
  const conv = await kernel.conversations.createConversation({ title: 'boundary-results' })
  const secret = ['example"quoted', 'next line'].join('\n')
  kernel.stash.addRedaction(secret)
  let executions = 0
  await kernel.plugins.register({
    id: 'boundary:results',
    definePlugin(ctx) {
      ctx.tool({ name: 'object_probe', description: 'obj', inputSchema: { type: 'object' }, execute: () => { executions++; return { nested: { value: secret } } } })
      ctx.tool({ name: 'large_probe', description: 'big', inputSchema: { type: 'object' }, execute: () => { executions++; return `spilled-payload ${secret} ${'x'.repeat(40 * 1024)}` } })
    },
  })
  try {
    let observed: string[] = []
    await runTurn(fixture, conv.id, 'check plugin output', [
      fauxAssistantMessage([fauxToolCall('object_probe', {}), fauxToolCall('large_probe', {})], { stopReason: 'toolUse' }),
      (ctx) => { observed = collectStrings(ctx.messages); return fauxAssistantMessage('finished') },
    ])
    assert.ok(executions === 2 && observed.some((t) => t.includes('[REDACTED]')) && observed.some((t) => t.includes('spilled-payload')))
    assert.ok(!observed.some((t) => t.includes(secret) || t.includes(JSON.stringify(secret).slice(1, -1))))
    const artifacts = await kernel.artifacts.list(conv.id)
    assert.equal(artifacts.length, 1)
    const spilled = await kernel.artifacts.readContent(artifacts[0]!.id)
    assert.ok(spilled.includes('spilled-payload') && spilled.includes('[REDACTED]') && !spilled.includes(secret))
    const src = join(fixture.dataDir, 'sensitive.txt')
    await writeFile(src, secret)
    assert.equal(await kernel.artifacts.readContent((await kernel.artifacts.register(conv.id, src)).id), '[REDACTED]')
  } finally { await kernel.plugins.disable('boundary:results') }

  const turnConv = await kernel.conversations.createConversation({ title: 'boundary-turn' })
  let sawKernelTool = false
  await kernel.plugins.register({
    id: 'boundary:turn',
    definePlugin(ctx) {
      ctx.hook.onBeforeTurn((turn) => {
        sawKernelTool = turn.tools.some((t) => t.name === 'bash')
        return { action: 'transform', value: { ...turn, tools: turn.tools.filter((t) => t.name === 'bash'), sections: [...turn.sections, { id: 'boundary.section', text: 'SECTION_AND_MESSAGE' }], messages: [...turn.messages, { role: 'user', content: [{ type: 'text', text: 'MESSAGE_EDIT' }] }] } }
      })
    },
  })
  try {
    const reply = await runTurn(fixture, turnConv.id, 'check turn hook', [(ctx) => {
      const tools = getCurrentTools(ctx.messages)
      assert.deepEqual(tools.map((t) => t.name), ['bash'])
      assert.ok(JSON.stringify(tools[0]!.parameters).includes('command') && getCurrentSystemPrompt(ctx.messages).includes('SECTION_AND_MESSAGE') && collectStrings(ctx.messages).includes('MESSAGE_EDIT'))
      return fauxAssistantMessage('checked')
    }])
    assert.deepEqual([sawKernelTool, reply], [true, 'checked'])
  } finally { await kernel.plugins.disable('boundary:turn') }
})

test('tree pages and global activity agree through quiet review with a prior unread reply', async () => {
  const { kernel, faux } = fixture
  const { id } = await kernel.conversations.createConversation({ title: 'Review' })
  await runTurn(fixture, id, 'Public question', [fauxAssistantMessage('Public reply')])
  const plugin = 'builtin:collaboration'
  const verify = async (bucket: string) => {
    const tree = await kernel.queryConversationTrees({ q: `#${id}`, rootsOnly: true })
    const row = tree.page!.rows[0]!
    assert.deepEqual([tree.groups[0]?.key, row.bucket], [`bucket:${bucket}`, bucket])
    const page = await kernel.plugins.invokeAction(plugin, 'activity', { range: 'global' }) as {
      items: { conversation: { id: number }; bucket: string }[]
    }
    const item = page.items.find(i => i.conversation.id === id)
    if (bucket === 'idle') return assert.equal(item, undefined)
    assert.deepEqual([item?.bucket, row.root.unread], [bucket, true])
    assert.doesNotMatch(JSON.stringify([item, row]), /Private callback|Private answer/)
  }
  await verify('unread_done')
  const started = deferred<void>()
  const turn = heldResponse(started.resolve)
  faux.setResponses([turn.step])
  try {
    await kernel.conversations.deliverAgentReport(id, 'Private callback', { quiet: true, requestId: 'review', meta: { renderer: 'test:review' } })
    await started.promise
    await verify('running')
  } finally {
    turn.release(fauxAssistantMessage('Private answer'))
    await kernel.conversations.waitForIdle(id)
  }
  await verify('unread_done')
  await kernel.conversations.updateConversation(id, { unread: false })
  await verify('idle')
})

test('multipart drafts deliver files only to the admitted peer and keep retries bound to their content', async () => {
  const { kernel, faux, dataDir } = fixture
  const token = await createFastTestUserToken(dataDir)
  const handle = createHubHandler(kernel)
  const rpc = createCoreRpcClient({ baseUrl: 'http://localhost', getToken: () => token,
    fetch: (url, init) => handle(new Request(url, init)) })
  const source = await kernel.conversations.createConversation({ title: 'Source' })
  const files = [new File(['review'], '说明.txt', { type: 'text/plain' }), new File(['second'], 'second.txt')]
  const work = 'builtin:collaboration'
  const submit = (batch: File[]) => rpc.invokeAction<{ targetConversationId: number }>(work, 'send', {
    text: 'Check the notes', requestId: 'same-work', expectedScope: { pluginId: 'builtin:projects', id: 'personal' },
  }, source.id, { files: batch })
  await assert.rejects(rpc.invokeAction(work, 'topics', { conversationId: source.id }, source.id, { files }), { code: 'validation_error' })
  const malformed = new FormData()
  malformed.append('action', '{}')
  malformed.append('action', '{}')
  malformed.append('file', files[0]!)
  await assert.rejects(rpc.requestRaw('POST', '/api/actions/builtin:collaboration/send', { body: malformed }), { status: 400 })
  faux.setResponses([fauxAssistantMessage('Checked')])
  const first = await submit(files)
  await kernel.conversations.waitForIdle(first.targetConversationId)
  assert.deepEqual(await submit(files), first)
  await assert.rejects(submit([new File(['changed'], '说明.txt', { type: 'text/plain' }), files[1]!]), { code: 'request_id_conflict' })
  const names = async (id: number) => (await kernel.artifacts.list(id)).map(a => a.name).sort()
  assert.deepEqual(await names(first.targetConversationId), ['second.txt', '说明.txt'])
  assert.deepEqual(await names(source.id), [])
  const ask = (conversationId: number) => rpc.invokeAction<{ btwConversationId: number }>('builtin:btw', 'ask', {
    conversationId, question: 'Check the note', keepOpen: true, wait: true,
  }, conversationId, { files: [files[0]!] })
  faux.setResponses([fauxAssistantMessage('First'), fauxAssistantMessage('Second')])
  const one = await ask(source.id)
  const two = await ask(one.btwConversationId)
  assert.notEqual(one.btwConversationId, two.btwConversationId)
  assert.deepEqual(await names(two.btwConversationId), ['说明.txt'])
  await rpc.invokeAction('builtin:btw', 'dismiss', { conversationId: two.btwConversationId })
  assert.deepEqual(await names(source.id), [])
})

test('项目移出再移回后，旧 SessionDoc 订阅不能交付尚未读取的子会话快照', async () => {
  const { kernel } = fixture
  const projects = (action: string, input: object) => kernel.plugins.invokeAction('builtin:projects', action, input)
  const { id } = await projects('create', { name: 'SessionDoc target' }) as { id: string }
  const root = await kernel.conversations.createConversation({ title: 'Parent' })
  const child = await kernel.conversations.createConversation({ parentConversationId: root.id })
  const pluginId = 'boundary:membership'
  await kernel.plugins.register({ id: pluginId, definePlugin(ctx) { ctx.sessionDoc('progress', { value: 1 }, { public: true }) } })
  const token = kernel.processTokenForScope({ nodeId: 'local', conversationId: child.id })
  const open = () => createHubHandler(kernel)(new Request(`http://localhost/api/plugins/${pluginId}/docs/progress/events?conversationId=${child.id}`, {
    headers: { authorization: `Bearer ${token}` },
  }))
  const previous = await open()
  try {
    assert.equal(previous.status, 200)
    await projects('move', { conversationId: root.id, fromProjectId: 'personal', projectId: id })
    await projects('move', { conversationId: root.id, fromProjectId: id, projectId: 'personal' })
    await assert.rejects(previous.body!.getReader().read(), { code: 'project_membership_conflict' })
    const fresh = (await open()).body!.getReader()
    try { assert.equal((await fresh.read()).done, false) } finally { await fresh.cancel() }
  } finally { await kernel.plugins.disable(pluginId) }
})

test('真实组合：关闭时停止插件服务并结束 SSE；SecretStash 直接/流式脱敏；插件配置隐藏动态机密并掩码声明机密', async (t) => {
  // 1. SecretStash
  const stash = new SecretStash()
  stash.addRedaction('tok-abc-123')
  assert.equal(stash.redact('leak: tok-abc-123'), 'leak: [REDACTED]')
  const stream = stash.createStreamingRedactor()
  assert.equal(stream.push('prefix tok-abc-') + stream.push('123 tail') + stream.flush(), 'prefix [REDACTED] tail')
  stash.clear()
  assert.equal(stash.redact('leak: tok-abc-123'), 'leak: tok-abc-123')

  // 2. Dynamic vs declared plugin secrets across restarts
  const dataDir = useTempDir(t, 'helmx-config-namespace-')
  const pluginId = 'test:dynamic-credentials'
  const dynamicSecret = 'dynamic-hook-signing-key-7e4a'
  const configSecret = 'declared-config-key-94b2'
  const credentials = new CredentialService(dataDir)
  await credentials.setPluginSecret(pluginId, 'webhook:demo', dynamicSecret)
  await credentials.setPluginSecret(pluginId, 'apiKey', configSecret)
  for (let i = 0; i < 2; i += 1) {
    const { app } = await createHubTestApp({ builtinFactories: [], dataDir, cwd: dataDir })
    try {
      await app.kernel.plugins.register({ id: pluginId, definePlugin(ctx) { ctx.configSchema({ type: 'object', additionalProperties: false, properties: { apiKey: { type: 'string', 'x-helmx': { secret: true } }, retries: { type: 'number', default: 3 } } }) } }, { enabled: false })
      const cred = app.kernel.processTokens.createProcessToken()
      try {
        const res = await createHubHandler(app.kernel)(new Request(`http://localhost/api/plugins/${encodeURIComponent(pluginId)}/config`, { headers: { authorization: `Bearer ${cred.token}` } }))
        const body = await res.text()
        const parsed = JSON.parse(body) as { values: Record<string, unknown> }
        assert.ok(res.status === 200 && !body.includes(dynamicSecret) && !body.includes('webhook:demo') && !body.includes(configSecret))
        assert.deepEqual([parsed.values.apiKey, Object.hasOwn(parsed.values, 'webhook:demo')], ['******', false])
      } finally { cred.dispose() }
    } finally { await app.close() }
  }

  // 3. Shutdown stops services & ends SSE
  let stopped = false
  await fixture.kernel.plugins.register({ id: 'boundary:service', definePlugin(ctx) { ctx.service({ id: 'service', start() {}, stop() { stopped = true } }) } })
  const reader = (await handleApi(new Request('http://localhost/api/events'), fixture.kernel, undefined, { authKind: 'user' })).body!.getReader()
  assert.equal((await reader.read()).done, false)
  await fixture.app.close()
  assert.equal(stopped, true)
  while (!(await reader.read()).done) { /* drain */ }
  assert.equal(fixture.kernel.events.subscriberCount, 0)
})
