import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, test } from 'vitest'
import { openHubTestEnv, createHubTestApp, useTempDir, type HubTestEnv } from './helpers/hub-test-env.js'
import { createHubHandler, handleApi } from '@helmx/hub-http'
import { SecretStash } from '@helmx/kernel'
import { CredentialService } from '@helmx/platform'

let fixture: HubTestEnv

beforeAll(async () => {
  fixture = await openHubTestEnv({ prefix: 'helmx-runtime-boundary-' })
})

afterAll(async () => {
  await fixture?.close().catch(() => {})
})

function collectStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(collectStrings)
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => [key, ...collectStrings(item)])
  return []
}

test('真实组合：插件对象工具输出、全局机密脱敏与超长输出 Spill 共用最终边界', async () => {
  const { kernel } = fixture
  const conv = await kernel.conversations.createConversation({ title: 'boundary-results' })
  const secret = ['example"quoted', 'next line'].join('\n')
  kernel.stash.addRedaction(secret)
  let executions = 0
  await kernel.plugins.register({
    id: 'boundary:results',
    definePlugin(ctx) {
      ctx.tool({ name: 'object_probe', description: 'test object output', inputSchema: { type: 'object' }, execute: () => { executions++; return { nested: { value: secret } } } })
      ctx.tool({ name: 'large_probe', description: 'test large output spill', inputSchema: { type: 'object' }, execute: () => { executions++; return `spilled-payload ${secret} ${'x'.repeat(40 * 1024)}` } })
    },
  })
  try {
    let observed: string[] = []
    fixture.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('object_probe', {}), fauxToolCall('large_probe', {})], { stopReason: 'toolUse' }),
      (context) => { observed = collectStrings(context.messages); return fauxAssistantMessage('finished') },
    ])
    await kernel.conversations.submitInput(conv.id, 'check plugin output')
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(executions, 2)
    assert.ok(observed.some((text) => text.includes('[REDACTED]')))
    assert.ok(observed.some((text) => text.includes('spilled-payload')))
    assert.ok(!observed.some((text) => text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1))))
    const artifacts = await kernel.artifacts.list(conv.id)
    assert.equal(artifacts.length, 1)
    const spilled = await kernel.artifacts.readContent(artifacts[0]!.id)
    assert.ok(spilled.includes('spilled-payload') && spilled.includes('[REDACTED]'))
    assert.ok(!spilled.includes(secret))
    const source = join(fixture.dataDir, 'sensitive.txt')
    await writeFile(source, secret)
    const registered = await kernel.artifacts.register(conv.id, source)
    assert.equal(await kernel.artifacts.readContent(registered.id), '[REDACTED]')
  } finally {
    await kernel.plugins.disable('boundary:results')
  }
})

test('真实组合：before_turn 可筛选内核工具，并应用消息与系统段落改写', async () => {
  const { kernel } = fixture
  const conv = await kernel.conversations.createConversation({ title: 'boundary-turn' })
  let sawKernelTool = false
  await kernel.plugins.register({
    id: 'boundary:turn',
    definePlugin(ctx) {
      ctx.hook.onBeforeTurn((turn) => {
        sawKernelTool = turn.tools.some((tool) => tool.name === 'bash')
        return {
          action: 'transform',
          value: {
            ...turn,
            tools: turn.tools.filter((tool) => tool.name === 'bash'),
            sections: [...turn.sections, { id: 'boundary.section', text: 'SECTION_AND_MESSAGE' }],
            messages: [...turn.messages, { role: 'user', content: [{ type: 'text', text: 'MESSAGE_EDIT' }] }],
          },
        }
      })
    },
  })
  try {
    fixture.faux.setResponses([(context) => {
      const tools = getCurrentTools(context.messages)
      assert.deepEqual(tools.map((tool) => tool.name), ['bash'])
      assert.ok(JSON.stringify(tools[0]!.parameters).includes('command'))
      assert.ok(getCurrentSystemPrompt(context.messages).includes('SECTION_AND_MESSAGE'))
      assert.ok(collectStrings(context.messages).includes('MESSAGE_EDIT'))
      return fauxAssistantMessage('checked')
    }])
    await kernel.conversations.submitInput(conv.id, 'check turn hook')
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(sawKernelTool, true)
    assert.equal(await kernel.conversations.getLastAssistantText(conv.id), 'checked')
  } finally {
    await kernel.plugins.disable('boundary:turn')
  }
})

test('真实组合：关闭时停止释放插件服务并结束仍连接的 SSE 读取', async () => {
  let stopped = false
  await fixture.kernel.plugins.register({
    id: 'boundary:service',
    definePlugin(ctx) {
      ctx.service({ id: 'service', start() {}, stop() { stopped = true } })
    },
  })
  // Real HTTP dispatcher (SSE framing lives in @helmx/hub-http): the stream must end with the kernel.
  const response = await handleApi(new Request('http://localhost/api/events'), fixture.kernel)
  const reader = response.body!.getReader()
  assert.equal((await reader.read()).done, false)
  await fixture.app.close()
  assert.equal(stopped, true)
  while (!(await reader.read()).done) { /* 排空已入队帧直至 EOF */ }
  assert.equal(fixture.kernel.events.subscriberCount, 0)
})

test('SecretStash 全局脱敏：支持直接脱敏、跨 chunk 流式脱敏与 clear 释放', () => {
  const stash = new SecretStash()
  stash.addRedaction('tok-abc-123')
  assert.equal(stash.redact('leak: tok-abc-123'), 'leak: [REDACTED]')
  const stream = stash.createStreamingRedactor()
  assert.equal(stream.push('prefix tok-abc-') + stream.push('123 tail') + stream.flush(), 'prefix [REDACTED] tail')
  stash.clear()
  assert.equal(stash.redact('leak: tok-abc-123'), 'leak: tok-abc-123')
})

test('插件配置 HTTP 在重启与停用时均隐藏动态机密并保持已声明配置掩码', async (t) => {
  const dataDir = useTempDir(t, 'helmx-config-namespace-')
  const pluginId = 'test:dynamic-credentials'
  const dynamicSecret = 'dynamic-hook-signing-key-7e4a'
  const configSecret = 'declared-config-key-94b2'
  const credentials = new CredentialService(dataDir)
  await credentials.setPluginSecret(pluginId, 'webhook:demo', dynamicSecret)
  await credentials.setPluginSecret(pluginId, 'apiKey', configSecret)

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { app } = await createHubTestApp({ dataDir, cwd: dataDir })
    try {
      await app.kernel.plugins.register(
        {
          id: pluginId,
          definePlugin(ctx) {
            ctx.configSchema({ apiKey: { type: 'string', secret: true }, retries: { type: 'number', default: 3 } })
          },
        },
        { enabled: false },
      )
      const credential = app.kernel.processTokens.createProcessToken()
      try {
        const response = await createHubHandler(app.kernel)(
          new Request(`http://localhost/api/plugins/${encodeURIComponent(pluginId)}/config`, {
            headers: { authorization: `Bearer ${credential.token}` },
          }),
        )
        assert.equal(response.status, 200)
        const body = await response.text()
        assert.ok(!body.includes(dynamicSecret) && !body.includes('webhook:demo') && !body.includes(configSecret))
        const parsed = JSON.parse(body) as { values: Record<string, unknown> }
        assert.equal(parsed.values.apiKey, '******')
        assert.equal(Object.hasOwn(parsed.values, 'webhook:demo'), false)
      } finally {
        credential.dispose()
      }
    } finally {
      await app.close()
    }
  }
})
