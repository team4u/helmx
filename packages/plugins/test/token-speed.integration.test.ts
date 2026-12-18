import { afterAll, beforeAll, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { createHubHandler } from '@helmx/hub-http'
import { COMPOSER_STATUS_SLOT, HelmxError, type PluginSummary } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { disableMemoryDreamSchedule } from '@helmx/test-kit'
import { openHelmxDatabase } from '@helmx/kernel/testing'
import { createHelmx } from '../../hub/src/app.js'
import { TOKEN_SPEED_DOC, TOKEN_SPEED_PLUGIN_ID, type TokenSpeedStatus } from '../src/token-speed/contracts.js'
import { cleanupDir, deferred, makeFauxProvider, makeTempDir, waitFor, type FauxProviderHandle } from './helpers/plugin-test-env.js'

const STREAM_TEXT = 'x'.repeat(480)
const STREAM_TOKENS = 120

interface Env { dataDir: string; faux: FauxProviderHandle; app: Awaited<ReturnType<typeof createHelmx>>; close(): Promise<void> }

async function makeEnv(tokensPerSecond = 360): Promise<Env> {
  const dataDir = await makeTempDir('helmx-token-speed-it-')
  const faux = makeFauxProvider({ tokensPerSecond })
  const app = await createHelmx({ buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider] })
  await disableMemoryDreamSchedule(app.kernel)
  return { dataDir, faux, app, close: async () => { await app.close().catch(() => {}); await cleanupDir(dataDir) } }
}

const speedDocOf = (app: Env['app'], cid: number): TokenSpeedStatus | null =>
  (app.kernel.plugins.getPublicSessionDoc(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, cid).value as TokenSpeedStatus | null) ?? null

async function pollSpeedDoc(app: Env['app'], cid: number, pred: (s: TokenSpeedStatus | null) => boolean, what: string, timeoutMs = 10_000): Promise<TokenSpeedStatus | null> {
  let last: TokenSpeedStatus | null = null
  await waitFor(() => { last = speedDocOf(app, cid); return pred(last) }, { timeoutMs, intervalMs: 15, message: `speed sessionDoc ${what} timeout` })
  return last
}

let sharedEnv: Env
let sharedClosed = false
beforeAll(async () => { sharedEnv = await makeEnv(360) })
afterAll(async () => { if (!sharedClosed) await sharedEnv?.close(); else await cleanupDir(sharedEnv.dataDir) })

test('token-speed 集成：多工具轮保持有效 TPS 与 publicConfig 脱敏/外部 client 编译', async () => {
  const { app, faux, dataDir } = sharedEnv
  const entered = deferred<void>(), gate = deferred<void>()
  try {
    await app.kernel.plugins.register({
      id: 'test:speed-tool-probe', name: 'speed tool probe',
      definePlugin(ctx) {
        ctx.tool({
          name: 'slow_speed_probe', description: 'block to observe tools-phase TPS',
          inputSchema: { type: 'object', properties: { payload: { type: 'string' } }, additionalProperties: false },
          async execute() { entered.resolve(); await gate.promise; return { output: [{ type: 'text', text: 'probe ok' }] } },
        })
      },
    })
    assert.equal(app.kernel.plugins.list().find((i) => i.id === TOKEN_SPEED_PLUGIN_ID)?.enabled, true)
    faux.setResponses([fauxAssistantMessage([fauxToolCall('slow_speed_probe', { payload: 'p'.repeat(240) })], { stopReason: 'toolUse' }), fauxAssistantMessage('z'.repeat(320))])
    const conv = await app.kernel.conversations.createConversation({ title: '多工具轮测速' })
    await app.kernel.conversations.submitInput(conv.id, '执行工具后回答')
    await entered.promise
    await new Promise((r) => setTimeout(r, 30))
    const during = await pollSpeedDoc(app, conv.id, (s) => s !== null && s.phase === 'tools' && (s.tps ?? 0) > 0, 'tools TPS')
    assert.ok(during!.tps! > 0 && during!.outputTokens > 0)
    gate.resolve()
    await app.kernel.conversations.waitForIdle(conv.id)
    const settled = await pollSpeedDoc(app, conv.id, (s) => s !== null && s.phase === 'settled', 'multi-tool settled', 5_000)
    assert.ok(settled!.outputTokens >= 100 && settled!.source === 'provider' && settled!.tps! > 0 && settled!.decodeMs > 0)
  } finally { gate.resolve(); await app.kernel.plugins.disable('test:speed-tool-probe').catch(() => {}) }

  // PluginSummary.publicConfig strips secret & external client.tsx compiles usePluginConfig
  const clientRoot = join(dataDir, 'external-config-client')
  await mkdir(clientRoot, { recursive: true })
  await writeFile(join(clientRoot, 'client.tsx'), `import { usePluginConfig } from '@helmx/plugin-client'\nexport function ConfigPanel() { const c = usePluginConfig<{ slidingWindowMs?: number; apiKey?: string; label?: string }>(); return \`\${String(c.label ?? 'd')}:\${String(c.slidingWindowMs ?? 0)}:\${String(c.apiKey ?? 'n')}\` }\n`)
  await app.kernel.plugins.register({
    id: 'test:public-config-client', name: 'Public Config Client', clientRoot,
    definePlugin(ctx) {
      ctx.configSchema({ type: 'object', additionalProperties: false, properties: {
        slidingWindowMs: { type: 'number', default: 1_500 }, label: { type: 'string', default: 'alpha' },
        apiKey: { type: 'string', 'x-helmx': { secret: true } },
      } })
      ctx.ui.screen({ id: 'panel', label: '配置面板', client: { module: 'client.tsx', export: 'ConfigPanel' } })
    },
  }, { enabled: true })
  await app.kernel.plugins.setConfig('test:public-config-client', { apiKey: 'sk-live-secret-token', slidingWindowMs: 2_200 })
  const reg = app.kernel.plugins.get('test:public-config-client')!
  assert.deepEqual(reg.publicConfig, { slidingWindowMs: 2_200, label: 'alpha' })
  assert.equal('apiKey' in (reg.publicConfig ?? {}), false)
  const compiled = await app.kernel.plugins.getClientModule('test:public-config-client', 'client.tsx')
  assert.ok(compiled.code.length > 0 && /usePluginConfig/.test(compiled.code))

  const handler = createHubHandler(app.kernel)
  const { token: userToken } = (await app.kernel.auth.status()).configured ? await app.kernel.auth.login('token-speed-pass-12345') : await app.kernel.auth.setup('token-speed-pass-12345')
  const procToken = app.kernel.processTokens.createProcessToken()
  const changed: PluginSummary[] = []
  const off = app.kernel.onEvent('plugin.changed', (p) => { const pl = (p as { plugin?: PluginSummary }).plugin; if (pl?.id === 'test:public-config-client') changed.push(pl) })
  try {
    const putRes = await handler(new Request('http://127.0.0.1:3202/api/plugins/test%3Apublic-config-client/config', { method: 'PUT', headers: { authorization: `Bearer ${userToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ values: { slidingWindowMs: 3_000, label: 'beta', apiKey: 'sk-updated-secret' } }) }))
    assert.equal(putRes.status, 200)
    const listRes = await handler(new Request('http://127.0.0.1:3202/api/plugins', { headers: { authorization: `Bearer ${procToken.token}` } }))
    assert.equal(listRes.status, 200)
    const listed = ((await listRes.json()) as PluginSummary[]).find((p) => p.id === 'test:public-config-client')
    assert.deepEqual(listed?.publicConfig, { slidingWindowMs: 3_000, label: 'beta' })
    assert.equal('apiKey' in (listed?.publicConfig ?? {}), false)
    assert.deepEqual(changed.at(-1)?.publicConfig, { slidingWindowMs: 3_000, label: 'beta' })
    assert.equal('apiKey' in (changed.at(-1)?.publicConfig ?? {}), false)
  } finally { off(); procToken.dispose(); await app.kernel.plugins.disable('test:public-config-client').catch(() => {}) }
})

test('token-speed 集成：UI/流式测量/HTTP+SSE/publicConfig/reset/停用重启用与零 SQLite 写入', async () => {
  const { app, faux, dataDir } = sharedEnv
  const summary = app.kernel.plugins.list().find((i) => i.id === TOKEN_SPEED_PLUGIN_ID)
  assert.ok(summary?.enabled && summary.publicConfig?.['slidingWindowMs'] === 1_000)
  assert.ok(app.kernel.plugins.listUi().some((i) => i.pluginId === TOKEN_SPEED_PLUGIN_ID && (i.spec as { target?: string }).target === COMPOSER_STATUS_SLOT))
  assert.match((await app.kernel.plugins.getClientModule(TOKEN_SPEED_PLUGIN_ID, 'index.tsx')).code, /TokenSpeedStatusBadge/)

  faux.setResponses([fauxAssistantMessage(STREAM_TEXT)])
  const conv = await app.kernel.conversations.createConversation({ title: '集成测速' })
  await app.kernel.conversations.submitInput(conv.id, '流式生成')
  const live = await pollSpeedDoc(app, conv.id, (s) => s !== null && s.phase === 'decoding' && (s.tps ?? 0) > 0, 'live TPS')
  assert.ok(live!.outputTokens > 0 && live!.decodeMs >= 0)
  await app.kernel.conversations.waitForIdle(conv.id)
  const settled = await pollSpeedDoc(app, conv.id, (s) => s !== null && s.phase === 'settled', 'settled', 5_000)
  assert.deepEqual([settled!.outputTokens, settled!.source, settled!.tps! > 0, settled!.decodeMs > 0], [STREAM_TOKENS, 'provider', true, true])

  const handler = createHubHandler(app.kernel), procToken = app.kernel.processTokens.createProcessToken()
  try {
    const base = `http://127.0.0.1:3202/api/plugins/${encodeURIComponent(TOKEN_SPEED_PLUGIN_ID)}/docs/${TOKEN_SPEED_DOC}`
    const docGet = await handler(new Request(`${base}?conversationId=${conv.id}`, { headers: { authorization: `Bearer ${procToken.token}` } }))
    assert.equal(docGet.status, 200)
    const payload = (await docGet.json()) as { value: TokenSpeedStatus | null }
    assert.deepEqual([payload.value?.phase, payload.value?.outputTokens], ['settled', STREAM_TOKENS])

    const sseRes = await handler(new Request(`${base}/events?conversationId=${conv.id}`, { headers: { authorization: `Bearer ${procToken.token}` } }))
    assert.equal(sseRes.status, 200)
    const reader = sseRes.body!.getReader()
    try {
      const sseText = new TextDecoder().decode((await reader.read()).value)
      assert.ok(/event: snapshot/.test(sseText) && /"phase":"settled"/.test(sseText))
    } finally { await reader.cancel() }
  } finally { procToken.dispose() }

  const changed: PluginSummary[] = []
  const off = app.kernel.onEvent('plugin.changed', (p) => { const pl = (p as { plugin?: PluginSummary }).plugin; if (pl?.id === TOKEN_SPEED_PLUGIN_ID) changed.push(pl) })
  try {
    await app.kernel.plugins.setConfig(TOKEN_SPEED_PLUGIN_ID, { slidingWindowMs: 2_500 })
    assert.deepEqual([app.kernel.plugins.get(TOKEN_SPEED_PLUGIN_ID)?.publicConfig, changed.at(-1)?.publicConfig], [{ slidingWindowMs: 2_500 }, { slidingWindowMs: 2_500 }])
  } finally { off() }

  await app.kernel.conversations.resetConversation(conv.id, { handoff: '交接' })
  assert.equal(speedDocOf(app, conv.id), null)
  faux.setResponses([fauxAssistantMessage('y'.repeat(160))])
  await app.kernel.conversations.submitInput(conv.id, 'reset 后再测')
  await app.kernel.conversations.waitForIdle(conv.id)
  assert.equal((await pollSpeedDoc(app, conv.id, (s) => s !== null && s.phase === 'settled', 'post-reset', 5_000))!.outputTokens, 40)

  await app.kernel.plugins.disable(TOKEN_SPEED_PLUGIN_ID)
  assert.equal(app.kernel.plugins.listUi().some((i) => i.pluginId === TOKEN_SPEED_PLUGIN_ID), false)
  assert.throws(() => app.kernel.plugins.getPublicSessionDoc(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, conv.id), (e: unknown) => e instanceof HelmxError && e.status === 404)
  await app.kernel.plugins.enable(TOKEN_SPEED_PLUGIN_ID)
  assert.equal(speedDocOf(app, conv.id), null)
  assert.ok(app.kernel.plugins.listUi().some((i) => i.pluginId === TOKEN_SPEED_PLUGIN_ID && (i.spec as { target?: string }).target === COMPOSER_STATUS_SLOT))

  await app.close()
  sharedClosed = true
  const db = await openHelmxDatabase(dataDir)
  try {
    const rows = await db.db.all<{ conversation_id: number }>('SELECT conversation_id FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ?', TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC)
    assert.equal(rows.length, 0)
  } finally { await db.close() }
})

test('token-speed 集成：极快非思考短回复与短工具调用（< 100ms 解码）仍精确产出终态 TPS', async () => {
  const env = await makeEnv(1000)
  try {
    await env.app.kernel.plugins.register({
      id: 'test:fast-tool', name: 'fast tool',
      definePlugin(ctx) { ctx.tool({ name: 'fast_ping', description: 'fast tool', inputSchema: { type: 'object', properties: { note: { type: 'string' } }, additionalProperties: false }, execute: async () => ({ output: [{ type: 'text', text: 'pong' }] }) }) },
    })
    env.faux.setResponses([fauxAssistantMessage('f'.repeat(240))])
    const c1 = await env.app.kernel.conversations.createConversation({ title: '非思考短回复测速' })
    await env.app.kernel.conversations.submitInput(c1.id, '短回复')
    await env.app.kernel.conversations.waitForIdle(c1.id)
    const s1 = (await pollSpeedDoc(env.app, c1.id, (s) => s !== null && s.phase === 'settled', 'short', 5_000))!
    assert.deepEqual([s1.outputTokens, s1.source, s1.basis], [60, 'provider', 'decode'])
    assert.ok(s1.decodeMs >= 20 && (s1.tps ?? 0) > 0 && (s1.ttftMs ?? -1) >= 0)

    env.faux.setResponses([fauxAssistantMessage([fauxToolCall('fast_ping', { note: 'n'.repeat(180) })], { stopReason: 'toolUse' }), fauxAssistantMessage('r'.repeat(240))])
    const c2 = await env.app.kernel.conversations.createConversation({ title: '非思考短工具测速' })
    await env.app.kernel.conversations.submitInput(c2.id, '快速工具')
    await env.app.kernel.conversations.waitForIdle(c2.id)
    const s2 = (await pollSpeedDoc(env.app, c2.id, (s) => s !== null && s.phase === 'settled', 'fast-tool', 5_000))!
    assert.ok(s2.outputTokens >= 100, `outputTokens=${s2.outputTokens}`)
    assert.equal(s2.basis, 'decode')
    assert.ok(s2.decodeMs >= 40, `decodeMs=${s2.decodeMs}`)
    assert.ok((s2.tps ?? 0) > 0, `tps=${s2.tps}`)
  } finally { await env.app.kernel.plugins.disable('test:fast-tool').catch(() => {}); await env.close() }
})
