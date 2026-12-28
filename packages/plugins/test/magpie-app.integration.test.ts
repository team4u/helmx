import assert from 'node:assert/strict'
import { pluginConfigProperties, pluginConfigMetadata } from '@helmx/protocol'
import { readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import process from 'node:process'
import { test } from 'vitest'
import { startHub } from '@helmx/hub-http'
import { runCli } from '../../cli/src/index.js'
import { useTempDir } from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

// 真实 app / HTTP / CLI / PluginHost；唯一受控边界是本地 Magpie HTTP 服务。
async function gatewayFixture() {
  let failCatalog = false
  const token = 'fixture-magpie-integration-key'
  const requests: string[] = []
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://fixture').pathname
    requests.push(path)
    if (req.headers.authorization !== `Bearer ${token}` && req.headers['x-api-key'] !== token) {
      res.writeHead(401).end(JSON.stringify({ error: 'fixture authentication required' }))
      return
    }
    res.setHeader('content-type', 'application/json')
    if (path === '/v1/models') {
      if (failCatalog) {
        res.writeHead(503).end(JSON.stringify({ error: 'fixture gateway unavailable' }))
        return
      }
      res.end(JSON.stringify({ data: [
        { id: 'fixture/responses', native_endpoints: ['/v1/responses'], context_length: 200000, max_output_tokens: 8192 },
        { id: 'anthropic/claude-sonnet-4-6', native_endpoints: ['/v1/messages'], reasoning: true },
        { id: 'remote-fixture/group/fixture-smart', owned_by: 'remote-fixture', native_endpoints: ['/v1/chat/completions'] },
      ] }))
      return
    }
    if (req.method === 'POST') {
      res.setHeader('content-type', 'text/event-stream')
      const send = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      if (path === '/v1/chat/completions') {
        res.write(`data: ${JSON.stringify({ id: 'fixture-chat', choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture chat reply' }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: 'fixture-chat', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } })}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }
      if (path === '/v1/responses') {
        const item = { id: 'fixture-message', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'fixture responses reply', annotations: [] }] }
        send('response.created', { response: { id: 'fixture-response', status: 'in_progress', output: [] } })
        send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } })
        send('response.content_part.added', { output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
        send('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'fixture responses reply' })
        send('response.output_item.done', { output_index: 0, item })
        send('response.completed', { response: { id: 'fixture-response', status: 'completed', output: [item], usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5, input_tokens_details: { cached_tokens: 0 } } } })
        res.end()
        return
      }
      if (path === '/v1/messages') {
        send('message_start', { message: { id: 'fixture-anthropic', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, usage: { input_tokens: 2, output_tokens: 0 } } })
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'fixture anthropic reply' } })
        send('content_block_stop', { index: 0 })
        send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } })
        send('message_stop', {})
        res.end()
        return
      }
    }
    if (path === '/v1/magpie/quotas') {
      res.end(JSON.stringify({ data: [
        { provider: 'remote-fixture/codex', windows: [{ name: '7 days', remaining: 99 }] },
        { provider: 'remote-fixture/~keys', windows: [{ name: 'Limit', unlimited: true }] },
      ] }))
      return
    }
    res.writeHead(404).end(JSON.stringify({ error: 'fixture route absent' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {
    root: `http://127.0.0.1:${address.port}`, token, requests,
    fail: () => { failCatalog = true },
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}

test('Magpie 默认启用：启动即注册 provider、actions 与 commandPalette / 供应商详情插槽 UI（不再注册 settings.panel），且与 KernelRuntimeOptions.providers 共存',
  async (t) => {
  const { kernel } = await openHelmxApp({ t, prefix: 'helmx-magpie-default-' })
  const plugin = kernel.plugins.list().find((item) => item.id === 'builtin:magpie')
  assert.ok(plugin && plugin.enabled === true)

  const providers = kernel.models.listModelProviders()
  const magpie = providers.find((provider) => provider.id === 'magpie')
  assert.ok(magpie && magpie.pluginId === 'builtin:magpie' && magpie.dynamic === true)
  assert.ok(providers.some((provider) => provider.id === 'faux'))

  const actions = kernel.plugins.listActions().filter((a) => a.pluginId === plugin.id).map((a) => a.id).sort()
  assert.deepEqual(actions, ['quota', 'refresh', 'status'])

  const ui = kernel.plugins.listUi().filter((item) => item.pluginId === plugin.id)
  // 网关状态 / 配额只在模型中心供应商抽屉的详情插槽里出现一次，不再注册重复的插件设置面板。
  assert.equal(ui.some((item) => item.surface === 'settings.panel'), false)
  assert.ok(ui.some((item) => item.surface === 'plugin.slot'))
  assert.ok(ui.some((item) => item.surface === 'commandPalette'))
  const apiKeySchema = pluginConfigProperties(kernel.plugins.getConfigSchema(plugin.id))?.apiKey
  assert.equal(apiKeySchema && pluginConfigMetadata(apiKeySchema)?.secret, true)
})

test('Magpie 经真实组合层默认启用→配置切换→刷新/HTTP/CLI→缓存重启→停用→重启用；密钥不出站', async (t) => {
  const dataDir = useTempDir(t, 'helmx-magpie-app-')
  const gateway = await gatewayFixture()
  const gateway2 = await gatewayFixture()
  t.onTestFinished(async () => {
    await gateway2.close().catch(() => {})
    await gateway.close().catch(() => {})
  })

  const h1 = await openHelmxApp({ t, dataDir })
  assert.equal(h1.kernel.plugins.list().find((plugin) => plugin.id === 'builtin:magpie')?.enabled, true)
  await h1.kernel.plugins.setConfig('builtin:magpie', { gatewayUrl: gateway.root, apiKey: gateway.token })
  await h1.kernel.plugins.invokeAction('builtin:magpie', 'refresh', {})
  const summary = h1.kernel.models.listModelProviders().find((provider) => provider.id === 'magpie')
  assert.ok(summary && summary.pluginId === 'builtin:magpie' && summary.dynamic === true && summary.modelCount === 3)
  const magpieModels = (await h1.kernel.models.listModels()).models.filter((m) => m.provider === 'magpie')
  assert.deepEqual(magpieModels.map((m) => m.modelId).sort(),
    ['anthropic/claude-sonnet-4-6', 'fixture/responses', 'remote-fixture/group/fixture-smart'])
  assert.ok(magpieModels.every((m) => m.available))
  assert.ok(!h1.kernel.plugins.listUi().some((i) => i.pluginId === 'builtin:magpie' && i.surface === 'settings.panel'))
  assert.ok(!h1.kernel.plugins.listUi().some((i) => i.pluginId === 'builtin:magpie' && i.surface === 'composer.pill'))

  for (const [model, text, path] of [
    ['remote-fixture/group/fixture-smart', 'fixture chat reply', '/v1/chat/completions'],
    ['fixture/responses', 'fixture responses reply', '/v1/responses'],
    ['anthropic/claude-sonnet-4-6', 'fixture anthropic reply', '/v1/messages'],
  ] as const) {
    await h1.kernel.conversations.updateConversation(1, { model: `magpie/${model}` })
    await h1.kernel.conversations.submitInput(1, '受控协议验收')
    await h1.kernel.conversations.waitForIdle(1)
    const detail = await h1.kernel.conversations.getConversationDetail(1, { limit: 100 })
    const answer = [...detail.entries].reverse().find((entry) => entry.kind === 'pi.assistant')
    assert.ok(JSON.stringify(answer).includes(text), `原生请求 ${path} 应完成回答：${JSON.stringify(answer)}`)
    assert.ok(gateway.requests.includes(path), `应请求精确协议路径 ${path}`)
  }

  const hub = await startHub({ kernel: h1.kernel, port: 0 })
  const credential = h1.kernel.processTokens.createProcessToken()
  t.onTestFinished(async () => {
    credential.dispose()
    await hub.close().catch(() => {})
  })
  const env = {
    HELMX_HUB_URL: hub.url,
    HELMX_DATA_DIR: join(dataDir, 'cli'),
    HELMX_TOKEN: credential.tokenForScope({ nodeId: 'local', conversationId: 1 }),
    HELMX_CONVERSATION_ID: '1',
  }
  async function cli(args: string[]) {
    let out = '', err = ''
    const code = await runCli([...args, '--json'],
      { env, stdout: (text) => { out += text }, stderr: (text) => { err += text } })
    assert.equal(code, 0, err)
    assert.ok(!(out + err).includes(gateway.token), 'CLI 不得泄漏网关密钥')
    return JSON.parse(out)
  }
  const status = await cli(['magpie', 'status', '--current'])
  assert.equal(status.gatewayUrl, gateway.root)
  assert.equal(status.reachable, true)
  assert.equal(gateway.requests.includes('/v1/magpie/trace'), false)
  const quota = await cli(['magpie', 'quota', '--model', 'magpie/remote-fixture/group/fixture-smart'])
  assert.deepEqual(quota, {
    local: true, scope: 'gateway', gateway: 'remote-fixture',
    quotas: [{ provider: 'remote-fixture/codex', windowLabel: '7 days', remainingPercent: 99 }],
  })
  await cli(['models', 'refresh', '--provider', 'magpie'])
  assert.equal((await cli(['plugins', 'config', 'builtin:magpie'])).values.apiKey, '******')
  assert.equal((await cli(['models', 'providers'])).find((p: { id: string }) => p.id === 'magpie')?.pluginId,
    'builtin:magpie')
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(dataDir, 'credentials.json'))).mode & 0o777, 0o600)
  }
  assert.ok(!(await readFile(join(dataDir, 'models-store.json'), 'utf8')).includes(gateway.token))

  await h1.kernel.credentials.set('fixture-unused', 'fixture-other-key')
  await h1.kernel.models.reloadModels()
  assert.equal(h1.kernel.models.listModelProviders().find((p) => p.id === 'magpie')?.modelCount, 3)
  const events: string[] = []
  const off = h1.kernel.events.subscribe((frame) => { events.push(frame.event.type) })
  gateway.fail()
  const failed = await h1.kernel.models.refreshModels({ providers: ['magpie'] })
  off()
  assert.match(failed.errors.magpie ?? '', /fixture gateway unavailable|503/)
  assert.ok(events.includes('models.changed'))
  assert.equal(failed.providerCatalog.find((p) => p.id === 'magpie')?.modelCount, 3)

  await hub.close()
  credential.dispose()
  await h1.close()

  const h2 = await openHelmxApp({ t, dataDir })
  assert.equal(h2.kernel.plugins.list().find((p) => p.id === 'builtin:magpie')?.enabled, true)
  assert.equal(h2.kernel.models.listModelProviders().find((p) => p.id === 'magpie')?.modelCount, 3)
  await h2.kernel.models.refreshModels({ providers: ['magpie'] })
  await h2.kernel.plugins.disable('builtin:magpie', { force: true })
  assert.ok(!h2.kernel.models.listModelProviders().some((p) => p.id === 'magpie'))
  assert.ok(!(await h2.kernel.models.listModels()).models.some((m) => m.provider === 'magpie'))
  assert.ok(!h2.kernel.plugins.listUi().some((i) => i.pluginId === 'builtin:magpie'))
  assert.ok(!h2.kernel.plugins.listActions().some((a) => a.pluginId === 'builtin:magpie'))

  await h2.kernel.plugins.setConfig('builtin:magpie', { gatewayUrl: gateway2.root, apiKey: gateway2.token })
  assert.equal(gateway2.requests.length, 0)

  await h2.kernel.plugins.enable('builtin:magpie')
  await h2.kernel.plugins.invokeAction('builtin:magpie', 'refresh', {})
  assert.equal(h2.kernel.models.listModelProviders().find((p) => p.id === 'magpie')?.modelCount, 3)
  assert.ok(gateway2.requests.includes('/v1/models'))
  assert.ok(!h2.kernel.plugins.listUi().some((i) => i.pluginId === 'builtin:magpie' && i.surface === 'settings.panel'))
  assert.ok(h2.kernel.plugins.listActions().some((a) => a.pluginId === 'builtin:magpie' && a.id === 'refresh'))
})
