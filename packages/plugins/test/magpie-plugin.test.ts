import { atomicWriteFileSync } from '@helmx/env-io'
import { ResourceAccessService } from '@helmx/platform'
import { createEnvFabric } from '@helmx/envfabric'
import { withLocalSkillHome } from '@helmx/envfabric/testing'
import { vi, test, beforeEach, afterEach } from 'vitest'
import assert from 'node:assert/strict'
import { pluginConfigProperties } from '@helmx/protocol'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createModels } from '@earendil-works/pi-ai/models'
import type { Provider } from '@earendil-works/pi-ai'
import { COMPOSER_STATUS_SLOT, HelmxError, MODEL_PROVIDER_DETAIL_SECTION_SLOT, redactJsonValue, type ConversationSummary } from '@helmx/protocol'
import { PluginHost, type PluginHostBackend, type PluginProviderPort } from '@helmx/kernel'
import { hostBackendStub } from '@helmx/kernel/testing'
import { compilePluginClientModule, createPluginBuildProvider } from '@helmx/plugin-build'
import { createMagpiePlugin, MAGPIE_SKILL_ID } from '../src/magpie.js'
import { quotaRows } from '../src/magpie/quota.js'
import { MAGPIE_PLUGIN_ID, MAGPIE_PROVIDER_ID, DEFAULT_MAGPIE_ROOT, DEFAULT_MAGPIE_TOKEN, type MagpieStatusDoc as StatusView } from '../src/magpie/contracts.js'
import { DEFAULT_CONTEXT_WINDOW, magpieApi, toPiModels, adaptiveThinking, thinkingLevelMap } from '../src/magpie/catalog.js'
import { normalizeRoot, isLoopback, isLoopbackConnectionError, resolveGateway } from '../src/magpie/gateway.js'
import { MemoryConfigStore, MemoryDocStore, createTempDir, deferred, makeConversationSummary, makeFauxProvider, waitFor as baseWaitFor } from './helpers/plugin-test-env.js'

const MAGPIE = MAGPIE_PLUGIN_ID
const CATALOG = {
  data: [
    { id: 'openai/gpt-5.2', display_name: 'GPT-5.2', native_endpoints: ['/v1/responses'], reasoning: true, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }], context_length: 400_000, max_output_tokens: 128_000 },
    { id: 'anthropic/claude-sonnet-4.6', display_name: 'Claude Sonnet 4.6', native_endpoints: ['/v1/messages'], reasoning: true, supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }, { effort: 'high' }], context_window: 200_000, max_output_tokens: 64_000 },
    { id: 'anthropic/claude-sonnet-4.5', native_endpoints: ['/v1/messages'], reasoning: true },
    { id: 'kimi/k2-chat', display_name: 'Kimi K2', native_endpoints: [], modalities: { input: ['text', 'image'] } },
    { id: 'group/relay', native_endpoints: [], owned_by: 'opencode-go' },
  ],
}
const QUOTAS = {
  data: [
    { provider: 'opencode-go', name: 'OpenCode Go', kind: 'subscription', plan: 'plus', user: 'user@example.com', windows: [{ name: '5h', remaining: 16, resetsAt: new Date(Date.now() + 3 * 3600_000).toISOString() }] },
    { provider: 'moonshot', name: 'Moonshot', windows: [{ name: 'daily', used: 40 }] },
  ],
}

interface FakeBackend { models?: unknown; quotas?: unknown; failModels?: string; failQuotas?: string; gateModels?: Promise<void>; gateQuotas?: Promise<void> }

function installFetchMock(backends: Map<string, FakeBackend>) {
  const calls: string[] = []
  const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : (input as URL).toString()
    calls.push(url)
    const parsed = new URL(url)
    const backend = backends.get(parsed.origin)
    if (!backend) throw new TypeError(`fetch failed: ${parsed.origin} unreachable`)
    if (parsed.pathname === '/v1/models') {
      if (backend.gateModels) await backend.gateModels
      if (backend.failModels) throw new Error(backend.failModels)
      return new Response(JSON.stringify(backend.models ?? { data: [] }), { status: 200 })
    }
    if (parsed.pathname === '/v1/magpie/quotas') {
      if (backend.gateQuotas) await backend.gateQuotas
      if (backend.failQuotas) throw new Error(backend.failQuotas)
      return new Response(JSON.stringify(backend.quotas ?? { data: [] }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  })
  return { calls, restore: () => mocked.mockRestore() }
}

class ModelsProviderPort implements PluginProviderPort {
  constructor(private readonly models: ReturnType<typeof createModels>) {}
  async register(provider: Provider): Promise<() => Promise<void>> {
    this.models.setProvider(provider)
    return async () => { this.models.deleteProvider(provider.id) }
  }
}

const makeConversation = (id: number, model = 'test/model'): ConversationSummary => makeConversationSummary({ id, profileId: 'default', model })
const makeHostApi = (overrides: Partial<PluginHostBackend> = {}): PluginHostBackend => ({
  ...hostBackendStub(),
  createConversation: async (init) => ({ ...makeConversation(42), title: init.title ?? 'new' }),
  listConversations: () => [makeConversation(1)], getConversation: (id) => makeConversation(id),
  updateConversation: async (id) => makeConversation(id), createAsk: async () => ({ id: 'ask-1', status: 'answered', answers: {} }),
  isClosing: () => false, execEnv: async () => { throw new HelmxError('unsupported', 'unused', 501) }, ...overrides,
})

interface TestEnv {
  models: ReturnType<typeof createModels>; calls: string[]
  backends: Map<string, FakeBackend>; refreshCalls: Array<{ providers?: string[]; allowNetwork?: boolean; force?: boolean }>
  host: PluginHost; config: MemoryConfigStore; docs: MemoryDocStore
}

async function withEnv(fn: (env: TestEnv) => Promise<void>, opts: { backendAtDefault?: FakeBackend; hostApi?: Partial<PluginHostBackend> } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-magpie-test-'))
  const models = createModels()
  const backends = new Map<string, FakeBackend>([[new URL(DEFAULT_MAGPIE_ROOT).origin, opts.backendAtDefault ?? { models: CATALOG, quotas: QUOTAS }]])
  const fetchMock = installFetchMock(backends)
  const config = new MemoryConfigStore(), docs = new MemoryDocStore()
  const refreshCalls: TestEnv['refreshCalls'] = []
  const hostRefreshModels = async (o?: { providers?: string[]; allowNetwork?: boolean; force?: boolean }) => {
    refreshCalls.push({ ...o })
    const result = await models.refresh({ allowNetwork: o?.allowNetwork ?? true, force: o?.force, providers: o?.providers ?? [MAGPIE_PROVIDER_ID] })
    const errors: Record<string, string> = {}
    for (const [id, err] of result.errors) errors[id] = err instanceof Error ? err.message : String(err)
    return { providers: o?.providers ?? [MAGPIE_PROVIDER_ID], aborted: result.aborted, errors, models: [], providerCatalog: [] }
  }
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir, docs, config, providers: new ModelsProviderPort(models),
    host: makeHostApi({ refreshModels: hostRefreshModels as never, isClosing: () => false, ...opts.hostApi }),
  })
  await host.register(createMagpiePlugin(), { enabled: false })
  const env: TestEnv = { models, backends, calls: fetchMock.calls, refreshCalls, host, config, docs }
  try { await fn(env) } finally {
    try { await host.dispose() } finally { fetchMock.restore(); rmSync(dataDir, { recursive: true, force: true }) }
  }
}

const waitFor = (p: () => boolean | Promise<boolean>, timeoutMs = 5_000) => baseWaitFor(p, { timeoutMs, message: 'waitFor timeout' })
const statusDoc = (env: TestEnv) => invokeMagpie<StatusView>(env, 'status')
const waitForStatus = (env: TestEnv, ready: (doc: StatusView) => boolean) => waitFor(async () => ready(await statusDoc(env)))
const invokeMagpie = <T = unknown>(env: TestEnv, action: string, input: Record<string, unknown> = {}) => env.host.invokeAction(MAGPIE, action, input) as Promise<T>
const expectErr = (fn: () => Promise<unknown>, code: string, status?: number) =>
  assert.rejects(fn, (err: unknown) => err instanceof HelmxError && err.code === code && (status === undefined || err.status === status))
const settleTurn = (env: TestEnv, id: number, model: string) =>
  env.host.runHook('turn_settled', { conversation: makeConversation(id, model), inputs: [], outcome: 'completed', settledAt: Date.now() })

test('Magpie 依网关读权交付状态与配额，管理权在网络返回和目录发布前复核', async t => {
  const dir = createTempDir(t, 'magpie-policy-')
  const scope = { provider: MAGPIE, kind: 'gateway', id: 'all' }
  const grant = (role: 'Viewer' | 'None' | 'Admin') => atomicWriteFileSync(join(dir, 'resource-access', 'policy.json'), JSON.stringify({
    version: 1, groups: [], subjects: [{ id: 'agent:1', groups: [], grants: [{ scope, role }] }],
  }))
  await withEnv(async env => {
    await env.host.enable(MAGPIE)
    await waitFor(async () => (await statusDoc(env)).quotas.length > 0)
    const call = (action: string, input = {}) => env.host.invokeAction(MAGPIE, action, input, { conversationId: 1 }, { surface: 'run_action' })
    const backend = env.backends.get(DEFAULT_MAGPIE_ROOT)!
    grant('None')
    const before = env.calls.length
    for (const action of ['status', 'quota', 'refresh']) await expectErr(() => call(action), 'resource_forbidden', 403)
    await settleTurn(env, 1, 'magpie/group/relay')
    assert.equal(env.calls.length, before)
    grant('Viewer')
    assert.match(JSON.stringify(await call('status')), /opencode-go/)
    assert.match(JSON.stringify(await call('quota')), /opencode-go/)
    await expectErr(() => call('refresh', { onlyIfChanged: true }), 'resource_forbidden', 403)
    grant('Admin')
    await call('refresh')
    const meta = env.host.getPublicDoc(MAGPIE, 'meta')
    assert.deepEqual(Object.keys(meta.value as object), ['rev'])
    for (const action of ['quota', 'refresh'] as const) {
      grant('Admin')
      const gate = deferred<void>()
      backend.models = { data: [{ id: 'new/hidden' }] }
      backend.quotas = { data: [] }
      backend[action === 'quota' ? 'gateQuotas' : 'gateModels'] = gate.promise
      const count = env.calls.length
      const pending = call(action)
      await waitFor(() => env.calls.length > count)
      grant(action === 'quota' ? 'None' : 'Viewer')
      gate.resolve()
      await expectErr(() => pending, 'resource_forbidden', 403)
      assert.deepEqual(env.host.getPublicDoc(MAGPIE, 'meta'), meta)
      assert.equal(env.models.getModel('magpie', 'new/hidden'), undefined)
    }
  }, { hostApi: { resourceAccess: new ResourceAccessService(dir) } })
})

let savedEnv: Array<[string, string | undefined]> = []
beforeEach(() => {
  savedEnv = ['MAGPIE_GW_URL', 'MAGPIE_ADDR'].map((k) => { const v = process.env[k]; delete process.env[k]; return [k, v] })
})
afterEach(() => { for (const [k, v] of savedEnv) if (v !== undefined) process.env[k] = v })

test('magpie1-5 & 26: catalog 协议分流、toPiModels 映射、thinkingLevelMap、adaptiveThinking 与 gateway 归一化/拒绝', () => {
  for (const [ep, exp] of [
    [['/v1/responses'], { api: 'openai-responses', endpoint: 'v1' }],
    [['/v1/messages'], { api: 'anthropic-messages', endpoint: 'root' }],
    [[], { api: 'openai-completions', endpoint: 'v1' }],
    [undefined, { api: 'openai-completions', endpoint: 'v1' }],
    [['/v1/messages', '/v1/responses'], { api: 'openai-responses', endpoint: 'v1' }],
  ] as const) assert.deepEqual(magpieApi(ep as string[] | undefined), exp)

  const root = 'http://127.0.0.1:3425'
  const byId = new Map(toPiModels(CATALOG.data as never, root).map((m) => [m.id, m]))
  const gpt = byId.get('openai/gpt-5.2')!
  assert.partialDeepStrictEqual(gpt, { api: 'openai-responses', baseUrl: `${root}/v1`, reasoning: true, helmxContextWindowKnown: true, contextWindow: 400_000 })
  assert.deepEqual(gpt.thinkingLevelMap, { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null })
  const s46 = byId.get('anthropic/claude-sonnet-4.6')!
  assert.deepEqual({ api: s46.api, baseUrl: s46.baseUrl, compat: s46.compat, known: s46.helmxContextWindowKnown }, { api: 'anthropic-messages', baseUrl: root, compat: { forceAdaptiveThinking: true }, known: true })
  assert.deepEqual(s46.thinkingLevelMap, { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null })
  assert.equal(byId.get('anthropic/claude-sonnet-4.5')!.compat, undefined)
  assert.deepEqual({ api: byId.get('kimi/k2-chat')!.api, input: byId.get('kimi/k2-chat')!.input, map: byId.get('kimi/k2-chat')!.thinkingLevelMap }, { api: 'openai-completions', input: ['text', 'image'], map: undefined })
  assert.equal(byId.get('group/relay')!.magpieOwnedBy, 'opencode-go')
  for (const id of ['anthropic/claude-sonnet-4.5', 'kimi/k2-chat', 'group/relay']) {
    assert.deepEqual({ known: byId.get(id)!.helmxContextWindowKnown, ctx: byId.get(id)!.contextWindow }, { known: false, ctx: DEFAULT_CONTEXT_WINDOW })
  }
  assert.equal(thinkingLevelMap([], false), undefined)
  assert.equal(thinkingLevelMap(['none', 'high'], true)!.off, 'none')
  assert.equal('off' in thinkingLevelMap(['high'], true)!, false)
  for (const [id, exp] of [['claude-sonnet-4.6', true], ['anthropic/claude-opus-4.6-x', true], ['claude-opus-5-5', true], ['claude-sonnet-4.5', false], ['gpt-5.2', false]] as const) {
    assert.equal(adaptiveThinking(id), exp)
  }

  assert.deepEqual(resolveGateway({}, {}), { root: DEFAULT_MAGPIE_ROOT, token: DEFAULT_MAGPIE_TOKEN, configuredRoot: false, local: true })
  assert.equal(resolveGateway({ gatewayUrl: 'http://127.0.0.1:3425' }, {}).configuredRoot, true)
  assert.deepEqual(resolveGateway({ apiKey: 'sk-remote' }, {}), { root: DEFAULT_MAGPIE_ROOT, token: 'sk-remote', configuredRoot: true, local: true })
  assert.deepEqual(resolveGateway({}, { MAGPIE_GW_URL: 'http://10.0.0.5:3425/' }), { root: 'http://10.0.0.5:3425', token: DEFAULT_MAGPIE_TOKEN, configuredRoot: true, local: false })
  assert.equal(resolveGateway({ gatewayUrl: 'http://192.168.1.9:3425' }, { MAGPIE_GW_URL: 'http://10.0.0.5:3425' }).root, 'http://192.168.1.9:3425')
  for (const [raw, exp] of [['http://h:1/v1/', 'http://h:1'], ['h:1', 'http://h:1'], ['[::1]:3425', 'http://[::1]:3425'], ['https://gw.example.com/proxy/v1/', 'https://gw.example.com/proxy']] as const) {
    assert.equal(normalizeRoot(raw), exp)
  }
  assert.deepEqual([isLoopback('http://localhost:3425'), isLoopback('http://127.0.0.1:3425'), isLoopback('http://10.0.0.5:3425')], [true, true, false])
  for (const bad of ['not a url', '::bad::', 'ftp://only', 'http://user:pass@127.0.0.1:3425', 'http://@127.0.0.1:3425', 'mailto:foo@bar.com', '///etc/passwd', 'http://///etc/passwd', 'http://127.0.0.1:3425?foo=bar', 'http://127.0.0.1:3425#frag', 'http://127.0.0.1:3425\\evil', 'http://127.0.0.1:3425\n/v1', 'http://127.0.0.1:3425\t/v1', 'http://']) {
    assert.equal(normalizeRoot(bad), undefined, bad)
    assert.throws(() => resolveGateway({ gatewayUrl: bad }, {}), (e: unknown) => e instanceof HelmxError && e.code === 'magpie_invalid_gateway_url' && e.status === 400)
  }
  for (const env of [{ MAGPIE_GW_URL: '::bad::' }, { MAGPIE_ADDR: 'ftp://only' }]) {
    assert.throws(() => resolveGateway({}, env), (e: unknown) => e instanceof HelmxError && e.code === 'magpie_invalid_gateway_url')
  }
})

test('magpie6-8 & 20-21: providers 端口生命周期、动作契约、auth/stream 冻结与缺端口 501', async () => {
  await withEnv(async (env) => {
    assert.equal(env.host.list().find((p) => p.id === MAGPIE)!.enabled, false)
    assert.equal(env.models.getProvider('magpie'), undefined)
    await env.host.enable(MAGPIE)
    const provider = env.models.getProvider('magpie')!
    await waitFor(async () => env.models.getModels('magpie').length === 5 && (await statusDoc(env)).reachable === true)
    assert.equal((await env.models.getAvailable('magpie')).length, 5)
    assert.equal(provider.baseUrl, `${DEFAULT_MAGPIE_ROOT}/v1`)
    await env.host.setConfig(MAGPIE, { gatewayUrl: 'http://127.0.0.1:9999' })
    assert.equal(provider.baseUrl, 'http://127.0.0.1:9999/v1')
    await env.host.setConfig(MAGPIE, { gatewayUrl: null })

    const acts = env.host.listActions().filter((a) => a.pluginId === MAGPIE)
    assert.deepEqual(acts.map((a) => a.id).sort(), ['quota', 'refresh', 'status'])
    for (const a of acts) assert.equal(a.exposeToPrompt, false)
    const ui = env.host.listUi().filter((u) => u.pluginId === MAGPIE)
    assert.deepEqual(ui.map((u) => u.surface).sort(), ['commandPalette', 'plugin.slot', 'plugin.slot'])
    assert.deepEqual(ui.filter((u) => u.surface === 'plugin.slot').map((u) => (u.spec as { target?: string })?.target).sort(), [COMPOSER_STATUS_SLOT, MODEL_PROVIDER_DETAIL_SECTION_SLOT].sort())
    assert.equal(env.calls.some((c) => c.includes('/v1/magpie/trace')), false)

    assert.throws(() => env.host.getPublicDoc(MAGPIE, 'status'), { code: 'plugin_doc_not_found' })
    const doc = await statusDoc(env)
    assert.partialDeepStrictEqual(doc, { modelCount: 5, summaryText: 'Magpie · 5 models', gatewayUrl: DEFAULT_MAGPIE_ROOT, configuredRoot: false })
    assert.equal(JSON.stringify(doc).includes(DEFAULT_MAGPIE_TOKEN), false)

    const st = await invokeMagpie<StatusView>(env, 'status')
    assert.ok(st.reachable && Array.isArray(st.quotas) && st.diagnostics.length === 0)
    assert.deepEqual(await invokeMagpie(env, 'refresh'), { refreshed: true, modelCount: 5, reachable: true })
    const quota = await invokeMagpie<{ quotas: Array<{ provider: string; remainingPercent: number }>; local: boolean }>(env, 'quota')
    assert.equal(quota.local, true)
    assert.deepEqual(quota.quotas.map((q) => [q.provider, q.remainingPercent]), [['opencode-go', 16], ['moonshot', 60]])
    assert.deepEqual((await invokeMagpie<{ quotas: Array<{ provider: string }> }>(env, 'quota', { model: 'magpie/group/relay' })).quotas.map((q) => q.provider), ['opencode-go'])

    const resolved = await provider.auth.apiKey!.resolve({ signal: new AbortController().signal } as never)
    assert.deepEqual({ key: resolved!.auth.apiKey, gw: resolved!.env?.MAGPIE_GW_URL, authGw: (await env.models.getAuth('magpie'))?.env?.MAGPIE_GW_URL }, { key: DEFAULT_MAGPIE_TOKEN, gw: DEFAULT_MAGPIE_ROOT, authGw: DEFAULT_MAGPIE_ROOT })
    const anthropicModel = env.models.getModel('magpie', 'anthropic/claude-sonnet-4.6')!
    assert.deepEqual([anthropicModel.baseUrl, env.models.getModel('magpie', 'openai/gpt-5.2')!.baseUrl], [DEFAULT_MAGPIE_ROOT, `${DEFAULT_MAGPIE_ROOT}/v1`])
    const events: string[] = []
    for await (const ev of provider.streamSimple(anthropicModel, { messages: [] } as never)) { events.push((ev as { type: string }).type); if (events.length > 3) break }
    assert.ok(events.length >= 1)

    await env.host.disable(MAGPIE)
    assert.equal(env.models.getProvider('magpie'), undefined)
    assert.deepEqual(env.host.listActions().filter((a) => a.pluginId === MAGPIE), [])
    assert.throws(() => env.host.getPublicDoc(MAGPIE, 'status'), (e: unknown) => e instanceof HelmxError && e.code === 'plugin_doc_not_found')
  })

  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-magpie-noport-'))
  const fetchMock = installFetchMock(new Map())
  try {
    const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: makeHostApi({ refreshModels: (async () => ({ providers: [], aborted: false, errors: {}, models: [], providerCatalog: [] })) as never }), docs: new MemoryDocStore(), config: new MemoryConfigStore() })
    await host.register(createMagpiePlugin(), { enabled: false })
    await expectErr(() => host.enable(MAGPIE), 'provider_port_unavailable', 501)
    assert.equal(host.list().find((p) => p.id === MAGPIE)!.enabled, false)
    await host.dispose()
  } finally { fetchMock.restore(); rmSync(dataDir, { recursive: true, force: true }) }
})

test('magpie9-14: 故障诚实性、未配置 loopback 静默空闲、onCatalogChange、缓存网关隔离与在途切 root 不发布', async () => {
  await withEnv(async (env) => {
    await env.config.set(MAGPIE, { gatewayUrl: 'http://10.255.255.1:3425' })
    await env.host.enable(MAGPIE)
    await waitForStatus(env, doc => !doc.reachable && doc.lastError !== undefined)
    assert.partialDeepStrictEqual(await statusDoc(env), { configuredRoot: true, gatewayUrl: 'http://10.255.255.1:3425' })
    await expectErr(() => invokeMagpie(env, 'refresh'), 'magpie_gateway_unreachable', 502)
    await expectErr(() => invokeMagpie(env, 'quota'), 'magpie_gateway_unreachable')
  })

  await withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => env.calls.some((u) => u.endsWith('/v1/models')))
    await new Promise((r) => setTimeout(r, 20))
    assert.equal((await env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })).errors.size, 0)
    const { reachable, lastError, summaryText } = await statusDoc(env)
    assert.deepEqual({ reachable, lastError, summaryText }, { reachable: false, lastError: undefined, summaryText: 'Magpie · not connected' })
    await expectErr(() => invokeMagpie(env, 'refresh'), 'magpie_gateway_unreachable', 502)
    assert.match((await statusDoc(env)).lastError ?? '', /ECONNREFUSED/)
    assert.equal((await env.models.refresh({ providers: ['magpie'], allowNetwork: false })).errors.size, 0)
    assert.equal(env.models.getModels('magpie').length, 0)
    assert.equal(isLoopbackConnectionError(new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) })), true)
    assert.equal(isLoopbackConnectionError(new TypeError('fetch failed')), true)
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT']) {
      assert.equal(isLoopbackConnectionError(new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) })), false)
    }
    assert.equal(isLoopbackConnectionError(new Error('http://127.0.0.1:3425/v1/models answered 503')), false)
  }, { backendAtDefault: { failModels: 'connect ECONNREFUSED 127.0.0.1:3425' } })

  const backend: FakeBackend = { models: CATALOG, quotas: QUOTAS }
  await withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitForStatus(env, doc => doc.reachable && doc.modelCount === 5)
    assert.equal((await env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })).errors.size, 0)
    assert.ok((await statusDoc(env)).lastRefreshedAt !== undefined)

    backend.failModels = 'gateway exploded'
    assert.equal((await env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })).errors.size, 1)
    await waitFor(async () => (await statusDoc(env)).reachable === false)
    assert.match((await statusDoc(env)).lastError!, /exploded/)
    assert.partialDeepStrictEqual(await statusDoc(env), { modelCount: 5, summaryText: 'Magpie · not connected' })
    await expectErr(() => invokeMagpie(env, 'refresh'), 'magpie_gateway_unreachable')

    backend.failModels = undefined
    await env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })
    await waitForStatus(env, doc => doc.reachable && doc.lastError === undefined)

    await env.host.setConfig(MAGPIE, { gatewayUrl: 'http://10.255.255.1:3425' })
    assert.equal((await env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })).errors.size, 1)
    assert.equal(env.models.getModels('magpie').length, 0)
    await expectErr(() => invokeMagpie(env, 'refresh'), 'magpie_gateway_unreachable')
    await env.host.setConfig(MAGPIE, { gatewayUrl: null })
    await env.models.refresh({ providers: ['magpie'], allowNetwork: false })
    assert.equal(env.models.getModels('magpie').length, 5)

    let releaseGate!: () => void
    backend.gateModels = new Promise<void>((r) => { releaseGate = r })
    env.calls.length = 0
    const pending = env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })
    await waitFor(() => env.calls.some((c) => c.includes('/v1/models') && c.includes(DEFAULT_MAGPIE_ROOT)))
    await env.host.setConfig(MAGPIE, { gatewayUrl: 'http://10.255.255.1:3425' })
    releaseGate()
    const res = await pending
    assert.equal(res.errors.size, 1)
    assert.match(res.errors.get('magpie')?.message ?? '', /网关配置已变化/)
    assert.equal(env.models.getModels('magpie').length, 0)
    const st = await invokeMagpie<StatusView>(env, 'status')
    assert.partialDeepStrictEqual(st, { gatewayUrl: 'http://10.255.255.1:3425', modelCount: 0, reachable: false })
  }, { backendAtDefault: backend })
})

test('按模型查询串联网关的额度时，选最具体的供应商路径', async () => {
  const gatewayUrl = 'https://remote.example.com'
  const backend: FakeBackend = {
    models: { data: [
      { id: 'office/home/codex/gpt-6', owned_by: 'office' },
      { id: 'office/home/claude/sonnet', owned_by: 'office' },
      { id: 'codex/gpt-6', owned_by: 'codex' },
    ] },
    quotas: { data: ['office', 'office/home', 'office/home/codex', 'office/home/claude-other', 'codex'].map((provider) => ({
      provider, windows: [{ name: '7 days', remaining: 64 }],
    })) },
  }
  await withEnv(async (env) => {
    env.backends.set(gatewayUrl, backend)
    await env.host.setConfig(MAGPIE, { gatewayUrl, apiKey: 'remote-key' })
    await env.host.enable(MAGPIE)
    await waitFor(async () => (await statusDoc(env)).reachable)

    const quota = (model: string) => invokeMagpie<{ quotas: Array<{ provider: string }>; local: boolean }>(env, 'quota', { model })
    const expected = [
      ['magpie/office/home/codex/gpt-6', 'office/home/codex'],
      ['office/home/claude/sonnet', 'office/home'],
      ['codex/gpt-6', 'codex'],
    ] as const
    for (const [model, provider] of expected) {
      const result = await quota(model)
      assert.equal(result.local, false)
      assert.deepEqual(result.quotas.map((q) => q.provider), [provider])
    }
    assert.equal((await statusDoc(env)).quotas.length, 5)
  })
})

test('按模型查询区分串联路由组成员、网关额度和未知归属', async () => {
  const backend: FakeBackend = {
    models: { data: [
      { id: 'm/auto/gpt-6.2-sol', owned_by: 'm' },
      { id: 'm/group/fast', owned_by: 'm', magpie_cards: ['m/codex', 'office/claude'] },
      { id: 'm/home/group/fast', owned_by: 'm' },
      { id: 'm/other/group/fast', owned_by: 'm' },
      { id: 'm/gemini/pro', owned_by: 'm' },
      { id: 'm/group/empty', owned_by: 'm', magpie_cards: [] },
      { id: 'group/unknown', owned_by: 'group' },
    ] },
    quotas: { data: ['workbuddy', 'm/codex', 'm/codex', 'm/claude', 'm/home/codex', 'm/home2/gemini', 'm2/codex', 'office/claude', 'm/~keys'].map((provider) => ({
      provider, windows: [{ name: '7 days', remaining: 99 }],
    })) },
  }
  await withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(async () => (await statusDoc(env)).reachable)

    const expected = [
      ['magpie/m/auto/gpt-6.2-sol', 'gateway', ['m/codex', 'm/codex', 'm/claude', 'm/home/codex', 'm/home2/gemini'], 'm'],
      ['m/group/fast', 'provider', ['m/codex', 'm/codex', 'office/claude']],
      ['m/home/group/fast', 'gateway', ['m/home/codex'], 'm/home'],
      ['m/other/group/fast', 'unknown', []],
      ['m/gemini/pro', 'unknown', []],
      ['m/group/empty', 'unknown', []],
      ['group/unknown', 'unknown', []],
    ] as const
    const quota = (model?: string) => invokeMagpie<{ scope?: string; gateway?: string; quotas: Array<{ provider: string }> }>(env, 'quota', model ? { model } : {})
    for (const [model, scope, providers, gateway] of expected) {
      const result = await quota(model)
      assert.equal(result.scope, scope, model)
      assert.deepEqual(result.quotas.map((q) => q.provider), providers, model)
      assert.equal(result.gateway, gateway, model)
    }
    assert.ok((await quota()).quotas.some((q) => q.provider === 'm/~keys'))

    const models = backend.models as { data: Array<Record<string, unknown>> }
    models.data = models.data.map((model) => model.id === 'm/group/fast' ? { ...model, magpie_cards: ['m/claude'] } : model)
    await invokeMagpie(env, 'refresh', { onlyIfChanged: true })
    assert.deepEqual((await quota('m/group/fast')).quotas.map((q) => q.provider), ['m/claude'])
  }, { backendAtDefault: backend })
})

test('magpie17-19 & 23: turn_settled 仅刷 magpie/、配额失败 diagnostics、UI spec 无 Emoji、client 编译与 quotaRows 边界', async () => {
  const backend: FakeBackend = { models: CATALOG, quotas: QUOTAS }
  await withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitForStatus(env, doc => doc.reachable && doc.quotas.length > 0)
    const qBefore = env.calls.filter((c) => c.includes('quotas')).length
    await settleTurn(env, 1, 'anthropic/claude-sonnet-4.6')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(env.calls.filter((c) => c.includes('quotas')).length, qBefore)
    const t0 = Date.now()
    await settleTurn(env, 2, 'magpie/anthropic/claude-sonnet-4.6')
    assert.ok(Date.now() - t0 < 500)
    await waitFor(() => env.calls.filter((c) => c.includes('quotas')).length > qBefore)
    assert.match(env.calls.filter((c) => c.includes('quotas')).at(-1)!, /kept=1/)
    assert.equal(env.calls.some((c) => c.includes('/v1/magpie/trace')), false)
    backend.failQuotas = 'quota endpoint exploded'
    await settleTurn(env, 1, 'magpie/group/relay')
    await waitFor(async () => (await statusDoc(env)).diagnostics.length > 0)
    assert.deepEqual((await statusDoc(env)).quotas, [])
    assert.ok((await statusDoc(env)).diagnostics.some((d) => d.includes('quotas unavailable') && d.includes('exploded')))

    const ui = env.host.listUi().filter((u) => u.pluginId === MAGPIE)
    for (const item of ui) assert.equal(/\p{Extended_Pictographic}/u.test(JSON.stringify(item.spec)), false)
    assert.equal(ui.some((u) => u.surface === 'composer.pill'), false)
    // Gateway status / quotas live once, in the Models provider drawer (`MODEL_PROVIDER_DETAIL_SECTION_SLOT`);
    // the former plugin-drawer `magpie-panel` settings panel rendered the very same component and is gone.
    assert.equal(ui.some((u) => u.surface === 'settings.panel'), false)
    const section = ui.find((u) => u.surface === 'plugin.slot' && (u.spec as { target?: string }).target === MODEL_PROVIDER_DETAIL_SECTION_SLOT)!.spec as { target: unknown; client?: unknown }
    assert.deepEqual({ target: section.target, client: section.client }, { target: 'builtin:model/provider-detail-section', client: { module: 'settings.tsx', export: 'MagpieProviderDetailSection' } })
    const cmd = ui.find((u) => u.surface === 'commandPalette')!.spec as { title: unknown; actionId: string }
    assert.deepEqual({ title: cmd.title, actionId: cmd.actionId }, { title: { en: 'Refresh the Magpie model catalog', 'zh-CN': '刷新 Magpie 模型目录' }, actionId: 'refresh' })
  }, { backendAtDefault: backend })

  const clientRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'magpie', 'client')
  const cacheDir = mkdtempSync(join(tmpdir(), 'helmx-magpie-client-'))
  try {
    for (const entry of ['composer-quota.tsx', 'settings.tsx']) {
      const { code } = await compilePluginClientModule(MAGPIE, clientRoot, entry, cacheDir)
      assert.ok(code.length > 0 && !/\p{Extended_Pictographic}/u.test(code))
    }
  } finally { rmSync(cacheDir, { recursive: true, force: true }) }

  const rows = quotaRows([
    {
      provider: 'antigravity-bridge', alias: 'halt', user: 'halt@example.com', last: true, lastServedAt: '2026-11-21T11:59:00Z', readAt: '2026-11-21T11:58:00Z',
      windows: [
        { name: 'Gemini · 5 hours', pool: 'Gemini', remaining: 96, resetsAt: '2026-11-21T14:00:00Z', display: '4% used' },
        { name: 'Unlimited tier', unlimited: true, used: 0 },
        { name: 'Text reading', text: true, used: 0, display: '0 / 6900' },
        { name: 'Wallet', balance: 12.5, unit: 'USD', used: 0 },
      ],
    },
    { provider: 'ai-studio', user: 'key-1', error: 'external service exposes no quota API', windows: [] },
    { provider: 'openrouter', kind: 'balance', user: 'key-2', balance: '$8.40', windows: [] },
    { provider: 'newapi', user: 'key-3', balance: '$15.00', windows: [] },
    { provider: 'numeric-wallet', balance: 42.5 },
    { provider: 'plain-empty', windows: [] },
  ], Date.parse('2026-11-21T12:00:00Z'))
  assert.doesNotThrow(() => redactJsonValue(rows, (s) => s))
  assert.equal(rows.length, 9)
  assert.partialDeepStrictEqual(rows[0], { account: 'halt', pool: 'Gemini', last: true, resetText: '2h', remainingPercent: 96, displayText: '4% used', readAt: '2026-11-21T11:58:00Z' })
  assert.deepEqual(
    rows.slice(1).map((r) => [r.remainingPercent, r.displayText ?? r.error ?? null, r.windowLabel ?? null, r.unlimited ?? false]),
    [[-1, '∞', 'Unlimited tier', true], [-1, '0 / 6900', 'Text reading', false], [-1, '$12.50', 'Wallet', false], [-1, 'external service exposes no quota API', 'error: external service exposes no quota API', false], [-1, '$8.40', 'Balance', false], [-1, '$15.00', 'Balance', false], [-1, '42.5', 'Balance', false], [-1, null, null, false]],
  )
  assert.equal(Object.values(rows[6]!).includes(undefined), false)
  assert.equal('windowLabel' in rows[8]!, false)
})

test.each(['resolve', 'reject'] as const)('magpie22: stop() 取消启动后台刷新任务（%s 路径）不写 status doc', async (mode) => {
  const refreshGate = deferred<{ providers: string[]; aborted: boolean; errors: Record<string, string>; models: never[]; providerCatalog: never[] }>()
  const entered = deferred<void>()
  await withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await entered.promise
    const writesAtStop = env.docs.writes.length, fetchAtStop = env.calls.length
    await env.host.dispose()
    if (mode === 'resolve') refreshGate.resolve({ providers: [MAGPIE_PROVIDER_ID], aborted: false, errors: {}, models: [], providerCatalog: [] })
    else refreshGate.reject(new Error('late refresh rejection'))
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(env.docs.writes.length, writesAtStop)
    if (mode === 'resolve') assert.equal(env.calls.length, fetchAtStop)
  }, { hostApi: { refreshModels: (async () => { entered.resolve(); return refreshGate.promise }) as never } })
})

test('magpie24-25 & 27: modelOwners、onlyIfChanged 热更新/单请求、resetText 去抖、脱敏、auto-refresh 与在途切网关 409', async () => {
  const secretToken = 'sk-magpie-err-secret-777'
  const backend: FakeBackend = {
    models: { data: [{ id: 'auto/gemini-4-carbon', native_endpoints: ['/v1/messages'], owned_by: 'antigravity-bridge' }, { id: 'group/relay', native_endpoints: [], owned_by: 'opencode-go' }, { id: 'zhipu/glm-5.3', native_endpoints: [] }] },
    quotas: { data: [{ provider: 'opencode-go', user: 'u1', windows: [{ label: '5h', remaining_percent: 80, reset_at: Math.floor((Date.now() + 7200_000) / 1000) }] }] },
  }
  let hostRefreshCount = 0
  await withEnv(async (env) => {
    const origRefresh = env.models.refresh.bind(env.models)
    const spy = vi.spyOn(env.models, 'refresh').mockImplementation(async (o) => { hostRefreshCount += 1; return origRefresh(o) })
    try {
      await env.host.enable(MAGPIE)
      await waitForStatus(env, doc => doc.reachable && doc.quotas.length === 1)
      assert.deepEqual((await statusDoc(env)).modelOwners, { 'auto/gemini-4-carbon': 'antigravity-bridge', 'group/relay': 'opencode-go', 'zhipu/glm-5.3': 'zhipu' })
      assert.equal((await statusDoc(env)).quotasRefreshedAt, undefined)

      const before = hostRefreshCount
      assert.deepEqual(await invokeMagpie(env, 'refresh', { onlyIfChanged: true }), { refreshed: true, modelCount: 3, reachable: true })
      assert.equal(hostRefreshCount, before)
      assert.equal(typeof (await statusDoc(env)).quotasRefreshedAt, 'number')
      assert.equal(env.calls.filter((c) => c.includes('/v1/magpie/quotas')).at(-1)!.includes('kept=1'), false)

      env.calls.length = 0
      backend.models = { data: [...(backend.models as { data: unknown[] }).data, { id: 'auto/gpt-6.2-sol', native_endpoints: ['/v1/responses'], owned_by: 'newapi' }] }
      assert.equal((await invokeMagpie<{ modelCount: number }>(env, 'refresh', { onlyIfChanged: true })).modelCount, 4)
      assert.equal(env.calls.filter((u) => u.includes('/v1/models')).length, 1)
      assert.equal(hostRefreshCount, before + 1)
      assert.equal((await statusDoc(env)).modelOwners['auto/gpt-6.2-sol'], 'newapi')

      const beforeQuota = env.host.getPublicDoc(MAGPIE, 'meta')
      backend.quotas = { data: [{ provider: 'opencode-go', user: 'u1', windows: [{ label: '5h', remaining_percent: 80, reset_at: Math.floor((Date.now() + 3600_000) / 1000) }] }] }
      env.calls.length = 0
      await settleTurn(env, 1, 'magpie/group/relay')
      await waitFor(() => env.calls.some((u) => u.includes('/v1/magpie/quotas')))
      await new Promise((r) => setTimeout(r, 30))
      assert.deepEqual(env.host.getPublicDoc(MAGPIE, 'meta'), beforeQuota)

      backend.failQuotas = `upstream rejected key ${secretToken}`
      await expectErr(() => invokeMagpie(env, 'quota'), 'magpie_gateway_unreachable', 502)
      const failed = await statusDoc(env)
      assert.ok(failed.quotas.length > 0 && !JSON.stringify(failed).includes(secretToken) && /\[REDACTED\]/.test(failed.quotasError ?? ''))
      backend.failQuotas = undefined
      await invokeMagpie(env, 'quota')
      assert.equal((await statusDoc(env)).quotasError, undefined)

      const fields = pluginConfigProperties(env.host.getConfigSchema(MAGPIE))
      assert.partialDeepStrictEqual(fields?.showQuotaStatus, { type: 'boolean', default: true })
      assert.partialDeepStrictEqual(fields?.refreshIntervalSec, { type: 'integer', default: 5, minimum: 0, maximum: 3600 })

      const { createMagpieAutoRefreshCoordinator } = await import('../src/magpie/client/auto-refresh.js')
      const added: Array<() => void> = [], removed: Array<() => void> = []
      const coord = createMagpieAutoRefreshCoordinator({ visibilityState: 'visible', addEventListener: (_e, fn) => added.push(fn), removeEventListener: (_e, fn) => removed.push(fn) })
      try {
        const release = coord.subscribe({ intervalMs: 60_000, run: async () => {} })
        release()
        assert.ok(added.length === 1 && removed.length === 1 && added[0] === removed[0])
      } finally { coord.dispose() }
    } finally { spy.mockRestore() }
  }, { backendAtDefault: backend, hostApi: { redact: (t: string) => t.replaceAll(secretToken, '[REDACTED]') } })

  const backendA: FakeBackend = { models: CATALOG, quotas: QUOTAS }, backendB: FakeBackend = { models: { data: [] }, quotas: { data: [] } }
  const ROOT_B = 'http://127.0.0.1:4425', ROOT_C = 'http://127.0.0.1:4426'
  await withEnv(async (env) => {
    env.backends.set(ROOT_B, backendB)
    env.backends.set(ROOT_C, { models: { data: CATALOG.data.slice(0, 1) }, quotas: { data: [] } })
    await env.host.enable(MAGPIE)
    await waitForStatus(env, doc => doc.reachable && doc.modelCount === 5)
    for (const [src, srcRoot, nextRoot, input] of [[backendA, DEFAULT_MAGPIE_ROOT, ROOT_B, { onlyIfChanged: true }], [backendB, ROOT_B, ROOT_C, {}]] as const) {
      if (srcRoot === ROOT_B) {
        const n = env.refreshCalls.length
        assert.deepEqual(await invokeMagpie(env, 'refresh', { onlyIfChanged: true }), { refreshed: true, modelCount: 0, reachable: true })
        assert.equal(env.refreshCalls.length, n + 1)
      }
      let releaseGate!: () => void
      src.gateModels = new Promise<void>((r) => { releaseGate = r })
      env.calls.length = 0
      const pending = invokeMagpie(env, 'refresh', input)
      await waitFor(() => env.calls.some((c) => c.includes('/v1/models') && c.includes(srcRoot)))
      await env.host.setConfig(MAGPIE, { gatewayUrl: nextRoot })
      releaseGate()
      await expectErr(() => pending, 'magpie_gateway_changed', 409)
      assert.equal(env.calls.some((c) => c.includes('/v1/magpie/quotas') && c.includes(srcRoot)), false)
    }
  }, { backendAtDefault: backendA })
})

test('magpie28: 受管技能 magpie 启动自举、停用即时消失与重新启用恢复', async () => {
  const { createHelmx } = await import('../../hub/src/app.js')
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-magpie-skill-'))
  const fetchMock = installFetchMock(new Map([[new URL(DEFAULT_MAGPIE_ROOT).origin, { models: CATALOG, quotas: QUOTAS }]]))
  let app: Awaited<ReturnType<typeof createHelmx>> | undefined
  try {
    app = await createHelmx({
      buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, externalSkillRoots: [],
      execution: (ports) => withLocalSkillHome(createEnvFabric(ports), dataDir), model: 'faux/faux-1', providers: [makeFauxProvider().provider],
    })
    const { kernel } = app
    assert.equal((await kernel.skills.list()).find((s) => s.id === MAGPIE_SKILL_ID)?.managedByPlugin, MAGPIE)
    const md = await kernel.skills.readFile(MAGPIE_SKILL_ID)
    assert.ok(md.includes('managedByPlugin: builtin:magpie') && ['status', 'quota', 'refresh'].every((a) => md.includes(`builtin:magpie.${a}`)))
    const availIds = async () => (await kernel.scopedSkills.listAvailableForConversation('assistant', kernel.conversations.getConversation(1))).available.map((s) => s.id)
    assert.ok((await availIds()).includes(MAGPIE_SKILL_ID))
    assert.ok((await kernel.scopedSkills.loadSkillForConversation(1, { skillId: MAGPIE_SKILL_ID })).text.includes('# Magpie Dynamic Model Gateway'))
    await waitFor(() => kernel.plugins.activeTaskCount(MAGPIE) === 0)
    await kernel.plugins.disable(MAGPIE)
    assert.equal((await availIds()).includes(MAGPIE_SKILL_ID), false)
    await expectErr(() => kernel.scopedSkills.loadSkillForConversation(1, { skillId: MAGPIE_SKILL_ID }), 'skill_not_available', 403)
    await kernel.plugins.enable(MAGPIE)
    assert.ok((await availIds()).includes(MAGPIE_SKILL_ID))
  } finally { await app?.close().catch(() => {}); fetchMock.restore(); rmSync(dataDir, { recursive: true, force: true }) }
})
