/** Model integration tests: local fake OpenAI/Anthropic HTTP gateways, built-in catalog, models-store, auth, compaction, and probeProviderConnection. */
import { isHelmxError } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'
import { afterAll, beforeAll, beforeEach, describe, test } from 'vitest'
import type { ApiKeyAuth, MutableModels, Provider } from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { fauxAssistantMessage, fauxProvider, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import { filterModelCatalog, HelmxError, type ProviderConfig } from '@helmx/protocol'
import { probeProviderConnection } from '../src/runtime/model-connection-test.js'
import {
  buildModels,
  knownContextWindowOf,
  listModelCatalog,
  listModelProviders,
  parseModelRef,
  requireModelRef,
  wrapModelsForCompaction,
  type HelmxModelSourceMeta,
} from '../src/runtime/models.js'
import { createFileModelsStore } from '../src/runtime/models-store.js'
import { SecretStash } from '../src/services/index.js'
import { assertRejectsCode, useTempDir } from './helpers.js'
import { makeTestModel } from './helpers/conv-fixture.js'

interface CapturedRequest { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: unknown }

const OPENAI_FIXTURE_KEY = 'fixture-openai-key-000'
const ANTHROPIC_FIXTURE_KEY = 'fixture-anthropic-key-000'

class FakeGateway {
  readonly requests: CapturedRequest[] = []
  private readonly server: Server
  url = ''

  constructor(private readonly protocol: 'openai' | 'anthropic') {
    this.server = createServer((req, res) => void this.handle(req, res))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    this.requests.push({ method: req.method ?? '', path: req.url ?? '', headers: { ...req.headers }, body: raw ? (JSON.parse(raw) as unknown) : undefined })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (this.protocol === 'openai') {
      const base = { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', model: 'gw-openai-model' }
      for (const c of [
        { ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: { content: 'hello ' }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: { content: 'from fake gateway' }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } },
      ]) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.write('data: [DONE]\n\n')
    } else {
      for (const ev of [
        { type: 'message_start', message: { id: 'msg_fixture', model: 'gw-anthropic-model', usage: { input_tokens: 5, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello from fake gateway' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 6 } },
        { type: 'message_stop' },
      ]) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
    }
    res.end()
  }

  async start() { await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r)); this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}` }
  stop() { return new Promise<void>((r) => this.server.close(() => r())) }
  last() { const req = this.requests.at(-1); assert.ok(req); return req }
  header(req: CapturedRequest, name: string) { const v = req.headers[name.toLowerCase()]; return Array.isArray(v) ? (v[0] ?? '') : (v ?? '') }
}

let openaiGateway: FakeGateway, anthropicGateway: FakeGateway
const ENV_VARS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'] as const
const savedEnv: Record<string, string | undefined> = {}

beforeAll(async () => {
  for (const name of ENV_VARS) savedEnv[name] = process.env[name]
  openaiGateway = new FakeGateway('openai')
  anthropicGateway = new FakeGateway('anthropic')
  await Promise.all([openaiGateway.start(), anthropicGateway.start()])
})
beforeEach(() => { for (const name of ENV_VARS) delete process.env[name] })
afterAll(async () => {
  await Promise.all([openaiGateway.stop(), anthropicGateway.stop()])
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
})

const openaiCompatConfig = (baseUrl: string): ProviderConfig => ({ id: 'gw-openai', protocol: 'openai', baseUrl, models: ['gw-openai-model'], label: 'OpenAI compatibility gateway', enabled: true })
const anthropicCompatConfig = (baseUrl: string): ProviderConfig => ({ id: 'gw-anthropic', protocol: 'anthropic', baseUrl, models: ['gw-anthropic-model'], enabled: true })
const emptyModels = () => buildModels({ providers: [], apiKeys: () => ({}) })

async function drainStream(stream: AsyncIterable<unknown>) {
  const events: unknown[] = []
  let done = false, error = false
  for await (const ev of stream) {
    const type = (ev as { type?: string }).type
    if (type === 'done') done = true
    if (type === 'error') error = true
    events.push(ev)
  }
  return { done, error, events }
}

describe('compatible gateways (openai & anthropic protocols)', () => {
  test('catalog exposes distinct display names and searches them without changing model references', async () => {
    const models = createModels()
    const list = [
      makeTestModel('gateway', 'ValetVipImageModel1', { name: '  DeepSeek-V4.1-Flash  ' }),
      makeTestModel('gateway', 'family/plain'),
      makeTestModel('gateway', 'blank', { name: '  ' }),
      makeTestModel('gateway', 'gpt', { name: 'GPT' }),
    ]
    models.setProvider({ id: 'gateway', name: 'Gateway', baseUrl: 'http://gateway.local', auth: {}, getModels: () => list, getAllModels: () => list } as unknown as Provider)
    const catalog = await listModelCatalog(models)
    assert.deepEqual(catalog.models.map((m) => m.label), ['DeepSeek-V4.1-Flash', undefined, undefined, 'GPT'])
    for (const query of ['gateway deepseek', 'gateway/ValetVipImageModel1']) {
      const filtered = filterModelCatalog(catalog, query)
      assert.deepEqual(filtered.models, [catalog.models[0]])
      assert.deepEqual(Object.keys(filtered.thinkingLevels), ['gateway/ValetVipImageModel1'])
    }
  })

  test('static model window is marked unknown; listModelCatalog projects only real known windows', async () => {
    const compat = buildModels({ providers: [openaiCompatConfig('http://127.0.0.1:9/v1')], apiKeys: () => ({}) })
    const model = compat.getModel('gw-openai', 'gw-openai-model')!
    assert.deepEqual([model.contextWindow, (model as typeof model & HelmxModelSourceMeta).helmxContextWindowKnown, knownContextWindowOf(model)], [128_000, false, undefined])
    const builtin = compat.getModels().find((e) => e.contextWindow > 0)!
    assert.deepEqual([knownContextWindowOf(builtin), knownContextWindowOf(undefined)], [builtin.contextWindow, undefined])

    const models = createModels()
    const list = [
      makeTestModel('win', 'known', { contextWindow: 400_000 }),
      { ...makeTestModel('win', 'static-default', { contextWindow: 128_000 }), helmxContextWindowKnown: false },
      makeTestModel('win', 'infinite', { contextWindow: Number.POSITIVE_INFINITY }),
      makeTestModel('win', 'zero', { contextWindow: 0 }),
    ]
    models.setProvider({ id: 'win', name: 'win', baseUrl: 'http://win.local', auth: {}, getModels: () => list, getAllModels: () => list } as unknown as Provider)
    const byId = new Map((await listModelCatalog(models)).models.map((e) => [e.modelId, e]))
    assert.equal(byId.get('known')!.contextWindow, 400_000)
    for (const omitted of ['static-default', 'infinite', 'zero']) assert.equal('contextWindow' in (byId.get(omitted) ?? {}), false)
    assert.equal(knownContextWindowOf(list[2] as never), undefined)
  })

  test('streamSimple assembles openai & anthropic requests; checkAuth/getAuth reflect credentials', async () => {
    const oa = buildModels({ providers: [openaiCompatConfig(`${openaiGateway.url}/v1`)], apiKeys: () => ({ 'gw-openai': 'fixture-gw-key-111' }) })
    const oaModel = oa.getModel('gw-openai', 'gw-openai-model')!
    assert.deepEqual([oaModel.provider, oaModel.baseUrl], ['gw-openai', `${openaiGateway.url}/v1`])
    const oaRes = await drainStream(oa.streamSimple(oaModel, { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] }))
    assert.deepEqual([oaRes.error, oaRes.done], [false, true])
    const oaReq = openaiGateway.last()
    assert.deepEqual(
      [oaReq.method, oaReq.path, openaiGateway.header(oaReq, 'authorization'), (oaReq.body as { model?: string }).model],
      ['POST', '/v1/chat/completions', 'Bearer fixture-gw-key-111', 'gw-openai-model'],
    )
    assert.deepEqual([(await oa.getAuth('gw-openai'))?.auth.apiKey, (await oa.checkAuth('gw-openai'))?.type], ['fixture-gw-key-111', 'api_key'])

    const bare = buildModels({ providers: [openaiCompatConfig(`${openaiGateway.url}/v1`)], apiKeys: () => ({}) })
    assert.deepEqual([await bare.getAuth('gw-openai'), await bare.checkAuth('gw-openai')], [undefined, undefined])

    const ant = buildModels({ providers: [anthropicCompatConfig(anthropicGateway.url)], apiKeys: () => ({ 'gw-anthropic': 'fixture-gw-key-222' }) })
    const antRes = await drainStream(ant.streamSimple(ant.getModel('gw-anthropic', 'gw-anthropic-model')!, { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] }))
    assert.deepEqual([antRes.error, antRes.done], [false, true])
    const antReq = anthropicGateway.last()
    assert.deepEqual(
      [antReq.method, antReq.path.split('?')[0], anthropicGateway.header(antReq, 'x-api-key'), (antReq.body as { model?: string }).model, typeof (antReq.body as { max_tokens?: number }).max_tokens],
      ['POST', '/v1/messages', 'fixture-gw-key-222', 'gw-anthropic-model', 'number'],
    )
  })
})

describe('PI full provider suite', () => {
  test('registers all built-in providers cleanly, preserving native metadata, zero-model providers, and auth strategies', async () => {
    const models = emptyModels()
    const native = builtinProviders()
    assert.deepEqual(models.getProviders().map((p) => p.id), native.map((p) => p.id))
    for (const p of native) assert.deepEqual(models.getModels(p.id), p.getModels())

    const summaries = listModelProviders(models)
    assert.equal(summaries.length, native.length)
    assert.ok(summaries.some((p) => p.id === 'typesafe' && p.modelCount === 0))
    assert.deepEqual(summaries.find((p) => p.id === 'openai-codex')?.authMethods.map((m) => m.type), ['oauth'])
    const radius = summaries.find((p) => p.id === 'radius')!
    assert.deepEqual([radius.dynamic, radius.baseUrl, radius.pluginId], [true, undefined, undefined])
    assert.ok(summaries.filter((p) => p.id !== 'radius').every((p) => Object.keys(p).length > 0 && !('dynamic' in p)))
    const deepseek = summaries.find((p) => p.id === 'deepseek')!
    assert.ok(deepseek.baseUrl && !('dynamic' in deepseek))

    const keyed = buildModels({
      providers: [],
      apiKeys: () => ({ deepseek: 'fixture-deepseek', 'openai-codex': 'fixture-not-oauth', 'cloudflare-ai-gateway': 'fixture-cloudflare' }),
    })
    assert.deepEqual([(await keyed.getAuth('deepseek'))?.auth.apiKey, keyed.getProvider('openai-codex')?.auth.apiKey, Boolean(keyed.getProvider('openai-codex')?.auth.oauth)], ['fixture-deepseek', undefined, true])

    const cfKey = keyed.getProvider('cloudflare-ai-gateway')!.auth.apiKey!
    const signal = new AbortController().signal
    const emptyCtx = { env: async () => undefined, fileExists: async () => false }
    assert.equal(await cfKey.resolve({ ctx: emptyCtx, signal }), undefined)
    const cfEnv: Record<string, string> = { CLOUDFLARE_ACCOUNT_ID: 'fixture-account', CLOUDFLARE_GATEWAY_ID: 'fixture-gateway' }
    const cfAuth = await cfKey.resolve({ ctx: { ...emptyCtx, env: async (n) => cfEnv[n] }, signal })
    assert.deepEqual([cfAuth?.auth.headers?.['cf-aig-authorization'], cfAuth?.auth.apiKey, cfAuth?.env?.['CLOUDFLARE_ACCOUNT_ID']], ['Bearer fixture-cloudflare', undefined, 'fixture-account'])
  })

  test('custom gateway override/disablement and extraProviders / providerOwners metadata', () => {
    const override = { ...openaiCompatConfig('http://127.0.0.1/v1'), id: 'deepseek' }
    assert.deepEqual(buildModels({ providers: [override], apiKeys: () => ({}) }).getModels('deepseek').map((m) => m.id), ['gw-openai-model'])
    assert.deepEqual(
      buildModels({ providers: [{ ...override, enabled: false }], apiKeys: () => ({}) }).getModels('deepseek'),
      builtinProviders().find((p) => p.id === 'deepseek')!.getModels(),
    )

    const faux = fauxProvider({ provider: 'plugin-fx', models: [{ id: 'fx-model' }] })
    const models = buildModels({ providers: [], apiKeys: () => ({}), extraProviders: [faux.provider] })
    assert.deepEqual(models.getModels('plugin-fx').map((m) => m.id), ['fx-model'])
    const anon = listModelProviders(models).find((s) => s.id === 'plugin-fx')!
    assert.deepEqual([anon.modelCount, anon.dynamic, anon.pluginId], [1, undefined, undefined])
    assert.equal(listModelProviders(models, new Map([['plugin-fx', 'builtin:demo']])).find((s) => s.id === 'plugin-fx')?.pluginId, 'builtin:demo')
  })
})

describe('file-backed dynamic catalog cache (models-store.json)', () => {
  test('CRUD, concurrent updates, POSIX 0600 permissions, and explicit models_store_corrupted errors', async (t) => {
    const dataDir = useTempDir(t, 'helmx-models-store-')
    const store = createFileModelsStore(dataDir)
    assert.equal(await store.read('p1'), undefined)

    await store.write('p1', { models: [], checkedAt: 111 })
    await store.write('p2', { models: [], checkedAt: 222, etag: '"v1"' })
    assert.deepEqual([await store.read('p1'), await store.read('p2')], [{ models: [], checkedAt: 111 }, { models: [], checkedAt: 222, etag: '"v1"' }])

    await store.update('p1', async () => undefined)
    assert.deepEqual(await store.read('p1'), { models: [], checkedAt: 111 })
    await store.update('p1', async (cur) => ({ ...cur!, checkedAt: 333 }))
    await store.delete('p2')
    assert.deepEqual([(await store.read('p1'))?.checkedAt, await store.read('p2')], [333, undefined])

    await Promise.all([store.update('a', async () => ({ models: [], checkedAt: 1 })), store.update('b', async () => ({ models: [], checkedAt: 2 }))])
    assert.deepEqual([(await store.read('a'))?.checkedAt, (await store.read('b'))?.checkedAt], [1, 2])

    const storePath = join(dataDir, 'models-store.json')
    assert.equal(typeof (JSON.parse(await readFile(storePath, 'utf8')) as Record<string, unknown>)['p1'], 'object')
    if (process.platform !== 'win32') assert.equal((await stat(storePath)).mode & 0o777, 0o600)

    await writeFile(storePath, '{invalid-json')
    await assertRejectsCode(() => store.read('p1'), 'models_store_corrupted')
    await writeFile(storePath, '["array"]')
    await assertRejectsCode(() => store.read('p1'), 'models_store_corrupted')
    await assertRejectsCode(() => store.update('p1', () => ({ models: [] })), 'models_store_corrupted')
  })
})

describe('official provider auth, catalog errors, model references, and compaction thinking', () => {
  test('auth resolution: unavailable without creds, env fallback, injected override, oauth preserved, stream error', async () => {
    const bare = emptyModels()
    assert.deepEqual([await bare.checkAuth('openai'), await bare.checkAuth('anthropic')], [undefined, undefined])
    const official = (await listModelCatalog(bare)).models.filter((e) => e.provider === 'openai' || e.provider === 'anthropic')
    assert.ok(official.length > 0 && official.every((e) => !e.available))

    const noCred = await drainStream(bare.streamSimple(bare.getModel('openai', 'gpt-5.2')!, { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] }))
    assert.deepEqual([noCred.done, noCred.error], [false, true])
    assert.ok((noCred.events.find((e) => (e as { type?: string }).type === 'error') as { error?: { errorMessage?: string } } | undefined)?.error?.errorMessage)

    process.env['OPENAI_API_KEY'] = OPENAI_FIXTURE_KEY
    const envAuth = await emptyModels().getAuth('openai')
    assert.deepEqual([envAuth?.auth.apiKey, envAuth?.source], [OPENAI_FIXTURE_KEY, 'OPENAI_API_KEY'])

    process.env['OPENAI_API_KEY'] = 'env-should-lose'
    const injected = buildModels({ providers: [], apiKeys: () => ({ openai: OPENAI_FIXTURE_KEY, anthropic: ANTHROPIC_FIXTURE_KEY }) })
    assert.deepEqual([(await injected.getAuth('openai'))?.auth.apiKey, Boolean(injected.getProvider('anthropic')?.auth.oauth), (await injected.getAuth('anthropic'))?.auth.apiKey], [OPENAI_FIXTURE_KEY, true, ANTHROPIC_FIXTURE_KEY])
  })

  test('listModelCatalog reports unconfigured available=false, propagates checkAuth errors, and validates model refs', async () => {
    const models = buildModels({ providers: [openaiCompatConfig(`${openaiGateway.url}/v1`)], apiKeys: () => ({}) })
    const entry = (await listModelCatalog(models)).models.find((e) => e.provider === 'gw-openai')!
    assert.deepEqual([entry.modelId, entry.available], ['gw-openai-model', false])

    const p = models.getProvider('gw-openai')!
    const brokenApiKey: ApiKeyAuth = { ...p.auth.apiKey!, name: 'broken', check: async () => { throw new Error('credential store read failed') } }
    ;(models as MutableModels).setProvider({ ...p, auth: { ...p.auth, apiKey: brokenApiKey } })
    await assert.rejects(() => listModelCatalog(models), /credential store read failed|gw-openai/)

    assert.deepEqual(parseModelRef('openai/gpt-5.2'), { provider: 'openai', modelId: 'gpt-5.2' })
    assert.deepEqual(parseModelRef('gw-x/model-with/slash'), { provider: 'gw-x', modelId: 'model-with/slash' })
    for (const bad of ['noslash', '/leading', 'trailing/']) assert.throws(() => parseModelRef(bad), HelmxError)
    assert.throws(() => requireModelRef(undefined), isHelmxError('model_not_configured'))
    assert.throws(() => requireModelRef('  '), HelmxError)
  })

  test('wrapModelsForCompaction: per-model default, explicit compaction level, and passthrough without compaction model', async () => {
    const models = createModels()
    const main = fauxProvider({ provider: 'fx-main', models: [{ id: 'main-model', reasoning: true }] })
    const compaction = fauxProvider({ provider: 'fx-sum', models: [{ id: 'sum-model', reasoning: true }] })
    models.setProvider(main.provider)
    models.setProvider(compaction.provider)
    const captured: Array<{ provider: string; modelId: string; reasoning: string | undefined }> = []
    const respond = (text: string): FauxResponseFactory => (_ctx, opts, _st, m) => {
      captured.push({ provider: m.provider, modelId: m.id, reasoning: (opts as { reasoning?: string } | undefined)?.reasoning })
      return fauxAssistantMessage(text)
    }
    main.setResponses([respond('main passthrough')])
    compaction.setResponses([respond('s1'), respond('s2'), respond('s3')])

    const ctx = () => ({ messages: [{ role: 'system' as const, content: 'You are a context summarization assistant. Be concise.', timestamp: Date.now() }, { role: 'user' as const, content: 'summarize', timestamp: Date.now() }] })
    for (const [cfg, expected] of [
      [{ model: 'fx-sum/sum-model', modelThinkingLevel: () => 'high' }, { provider: 'fx-sum', modelId: 'sum-model', reasoning: 'high' }],
      [{ model: 'fx-sum/sum-model', modelThinkingLevel: () => undefined }, { provider: 'fx-sum', modelId: 'sum-model', reasoning: 'low' }],
      [{ model: 'fx-sum/sum-model', thinkingLevel: 'minimal', modelThinkingLevel: () => 'high' }, { provider: 'fx-sum', modelId: 'sum-model', reasoning: 'minimal' }],
      [{ model: undefined, modelThinkingLevel: (p: string, m: string) => (p === 'fx-main' && m === 'main-model' ? 'max' : undefined) }, { provider: 'fx-main', modelId: 'main-model', reasoning: 'low' }],
    ] as const) {
      await wrapModelsForCompaction(models, () => ({ ...cfg, isDisabled: () => false })).completeSimple(models.getModel('fx-main', 'main-model')!, ctx(), { cacheRetention: 'none', reasoning: 'low', maxTokens: 4096 })
      assert.deepEqual(captured.at(-1), expected)
    }
  })

  test('context compaction tries the current model once after quota or upstream failure', async () => {
    const models = createModels()
    const provider = fauxProvider({ provider: 'fx', models: [{ id: 'summary' }, { id: 'current' }] })
    const other = fauxProvider({ provider: 'other', models: [{ id: 'current' }] })
    models.setProvider(provider.provider); models.setProvider(other.provider)
    const context = { messages: [
      { role: 'system' as const, content: 'You are a context summarization assistant.', timestamp: 0 },
      { role: 'user' as const, content: 'summarize', timestamp: 0 },
    ] }
    const options = { cacheRetention: 'none' as const, maxTokens: 128 }
    const calls: string[] = [], diagnostics: string[] = []
    let primaryError = '429: {"code":null,"message":"Zhipu GLM: 已达到 5 小时的使用上限。"}'
    let fallbackError: string | undefined
    const fail = (errorMessage: string) => fauxAssistantMessage('', { stopReason: 'error', errorMessage })
    const responses: FauxResponseFactory = (_ctx, _opts, _stream, model) => {
      calls.push(`${model.provider}/${model.id}`)
      return model.id === 'summary' ? fail(primaryError) : fallbackError ? fail(fallbackError) : fauxAssistantMessage('summary from current')
    }
    const reset = (): void => { calls.length = 0; provider.setResponses([responses, responses, responses]); other.setResponses([responses]) }
    const wrapped = wrapModelsForCompaction(models, () => ({
      model: 'fx/summary', isDisabled: () => false,
      emitDiagnostic: (event) => { diagnostics.push(event.message) },
    }))
    const current = models.getModel('fx', 'current')!
    reset()
    assert.equal((await wrapped.completeSimple(current, context, options)).stopReason, 'stop')
    assert.deepEqual(calls, ['fx/summary', 'fx/current'])
    assert.ok(diagnostics.some((message) => message.includes('fx/current succeeded')))

    reset(); primaryError = '502 upstream temporarily unavailable'; fallbackError = '502 gateway unavailable'
    const failed = await wrapped.completeSimple(current, context, options)
    assert.deepEqual(calls, ['fx/summary', 'fx/current'])
    assert.equal(failed.stopReason, 'error')
    assert.match(failed.errorMessage ?? '', /both models/)

    reset(); primaryError = '429 rate limit exceeded'
    await wrapped.completeSimple(current, context, options)
    assert.deepEqual(calls, ['fx/summary'])

    reset(); primaryError = '429 insufficient_quota'
    await wrapped.completeSimple(models.getModel('other', 'current')!, context, options)
    assert.deepEqual(calls, ['fx/summary'])

    reset()
    await wrapped.completeSimple({ ...current, contextWindow: 16 }, context, options)
    assert.deepEqual(calls, ['fx/summary'])

    reset()
    await wrapped.completeSimple(models.getModel('fx', 'summary')!, context, options)
    assert.deepEqual(calls, ['fx/summary'])
  })
})

describe('read-only provider connection probing (probeProviderConnection)', () => {
  test('probes catalogs read-only, classifies auth/unreachable/unsupported/model_unavailable, blocks redirects, caps payload, and redacts secrets', async () => {
    const stash = new SecretStash()
    const secretOpenAi = 'sk-probe-secret-openai-998877', secretAnthropic = 'sk-ant-probe-secret-112233'
    stash.addRedaction(secretOpenAi)
    stash.addRedaction(secretAnthropic)

    const requests: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined> }> = []
    type Mode = 'openai-ok' | 'openai-auth-leak' | 'openai-mismatch' | 'openai-redirect' | 'openai-huge' | 'openai-slow' | 'anthropic-ok' | 'anthropic-404'
    let mode: Mode = 'openai-ok'
    const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)) }
    const handlers: Record<Mode, (res: ServerResponse) => void | Promise<void>> = {
      'openai-ok': (res) => json(res, 200, { data: [{ id: 'gw-openai-model' }, { id: 'extra-model' }] }),
      'openai-auth-leak': (res) => json(res, 401, { error: { message: `Invalid key ${secretOpenAi} provided` } }),
      'openai-mismatch': (res) => json(res, 200, { data: [{ id: 'some-other-model' }] }),
      'openai-redirect': (res) => { res.writeHead(302, { location: 'https://evil.example.com/steal-headers' }); res.end() },
      'openai-huge': (res) => json(res, 200, '{"data":[' + '"x",'.repeat(400) + ']}'),
      'openai-slow': async (res) => { await new Promise((r) => setTimeout(r, 250)); json(res, 200, '{"data":[]}') },
      'anthropic-ok': (res) => json(res, 200, { data: [{ id: 'claude-3-7-sonnet' }] }),
      'anthropic-404': (res) => json(res, 404, { error: 'models endpoint not supported on this proxy' }),
    }
    const server = createServer(async (req, res) => { requests.push({ method: req.method ?? 'GET', url: req.url ?? '', headers: req.headers }); await handlers[mode](res) })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    try {
      const openaiGw: ProviderConfig = { id: 'gw-openai', protocol: 'openai', baseUrl: `${base}/v1`, models: ['gw-openai-model'], enabled: true }
      const anthropicGw: ProviderConfig = { id: 'gw-anthropic', protocol: 'anthropic', baseUrl: base, models: ['claude-3-7-sonnet'], enabled: true }
      const models = buildModels({ providers: [openaiGw, anthropicGw], apiKeys: () => ({ 'gw-openai': secretOpenAi, 'gw-anthropic': secretAnthropic }) })

      for (const [providerId, code] of [['openai', 'model_provider_not_configured'], ['no-such-provider', 'model_provider_not_found'], ['radius', 'model_provider_not_configured']] as const) {
        await assertRejectsCode(() => probeProviderConnection({ providerId, models, stash }), code)
      }
      assert.equal(requests.length, 0)

      const cases: Array<{ mode: Mode; gw: ProviderConfig; opts?: { maxResponseBytes?: number; timeoutMs?: number }; check: (r: Awaited<ReturnType<typeof probeProviderConnection>>) => void }> = [
        {
          mode: 'openai-ok', gw: openaiGw,
          check: (r) => {
            assert.deepEqual([r.ok, r.status, r.reachable, r.authenticated, r.modelCount, r.matchedConfiguredModels, r.configuredModelCount], [true, 'ok', true, true, 2, 1, 1])
            assert.deepEqual([requests.at(-1)?.method, requests.at(-1)?.url, requests.at(-1)?.headers.authorization], ['GET', '/v1/models', `Bearer ${secretOpenAi}`])
          },
        },
        { mode: 'openai-auth-leak', gw: openaiGw, check: (r) => { assert.deepEqual([r.ok, r.status, r.reachable, r.authenticated], [false, 'auth_failed', true, false]); assert.ok(!r.message.includes(secretOpenAi)) } },
        { mode: 'openai-mismatch', gw: openaiGw, check: (r) => assert.deepEqual([r.ok, r.status, r.reachable, r.authenticated, r.matchedConfiguredModels], [false, 'model_unavailable', true, true, 0]) },
        { mode: 'openai-redirect', gw: openaiGw, check: (r) => { assert.deepEqual([r.ok, r.status], [false, 'endpoint_error']); assert.match(r.message, /redirect/i) } },
        { mode: 'openai-huge', gw: openaiGw, opts: { maxResponseBytes: 128 }, check: (r) => assert.deepEqual([r.ok, r.status], [false, 'endpoint_error']) },
        { mode: 'openai-slow', gw: openaiGw, opts: { timeoutMs: 30 }, check: (r) => assert.deepEqual([r.ok, r.status, r.reachable], [false, 'unreachable', false]) },
        { mode: 'anthropic-ok', gw: anthropicGw, check: (r) => { assert.equal(r.ok, true); assert.deepEqual([requests.at(-1)?.headers['x-api-key'], requests.at(-1)?.headers['anthropic-version']], [secretAnthropic, '2023-06-01']) } },
        { mode: 'anthropic-404', gw: anthropicGw, check: (r) => assert.deepEqual([r.ok, r.status, r.reachable, r.authenticated], [false, 'unsupported', true, null]) },
      ]
      for (const c of cases) {
        mode = c.mode
        c.check(await probeProviderConnection({ providerId: c.gw.id, models, customConfig: c.gw, stash, ...c.opts }))
      }

      const bedrock = await probeProviderConnection({ providerId: 'amazon-bedrock', models: buildModels({ providers: [], apiKeys: () => ({ 'amazon-bedrock': 'dummy-bedrock-cred' }) }), stash })
      assert.deepEqual([bedrock.ok, bedrock.status, bedrock.reachable], [false, 'unsupported', false])
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
  })

  test('enforces timeout across auth & body-read stages, shrinks HTML/oversized error excerpts, and keeps dynamic providers read-only', async (t) => {
    const stash = new SecretStash()
    const baseModel = makeTestModel('dyn-test', 'dyn-1', { name: 'Dynamic 1', baseUrl: 'https://api.example.com/v1', contextWindow: 4096, maxTokens: 1024 })
    const unused = (() => { throw new Error('unused') }) as never
    const makeDynProvider = (id: string, extra: Partial<Provider>): Provider => ({
      id, name: id, auth: { apiKey: { name: 'Key', resolve: async () => ({ auth: { apiKey: 'dyn-key' }, source: 'fixture' }) } },
      getModels: () => [], stream: unused, streamSimple: unused, ...extra,
    })

    const slowAuthModels = createModels()
    slowAuthModels.setProvider(makeDynProvider('slow-auth', { baseUrl: 'https://api.example.com/v1', auth: { apiKey: { name: 'Key', resolve: async () => new Promise(() => {}) } }, getModels: () => [{ ...baseModel, provider: 'slow-auth' }] }))
    const authRes = await probeProviderConnection({ providerId: 'slow-auth', models: slowAuthModels, stash, timeoutMs: 25 })
    assert.deepEqual([authRes.ok, authRes.status, authRes.reachable, authRes.authenticated], [false, 'unreachable', false, null])

    const stallCfg: ProviderConfig = { id: 'gw-stall', protocol: 'openai', baseUrl: 'https://stall.example.com/v1', models: ['m1'], enabled: true }
    const gwModels = buildModels({ providers: [stallCfg], apiKeys: () => ({ 'gw-stall': 'sk-stall-1234' }) })
    const probeStall = (fetchImpl: typeof fetch, timeoutMs?: number) =>
      probeProviderConnection({ providerId: 'gw-stall', models: gwModels, customConfig: stallCfg, stash, fetchImpl, ...(timeoutMs !== undefined ? { timeoutMs } : {}) })

    let cancelled = false
    const stalled = new ReadableStream<Uint8Array>({ cancel() { cancelled = true } })
    const bodyRes = await probeStall((async () => new Response(stalled, { headers: { 'content-type': 'application/json' } })) as typeof fetch, 25)
    assert.ok(cancelled && !stalled.locked)
    assert.deepEqual([bodyRes.ok, bodyRes.status, bodyRes.reachable, bodyRes.authenticated], [false, 'unreachable', false, null])
    const htmlRes = await probeStall((async () => new Response('<!doctype html><html><body><h1>Bad Gateway SecretTrace</h1></body></html>', { status: 502 })) as typeof fetch)
    assert.deepEqual([htmlRes.status, htmlRes.message], ['endpoint_error', 'HTTP 502'])
    const longRes = await probeStall((async () => new Response(JSON.stringify({ error: { message: 'x'.repeat(240), internalStack: 'trace-hidden' } }), { status: 500 })) as typeof fetch)
    assert.ok(longRes.status === 'endpoint_error' && !longRes.message.includes('trace-hidden') && longRes.message.length <= 140 && longRes.message.endsWith('…'))

    const modelsStore = createFileModelsStore(join(useTempDir(t, 'helmx-probe-dyn-'), 'models-cache.json'))
    let updateInvoked = false
    let cachedDynamic = [baseModel]
    const dynModels = createModels({ modelsStore })
    dynModels.setProvider(makeDynProvider('dyn-test', {
      getModels: () => cachedDynamic, getAllModels: () => cachedDynamic,
      refreshModels: async (ctx) => { await ctx.publish({ persist: { models: [{ ...baseModel, id: 'dyn-fresh', name: 'Fresh' }], checkedAt: Date.now() }, update: () => { updateInvoked = true; cachedDynamic = [] } }) },
    }))
    dynModels.setProvider(makeDynProvider('dyn-hang', { refreshModels: async () => new Promise(() => {}) }))
    dynModels.setProvider(makeDynProvider('dyn-401', { refreshModels: async () => { throw new Error('HTTP 401 Unauthorized') } }))

    const dynOk = await probeProviderConnection({ providerId: 'dyn-test', models: dynModels, isRuntimeProvider: true, stash })
    assert.deepEqual([dynOk.ok, dynOk.discoveredModels, updateInvoked, cachedDynamic[0]?.id, await modelsStore.read('dyn-test')], [true, ['dyn-fresh'], false, 'dyn-1', undefined])
    for (const [providerId, timeoutMs, expected] of [
      ['dyn-hang', 25, [false, 'unreachable', false, null]],
      ['dyn-401', undefined, [false, 'auth_failed', true, false]],
    ] as const) {
      const r = await probeProviderConnection({ providerId, models: dynModels, isRuntimeProvider: true, stash, ...(timeoutMs !== undefined ? { timeoutMs } : {}) })
      assert.deepEqual([r.ok, r.status, r.reachable, r.authenticated], [...expected])
    }
  })
})
