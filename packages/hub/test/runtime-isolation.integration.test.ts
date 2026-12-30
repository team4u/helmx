import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { atomicWriteFileSync } from '@helmx/env-io'
import { conversationResource } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { captureTurn, heldResponse, openHubTestEnv, useTempDir, type HubHandlerTestEnv } from './helpers/hub-test-env.js'

async function open(t: TestContext, dir: string, minimal = false) {
  const env = await openHubTestEnv({ dataDir: dir, transport: 'handler', ...(minimal && { builtinFactories: [] }) })
  t.onTestFinished(() => env.close())
  return env
}

function restrict(env: HubHandlerTestEnv, subject: string, id: number) {
  atomicWriteFileSync(join(env.dataDir, 'resource-access', 'policy.json'), JSON.stringify({
    version: 1, groups: [], subjects: [{ id: subject, groups: [], grants: [{ scope: conversationResource(id), role: 'Viewer' }] }],
  }))
}

test('同一调用链中，A 的生命周期清点不改变 B 的受限查询语义', async t => {
  const dir = useTempDir(t, 'inventory-')
  const [a, b] = await Promise.all([open(t, join(dir, 'a'), true), open(t, join(dir, 'b'), true)])
  const id = 'test:inventory'
  for (const env of [a, b]) {
    await env.kernel.conversations.createConversation({ title: 'hidden' })
    restrict(env, `plugin:${id}`, 1)
  }
  let query!: () => number[]
  await b.kernel.plugins.register({ id, definePlugin(ctx) {
    query = () => ctx.host.listConversations().map(c => c.id)
  } })
  assert.deepEqual(query(), [1])
  const during: number[][] = []
  const resumed = deferred<void>()
  let after!: Promise<number[]>
  await a.kernel.plugins.register({ id, definePlugin(ctx) {
    ctx.service({ id: 'scan', async start() {
      await Promise.resolve()
      assert.throws(() => ctx.host.listConversations(), { code: 'resource_forbidden' })
      during.push(query())
      after = resumed.promise.then(() => ctx.host.listConversations().map(c => c.id))
    }, stop() {} })
  } })
  resumed.resolve()
  assert.deepEqual(await after, [1])
  assert.deepEqual(during, [[1]])
  assert.deepEqual(query(), [1])
})

async function subscribe(env: HubHandlerTestEnv) {
  const response = await env.request('GET', '/api/events')
  assert.equal(response.status, 200)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const next = async () => {
    const frame = await reader.read()
    assert.equal(frame.done, false)
    return decoder.decode(frame.value)
  }
  const first = await next()
  assert.ok(first.includes(env.kernel.events.bootId))
  return {
    async until(marker: string, excluded: string) {
      for (;;) {
        const text = await next()
        assert.ok(!text.includes(excluded))
        if (text.includes(marker)) return
      }
    },
    async drained() {
      while (!(await reader.read()).done) { /* consume through the shutdown watermark */ }
      assert.equal(env.kernel.events.subscriberCount, 0)
    },
  }
}

const memory = (env: HubHandlerTestEnv) => env.kernel.plugins.invokeAction('builtin:memory', 'get', { profileId: 'assistant' }) as Promise<{ content: string }>

test('同进程完整 Hub 共享会话和插件标识时各自持久化、投递 SSE、执行和重启', async t => {
  const root = useTempDir(t, 'dual-hub-')
  const [a, b] = await Promise.all([open(t, join(root, 'a')), open(t, join(root, 'b'))])
  assert.notEqual(a.kernel.events.bootId, b.kernel.events.bootId)
  const prepare = async (env: HubHandlerTestEnv, marker: string) => {
    const { kernel } = env
    await kernel.plugins.enable('builtin:privacy')
    assert.equal(kernel.plugins.listManifests().filter(p => p.status === 'active').length, 27)
    await kernel.credentials.set('shared-provider', `fixture-key-${marker}`)
    await kernel.plugins.invokeAction('builtin:memory', 'set', { profileId: 'assistant', text: marker })
    const { id } = await kernel.conversations.createConversation({ title: `session-${marker}` })
    const turn = await captureTurn(env, id, `question-${marker}`, [], `reply-${marker}`)
    assert.ok(turn.systemSections.join('\n').includes(marker))
    return id
  }
  const [id, other] = await Promise.all([prepare(a, 'amber-island'), prepare(b, 'blue-harbor')])
  assert.equal(id, other)
  const verify = async (env: HubHandlerTestEnv, own: string, peer: string) => {
    assert.equal((await memory(env)).content.trim(), own)
    assert.equal(await env.kernel.conversations.getLastAssistantText(id), `reply-${own}`)
    assert.ok(await env.kernel.credentials.get('shared-provider') === `fixture-key-${own}`)
    assert.equal(env.kernel.stash.redact(`fixture-key-${own}`), '[REDACTED]')
    assert.equal(env.kernel.stash.redact(`fixture-key-${peer}`), `fixture-key-${peer}`)
    assert.equal((await env.call('GET', `/api/conversations/${id}`)).status, 200)
  }
  await verify(a, 'amber-island', 'blue-harbor')
  await verify(b, 'blue-harbor', 'amber-island')
  assert.equal((await b.call('GET', `/api/conversations/${id}`, undefined, { token: a.token })).status, 401)
  await a.kernel.plugins.setConfig('builtin:title', { autoTitle: true })
  assert.equal(b.kernel.plugins.getConfig('builtin:title').autoTitle, false)
  await a.kernel.plugins.disable('builtin:mentions')
  assert.equal(b.kernel.plugins.get('builtin:mentions')?.enabled, true)
  restrict(a, 'agent:1', 1)
  const list = (env: HubHandlerTestEnv) => env.kernel.plugins.withInvocation({ surface: 'tool' }, 1,
    () => env.kernel.conversations.listConversations().map(c => c.id))
  assert.deepEqual(list(a), [1])
  assert.ok(list(b).includes(id))
  const baseline = b.kernel.events.subscriberCount
  const [left, right] = await Promise.all([subscribe(a), subscribe(b)])
  await a.kernel.conversations.updateConversation(id, { title: 'left-update' })
  await b.kernel.conversations.updateConversation(id, { title: 'right-update' })
  await a.kernel.conversations.updateConversation(id, { title: 'left-confirm' })
  await Promise.all([left.until('left-confirm', 'right-update'), right.until('right-update', 'left-update')])

  const entered = deferred<void>()
  const held = heldResponse(entered.resolve)
  b.faux.setResponses([held.step])
  try {
    await b.kernel.conversations.submitInput(id, 'continue')
    await entered.promise
    await a.close()
    await left.drained()
    assert.equal(b.kernel.events.subscriberCount, baseline + 1)
    const reopened = await open(t, a.dataDir)
    assert.notEqual(reopened.kernel.events.bootId, a.kernel.events.bootId)
    assert.equal(reopened.kernel.plugins.get('builtin:mentions')?.enabled, false)
    await verify(reopened, 'amber-island', 'blue-harbor')
    assert.equal(b.kernel.conversations.isConversationBusy(id), true)
  } finally {
    held.release(fauxAssistantMessage('survived-peer-restart'))
    await b.kernel.conversations.waitForIdle(id)
  }
  assert.equal(await b.kernel.conversations.getLastAssistantText(id), 'survived-peer-restart')
  await b.kernel.conversations.updateConversation(id, { title: 'right-after-restart' })
  await right.until('right-after-restart', 'left-update')
  await b.close()
  await right.drained()
})
