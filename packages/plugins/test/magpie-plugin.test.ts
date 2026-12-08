/**
 * builtin:magpie 独立验收测试。
 *
 * 组合纪律：真实 PluginHost + 真实 providers 挂载端口（service.start 前
 * 注册 / stop 后注销，与 runtime 相同生命周期）+ 真实 pi-ai Models
 * （createModels）；零参工厂（无 DI 后门）：网络经 mock.method(globalThis,
 * 'fetch')（结束恢复），绝不触真实外网 / 真实 magpie。
 *
 * 诚实性重点用例：
 * - provider.refreshModels 网络失败一律 throw → models.refresh errors['magpie']
 *   显式可见（绝不静默 errors:{} 弹「刷新成功」）；
 * - 切换网关后旧 root 缓存绝不冒充新网关目录（servedByRoot 过滤 +
 *   sameGateway 发布守卫：fetch 期间切 root 的挂起结果不发布）；
 * - auth.resolve 冻结 root+token 同一快照（env 携带 MAGPIE_GW_URL）；
 * - reachable:false 时 modelCount 保留缓存计数但 summary 不称已连接；
 * - 配额读取失败不吞：diagnostics 明确记录不可用原因；
 * - turn_settled 只对 magpie/ 模型会话触发侧读，不阻塞结算。
 *
 * runner: tsx --test；每项显式 timeout: 60_000 防死锁；命令加总超时。
 */
import { vi, test, beforeEach, afterEach } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createModels } from '@earendil-works/pi-ai/models'
import type { Provider } from '@earendil-works/pi-ai'
import {
  COMPOSER_STATUS_SLOT,
  HelmxError,
  MODEL_PROVIDER_DETAIL_SECTION_SLOT,
  redactJsonValue,
  type ConversationSummary,
} from '@helmx/protocol'
import { quotaRows } from '../src/magpie/quota.js'
import {
  PluginHost,
  type PluginHostBackend,
  type PluginProviderPort,
} from '@helmx/kernel'
import { hostBackendStub } from '@helmx/kernel/testing'
import { createMagpiePlugin, MAGPIE_SKILL_ID } from '../src/magpie.js'
import { compilePluginClientModule, createPluginBuildProvider } from '@helmx/plugin-build'
import {
  MemoryConfigStore,
  MemoryDocStore,
  deferred,
  makeConversationSummary,
  makeFauxProvider,
  waitFor as baseWaitFor,
} from './helpers/plugin-test-env.js'
import {
  MAGPIE_PLUGIN_ID,
  MAGPIE_PROVIDER_ID,
  DEFAULT_MAGPIE_ROOT,
  DEFAULT_MAGPIE_TOKEN,
} from '../src/magpie/contracts.js'
import {
  DEFAULT_CONTEXT_WINDOW,
  magpieApi,
  toPiModels,
  adaptiveThinking,
  thinkingLevelMap,
} from '../src/magpie/catalog.js'
import { normalizeRoot, isLoopback, isLoopbackConnectionError, resolveGateway } from '../src/magpie/gateway.js'

const MAGPIE = MAGPIE_PLUGIN_ID

// ---------------------------------------------------------------------------
// 测试样本数据
// ---------------------------------------------------------------------------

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
    {
      provider: 'opencode-go', name: 'OpenCode Go', kind: 'subscription', plan: 'plus', user: 'user@example.com',
      windows: [{ name: '5h', remaining: 16, resetsAt: new Date(Date.now() + 3 * 3600_000).toISOString() }],
    },
    { provider: 'moonshot', name: 'Moonshot', windows: [{ name: 'daily', used: 40 }] },
  ],
}

// ---------------------------------------------------------------------------
// 受控网络（mock.method(globalThis,'fetch')，结束恢复）
// ---------------------------------------------------------------------------

interface FakeBackend {
  models?: unknown
  quotas?: unknown
  failModels?: string
  failQuotas?: string
  /** 挂起 models 请求（等待 gate 释放）：验证切 root 后旧结果不发布。 */
  gateModels?: Promise<void>
}

/** mock globalThis.fetch：按 origin 分发受控后端（未知 origin 显式 unreachable）。 */
function installFetchMock(backends: Map<string, FakeBackend>): { calls: string[]; restore(): void } {
  const calls: string[] = []
  const impl: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : (input as URL).toString()
    calls.push(url)
    const parsed = new URL(url)
    const backend = backends.get(parsed.origin)
    const path = parsed.pathname
    if (backend === undefined) throw new TypeError(`fetch failed: ${parsed.origin} unreachable`)
    if (path === '/v1/models') {
      if (backend.gateModels) await backend.gateModels
      if (backend.failModels) throw new Error(backend.failModels)
      return new Response(JSON.stringify(backend.models ?? { data: [] }), { status: 200 })
    }
    if (path === '/v1/magpie/quotas') {
      if (backend.failQuotas) throw new Error(backend.failQuotas)
      return new Response(JSON.stringify(backend.quotas ?? { data: [] }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }
  const mocked = vi.spyOn(globalThis, 'fetch').mockImplementation(impl)
  return { calls, restore: () => mocked.mockRestore() }
}

// ---------------------------------------------------------------------------
// 测试基建：真实 providers 端口（挂载即 setProvider，卸载即 deleteProvider）
// ---------------------------------------------------------------------------

/** 真实端口实现：与 runtime 相同语义（register→unregister，禁止伪造）。 */
class ModelsProviderPort implements PluginProviderPort {
  constructor(private readonly models: ReturnType<typeof createModels>) {}
  async register(provider: Provider, _pluginId: string): Promise<() => Promise<void>> {
    this.models.setProvider(provider)
    return async () => {
      this.models.deleteProvider(provider.id)
    }
  }
}

const makeConversation = (id: number, model = 'test/model'): ConversationSummary =>
  makeConversationSummary({ id, profileId: 'default', model })

function makeHostApi(overrides: Partial<PluginHostBackend> = {}): PluginHostBackend {
  return {
    ...hostBackendStub(),
    createConversation: async (init) => ({ ...makeConversation(42), title: init.title ?? 'new' }),
    listConversations: () => [makeConversation(1)],
    getConversation: (id) => makeConversation(id),
    updateConversation: async (id) => makeConversation(id),
    createAsk: async () => ({ id: 'ask-1', status: 'answered', answers: {} }),
    isClosing: () => false,
    execEnv: async () => { throw new HelmxError('unsupported', '本 fixture 不执行节点命令', 501) },
    ...overrides,
  }
}

interface TestEnv {
  dataDir: string
  models: ReturnType<typeof createModels>
  fetchState: { calls: string[] }
  backends: Map<string, FakeBackend>
  refreshCalls: Array<{ providers?: string[]; allowNetwork?: boolean; force?: boolean }>
  host: PluginHost
  config: MemoryConfigStore
  docs: MemoryDocStore
  setRefreshError(error: string | undefined): void
  close(): Promise<void>
}

interface TestEnvInit extends Omit<TestEnv, 'close'> {
  close?(): Promise<void>
}

async function makeEnv(options: { backendAtDefault?: FakeBackend; hostApi?: Partial<PluginHostBackend> } = {}): Promise<TestEnv> {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-magpie-test-'))
  const models = createModels()
  const backends = new Map<string, FakeBackend>([
    [new URL(DEFAULT_MAGPIE_ROOT).origin, options.backendAtDefault ?? { models: CATALOG, quotas: QUOTAS }],
  ])
  const fetchMock = installFetchMock(backends)
  const config = new MemoryConfigStore()
  const docs = new MemoryDocStore()
  const refreshResult: { errors: Record<string, string> } = { errors: {} }
  const env: TestEnvInit = {
    dataDir,
    models,
    backends,
    fetchState: { calls: fetchMock.calls },
    refreshCalls: [],
    config,
    docs,
    setRefreshError(error) { refreshResult.errors = error === undefined ? {} : { magpie: error } },
    host: undefined as unknown as PluginHost,
  }
  const hostRefreshModels = async (opts?: { providers?: string[]; allowNetwork?: boolean; force?: boolean }) => {
    env.refreshCalls.push({ ...opts })
    if (Object.keys(refreshResult.errors).length > 0) {
      return { providers: opts?.providers ?? [], aborted: false, errors: { ...refreshResult.errors }, models: [], providerCatalog: [] }
    }
    const result = await models.refresh({
      allowNetwork: opts?.allowNetwork ?? true,
      force: opts?.force,
      providers: opts?.providers ?? [MAGPIE_PROVIDER_ID],
    })
    const errors: Record<string, string> = {}
    for (const [id, err] of result.errors) errors[id] = err instanceof Error ? err.message : String(err)
    return { providers: opts?.providers ?? [MAGPIE_PROVIDER_ID], aborted: result.aborted, errors, models: [], providerCatalog: [] }
  }
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: makeHostApi({ refreshModels: hostRefreshModels as never, isClosing: () => false, ...options.hostApi }),
    docs,
    config,
    providers: new ModelsProviderPort(models),
  })
  await host.register(createMagpiePlugin(), { enabled: false })
  env.host = host
  env.close = async () => {
    try { await host.dispose() } finally {
      fetchMock.restore()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
  return env as TestEnv
}

async function withEnv(
  fn: (env: TestEnv) => Promise<void>,
  options: { backendAtDefault?: FakeBackend; hostApi?: Partial<PluginHostBackend> } = {},
): Promise<void> {
  const env = await makeEnv(options)
  try { await fn(env) } finally { await env.close() }
}

const waitFor = (predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> =>
  baseWaitFor(predicate, { timeoutMs, message: 'waitFor 超时：条件在限定时间内未成立' })

interface StatusView {
  gatewayUrl: string; configuredRoot: boolean; local: boolean; reachable: boolean
  modelCount: number; summaryText: string; lastError?: string; lastRefreshedAt?: number
  quotasRefreshedAt?: number; quotasUpdatedAt?: number; quotasError?: string
  modelOwners: Record<string, string>
  quotas: Array<Record<string, unknown>>; diagnostics: string[]
}

const statusDoc = (env: TestEnv): StatusView => env.host.getPublicDoc(MAGPIE, 'status').value as StatusView
const invokeMagpie = <T = unknown>(env: TestEnv, action: string, input: Record<string, unknown> = {}) =>
  env.host.invokeAction(MAGPIE, action, input) as Promise<T>
const expectErr = (fn: () => Promise<unknown>, code: string, status?: number) =>
  assert.rejects(fn, (err: unknown) => err instanceof HelmxError && err.code === code && (status === undefined || err.status === status))
const settleTurn = (env: TestEnv, id: number, model: string) =>
  env.host.runHook('turn_settled', { conversation: makeConversation(id, model), inputs: [], outcome: 'completed', settledAt: Date.now() })

let savedEnv: Array<[string, string | undefined]> = []
beforeEach(() => {
  savedEnv = []
  for (const name of ['MAGPIE_GW_URL', 'MAGPIE_ADDR']) {
    savedEnv.push([name, process.env[name]])
    delete process.env[name]
  }
})
afterEach(() => {
  for (const [name, value] of savedEnv) if (value !== undefined) process.env[name] = value
})

// ---------------------------------------------------------------------------
// 1. catalog & gateway pure checks
// ---------------------------------------------------------------------------

test('magpie1-4: catalog 协议分流、toPiModels 完整映射、thinkingLevelMap 边界与 adaptiveThinking 版本判定', () => {
  for (const [endpoints, expected] of [
    [['/v1/responses'], { api: 'openai-responses', endpoint: 'v1' }],
    [['/v1/messages'], { api: 'anthropic-messages', endpoint: 'root' }],
    [[], { api: 'openai-completions', endpoint: 'v1' }],
    [undefined, { api: 'openai-completions', endpoint: 'v1' }],
    [['/v1/messages', '/v1/responses'], { api: 'openai-responses', endpoint: 'v1' }],
  ] as const) {
    assert.deepEqual(magpieApi(endpoints as string[] | undefined), expected)
  }

  const root = 'http://127.0.0.1:3425'
  const byId = new Map(toPiModels(CATALOG.data as never, root).map((m) => [m.id, m]))
  const gpt = byId.get('openai/gpt-5.2')!
  assert.deepEqual({ api: gpt.api, baseUrl: gpt.baseUrl, reasoning: gpt.reasoning, known: gpt.helmxContextWindowKnown, ctx: gpt.contextWindow }, {
    api: 'openai-responses', baseUrl: `${root}/v1`, reasoning: true, known: true, ctx: 400_000,
  })
  assert.deepEqual(gpt.thinkingLevelMap, { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null })

  const sonnet46 = byId.get('anthropic/claude-sonnet-4.6')!
  assert.deepEqual({ api: sonnet46.api, baseUrl: sonnet46.baseUrl, compat: sonnet46.compat, known: sonnet46.helmxContextWindowKnown }, {
    api: 'anthropic-messages', baseUrl: root, compat: { forceAdaptiveThinking: true }, known: true,
  })
  assert.deepEqual(sonnet46.thinkingLevelMap, { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null })
  assert.equal(byId.get('anthropic/claude-sonnet-4.5')!.compat, undefined)
  assert.deepEqual({ api: byId.get('kimi/k2-chat')!.api, input: byId.get('kimi/k2-chat')!.input, map: byId.get('kimi/k2-chat')!.thinkingLevelMap }, {
    api: 'openai-completions', input: ['text', 'image'], map: undefined,
  })
  assert.equal(byId.get('group/relay')!.magpieOwnedBy, 'opencode-go')
  for (const id of ['anthropic/claude-sonnet-4.5', 'kimi/k2-chat', 'group/relay']) {
    assert.deepEqual({ known: byId.get(id)!.helmxContextWindowKnown, ctx: byId.get(id)!.contextWindow }, { known: false, ctx: DEFAULT_CONTEXT_WINDOW })
  }

  assert.equal(thinkingLevelMap([], false), undefined)
  assert.equal(thinkingLevelMap(['none', 'high'], true)!.off, 'none')
  assert.equal('off' in thinkingLevelMap(['high'], true)!, false)
  for (const [id, expected] of [
    ['claude-sonnet-4.6', true], ['anthropic/claude-opus-4.6-x', true], ['claude-opus-5-5', true], ['claude-sonnet-4.5', false], ['gpt-5.2', false],
  ] as const) {
    assert.equal(adaptiveThinking(id), expected)
  }
})

test('magpie5 & 26: resolveGateway 优先级、归一化、isLoopback 与非法地址严格拒绝', () => {
  assert.deepEqual(resolveGateway({}, {}), { root: DEFAULT_MAGPIE_ROOT, token: DEFAULT_MAGPIE_TOKEN, configuredRoot: false, local: true })
  assert.equal(resolveGateway({ gatewayUrl: 'http://127.0.0.1:3425' }, {}).configuredRoot, true)
  const keyOnly = resolveGateway({ apiKey: 'sk-remote' }, {})
  assert.deepEqual({ token: keyOnly.token, configuredRoot: keyOnly.configuredRoot }, { token: 'sk-remote', configuredRoot: true })
  const envOnly = resolveGateway({}, { MAGPIE_GW_URL: 'http://10.0.0.5:3425/' })
  assert.deepEqual({ root: envOnly.root, configuredRoot: envOnly.configuredRoot, local: envOnly.local }, { root: 'http://10.0.0.5:3425', configuredRoot: true, local: false })
  assert.equal(resolveGateway({ gatewayUrl: 'http://192.168.1.9:3425' }, { MAGPIE_GW_URL: 'http://10.0.0.5:3425' }).root, 'http://192.168.1.9:3425')

  assert.equal(normalizeRoot('http://h:1/v1/'), 'http://h:1')
  assert.equal(normalizeRoot('h:1'), 'http://h:1')
  assert.equal(normalizeRoot('[::1]:3425'), 'http://[::1]:3425')
  assert.equal(normalizeRoot('https://gw.example.com/proxy/v1/'), 'https://gw.example.com/proxy')
  assert.equal(isLoopback('http://localhost:3425'), true)
  assert.equal(isLoopback('http://127.0.0.1:3425'), true)
  assert.equal(isLoopback('http://10.0.0.5:3425'), false)

  const invalidUrls = [
    'not a url', '::bad::', 'ftp://only', 'http://user:pass@127.0.0.1:3425', 'http://@127.0.0.1:3425',
    'mailto:foo@bar.com', '///etc/passwd', 'http://///etc/passwd', 'http://127.0.0.1:3425?foo=bar',
    'http://127.0.0.1:3425#frag', 'http://127.0.0.1:3425\\evil', 'http://127.0.0.1:3425\n/v1',
    'http://127.0.0.1:3425\t/v1', 'http://',
  ]
  for (const bad of invalidUrls) {
    assert.equal(normalizeRoot(bad), undefined, `normalizeRoot 必须拒绝: ${JSON.stringify(bad)}`)
    assert.throws(
      () => resolveGateway({ gatewayUrl: bad }, {}),
      (err: unknown) => err instanceof HelmxError && err.code === 'magpie_invalid_gateway_url' && err.status === 400,
    )
  }
  assert.throws(() => resolveGateway({}, { MAGPIE_GW_URL: '::bad::' }), (e: unknown) => e instanceof HelmxError && e.code === 'magpie_invalid_gateway_url')
  assert.throws(() => resolveGateway({}, { MAGPIE_ADDR: 'ftp://only' }), (e: unknown) => e instanceof HelmxError && e.code === 'magpie_invalid_gateway_url')
})

// ---------------------------------------------------------------------------
// 2. 宿主生命周期、动作契约、诚实性与缓存隔离
// ---------------------------------------------------------------------------

test('magpie6: 启用经 providers 端口挂载并拉取目录；停用后注销；baseUrl getter 跟随配置', () =>
  withEnv(async (env) => {
    assert.equal(env.host.list().find((p) => p.id === MAGPIE)!.enabled, false)
    assert.equal(env.models.getProvider('magpie'), undefined)

    await env.host.enable(MAGPIE)
    const provider = env.models.getProvider('magpie')!
    assert.ok(provider)
    await waitFor(() => env.models.getModels('magpie').length > 0)
    assert.equal(env.models.getModels('magpie').length, 5)
    assert.equal((await env.models.getAvailable('magpie')).length, 5)

    assert.equal(provider.baseUrl, `${DEFAULT_MAGPIE_ROOT}/v1`)
    await env.host.setConfig(MAGPIE, { gatewayUrl: 'http://127.0.0.1:9999' })
    assert.equal(provider.baseUrl, 'http://127.0.0.1:9999/v1')
    await env.host.setConfig(MAGPIE, {})

    assert.deepEqual(env.host.listActions().filter((a) => a.pluginId === MAGPIE).map((a) => a.id).sort(), ['quota', 'refresh', 'status'])
    const uiItems = env.host.listUi().filter((u) => u.pluginId === MAGPIE)
    assert.deepEqual(uiItems.map((u) => u.surface).sort(), ['commandPalette', 'plugin.slot', 'plugin.slot', 'settings.panel'])
    assert.deepEqual(
      uiItems.filter((u) => u.surface === 'plugin.slot').map((u) => (u.spec as { target?: string })?.target).sort(),
      [COMPOSER_STATUS_SLOT, MODEL_PROVIDER_DETAIL_SECTION_SLOT].sort(),
    )

    await waitFor(() => statusDoc(env).reachable === true)
    const doc = statusDoc(env)
    assert.deepEqual({ modelCount: doc.modelCount, summaryText: doc.summaryText, gatewayUrl: doc.gatewayUrl, configuredRoot: doc.configuredRoot }, {
      modelCount: 5, summaryText: 'Magpie · 5 models', gatewayUrl: DEFAULT_MAGPIE_ROOT, configuredRoot: false,
    })
    assert.equal(JSON.stringify(doc).includes(DEFAULT_MAGPIE_TOKEN), false)

    await env.host.disable(MAGPIE)
    assert.equal(env.models.getProvider('magpie'), undefined)
    assert.deepEqual(env.host.listActions().filter((a) => a.pluginId === MAGPIE), [])
    assert.throws(() => env.host.getPublicDoc(MAGPIE, 'status'), (e: unknown) => e instanceof HelmxError && e.code === 'plugin_doc_not_found')
  }),
)

test('magpie7: 宿主缺 providers 端口时启用显式 501（不静默降级）', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-magpie-test-'))
  const fetchMock = installFetchMock(new Map())
  try {
    const host = new PluginHost({
      buildProvider: createPluginBuildProvider(),
      dataDir,
      host: makeHostApi({ refreshModels: (async () => ({ providers: [], aborted: false, errors: {}, models: [], providerCatalog: [] })) as never }),
      docs: new MemoryDocStore(),
      config: new MemoryConfigStore(),
    })
    await host.register(createMagpiePlugin(), { enabled: false })
    assert.equal(host.list().find((p) => p.id === MAGPIE)!.enabled, false)
    await expectErr(() => host.enable(MAGPIE), 'provider_port_unavailable', 501)
    assert.equal(host.list().find((p) => p.id === MAGPIE)!.enabled, false)
    await host.dispose()
  } finally {
    fetchMock.restore()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('magpie8: 动作契约——status / refresh / quota（不含路由追踪动作）', () =>
  withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => statusDoc(env).reachable === true)

    const magpieActions = env.host.listActions().filter((a) => a.pluginId === MAGPIE)
    assert.deepEqual(magpieActions.map((a) => a.id).sort(), ['quota', 'refresh', 'status'])
    for (const action of magpieActions) assert.equal(action.exposeToPrompt, false)
    assert.equal(env.fetchState.calls.some((c) => c.includes('/v1/magpie/trace')), false)

    const status = await invokeMagpie<StatusView>(env, 'status')
    assert.equal(status.reachable, true)
    assert.ok(Array.isArray(status.quotas))
    assert.deepEqual(status.diagnostics, [])
    assert.deepEqual(await invokeMagpie(env, 'refresh'), { refreshed: true, modelCount: 5, reachable: true })

    const quota = await invokeMagpie<{ quotas: Array<{ provider: string; remainingPercent: number }>; local: boolean }>(env, 'quota')
    assert.equal(quota.local, true)
    assert.deepEqual(quota.quotas.map((q) => [q.provider, q.remainingPercent]), [['opencode-go', 16], ['moonshot', 60]])
    const filtered = await invokeMagpie<{ quotas: Array<{ provider: string }> }>(env, 'quota', { model: 'magpie/group/relay' })
    assert.deepEqual(filtered.quotas.map((q) => q.provider), ['opencode-go'])
  }),
)

test('magpie9: 显式配置网关失败——refresh 动作显式抛错（不静默）', () =>
  withEnv(async (env) => {
    await env.config.set(MAGPIE, { gatewayUrl: 'http://10.255.255.1:3425' })
    await env.host.enable(MAGPIE)
    await waitFor(() => statusDoc(env).reachable === false && statusDoc(env).lastError !== undefined)
    const doc = statusDoc(env)
    assert.deepEqual({ configuredRoot: doc.configuredRoot, gatewayUrl: doc.gatewayUrl }, { configuredRoot: true, gatewayUrl: 'http://10.255.255.1:3425' })
    assert.ok(doc.lastError!.length > 0)
    await expectErr(() => invokeMagpie(env, 'refresh'), 'magpie_gateway_unreachable', 502)
    await expectErr(() => invokeMagpie(env, 'quota'), 'magpie_gateway_unreachable')
  }),
)

test('magpie10: 未配置默认 loopback 不可达静默空闲（无 errors[magpie] 噪音），显式 refresh 仍诚实 502；cache-only 永不失败', () =>
  withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => env.fetchState.calls.some((url) => url.endsWith('/v1/models')))
    await new Promise((resolve) => setTimeout(resolve, 20))

    assert.equal((await env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })).errors.size, 0)
    assert.deepEqual({ reachable: statusDoc(env).reachable, lastError: statusDoc(env).lastError, summaryText: statusDoc(env).summaryText }, {
      reachable: false, lastError: undefined, summaryText: 'Magpie · not connected',
    })

    await expectErr(() => invokeMagpie(env, 'refresh'), 'magpie_gateway_unreachable', 502)
    assert.match(statusDoc(env).lastError ?? '', /ECONNREFUSED/)

    assert.equal((await env.models.refresh({ providers: ['magpie'], allowNetwork: false })).errors.size, 0)
    assert.equal(env.models.getModels('magpie').length, 0)
    assert.equal(statusDoc(env).reachable, false)

    assert.equal(isLoopbackConnectionError(new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) })), true)
    assert.equal(isLoopbackConnectionError(new TypeError('fetch failed')), true)
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT'] as const) {
      assert.equal(isLoopbackConnectionError(new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) })), false)
    }
    assert.equal(isLoopbackConnectionError(new Error('http://127.0.0.1:3425/v1/models answered 503')), false)
  }, { backendAtDefault: { failModels: 'connect ECONNREFUSED 127.0.0.1:3425' } }),
)

test('magpie11: 通用 models.refresh 触发 status 更新（onCatalogChange 端口）', () =>
  withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => statusDoc(env).reachable === true && statusDoc(env).modelCount === 5)

    assert.equal((await env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })).errors.size, 0)
    assert.equal(statusDoc(env).reachable, true)
    assert.equal(statusDoc(env).modelCount, 5)
    assert.ok(statusDoc(env).lastRefreshedAt !== undefined)

    env.backends.get(new URL(DEFAULT_MAGPIE_ROOT).origin)!.failModels = 'gateway exploded'
    assert.equal((await env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })).errors.size, 1)
    await waitFor(() => statusDoc(env).reachable === false)
    assert.match(statusDoc(env).lastError!, /exploded/)
    assert.equal(statusDoc(env).modelCount, 5)

    env.backends.get(new URL(DEFAULT_MAGPIE_ROOT).origin)!.failModels = undefined
    await env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })
    await waitFor(() => statusDoc(env).reachable === true)
    assert.equal(statusDoc(env).lastError, undefined)
  }),
)

test('magpie12: 缓存与网关隔离——切 root 后旧缓存不冒充；挂起请求结果不发布', () =>
  withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => statusDoc(env).reachable === true && statusDoc(env).modelCount === 5)

    await env.host.setConfig(MAGPIE, { gatewayUrl: 'http://10.255.255.1:3425' })
    assert.equal((await env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })).errors.size, 1)
    assert.equal(env.models.getModels('magpie').length, 0)

    await expectErr(() => invokeMagpie(env, 'refresh'), 'magpie_gateway_unreachable')
    assert.deepEqual({ gatewayUrl: statusDoc(env).gatewayUrl, reachable: statusDoc(env).reachable, summaryText: statusDoc(env).summaryText }, {
      gatewayUrl: 'http://10.255.255.1:3425', reachable: false, summaryText: 'Magpie · not connected',
    })
    await env.host.setConfig(MAGPIE, {})
    await env.models.refresh({ providers: ['magpie'], allowNetwork: false })
    assert.equal(env.models.getModels('magpie').length, 5)
  }),
)

test('magpie13 & 14: fetch 期间切 root 不发布旧结果；可达后故障保持缓存计数但 reachable=false', async () => {
  let releaseGate: (() => void) | undefined
  const backend: FakeBackend = { models: CATALOG, quotas: QUOTAS }
  await withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => statusDoc(env).reachable === true && statusDoc(env).modelCount === 5)
    backend.gateModels = new Promise<void>((r) => { releaseGate = r })
    env.fetchState.calls.length = 0

    const pending = env.models.refresh({ providers: ['magpie'], allowNetwork: true, force: true })
    await waitFor(() => env.fetchState.calls.some((c) => c.includes('/v1/models') && c.includes(DEFAULT_MAGPIE_ROOT)))
    await env.host.setConfig(MAGPIE, { gatewayUrl: 'http://10.255.255.1:3425' })
    releaseGate!()
    const result = await pending
    assert.equal(result.errors.size, 1)
    assert.match(result.errors.get('magpie')?.message ?? '', /网关配置已变化/)
    assert.equal(env.models.getModels('magpie').length, 0)
    const status = await invokeMagpie<StatusView>(env, 'status')
    assert.deepEqual({ gatewayUrl: status.gatewayUrl, modelCount: status.modelCount, reachable: status.reachable }, {
      gatewayUrl: 'http://10.255.255.1:3425', modelCount: 0, reachable: false,
    })
  }, { backendAtDefault: backend })

  const backend2: FakeBackend = { models: CATALOG, quotas: QUOTAS }
  await withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => statusDoc(env).reachable === true && statusDoc(env).modelCount === 5)
    assert.ok(statusDoc(env).lastRefreshedAt !== undefined)
    backend2.failModels = 'gateway exploded'
    await expectErr(() => invokeMagpie(env, 'refresh'), 'magpie_gateway_unreachable')
    assert.deepEqual({ reachable: statusDoc(env).reachable, summaryText: statusDoc(env).summaryText, modelCount: statusDoc(env).modelCount }, {
      reachable: false, summaryText: 'Magpie · not connected', modelCount: 5,
    })
    assert.match(statusDoc(env).lastError!, /exploded/)
  }, { backendAtDefault: backend2 })
})

test('magpie17 & 18: turn_settled 只刷新 magpie/ 会话（kept=1 不阻塞）且配额失败记录 diagnostics', async () => {
  const backend: FakeBackend = { models: CATALOG, quotas: QUOTAS }
  await withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => statusDoc(env).reachable === true && statusDoc(env).quotas.length > 0)
    assert.deepEqual(statusDoc(env).diagnostics, [])
    const quotaCallsBefore = env.fetchState.calls.filter((c) => c.includes('quotas')).length

    await settleTurn(env, 1, 'anthropic/claude-sonnet-4.6')
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(env.fetchState.calls.filter((c) => c.includes('quotas')).length, quotaCallsBefore)

    const start = Date.now()
    await settleTurn(env, 2, 'magpie/anthropic/claude-sonnet-4.6')
    assert.ok(Date.now() - start < 500)
    await waitFor(() => env.fetchState.calls.filter((c) => c.includes('quotas')).length > quotaCallsBefore)
    assert.match(env.fetchState.calls.filter((c) => c.includes('quotas')).at(-1)!, /kept=1/)
    assert.equal(env.fetchState.calls.some((c) => c.includes('/v1/magpie/trace')), false)

    backend.failQuotas = 'quota endpoint exploded'
    await settleTurn(env, 1, 'magpie/group/relay')
    await waitFor(() => statusDoc(env).diagnostics.length > 0)
    assert.deepEqual(statusDoc(env).quotas, [])
    assert.ok(statusDoc(env).diagnostics.some((d) => d.includes('quotas unavailable') && d.includes('exploded')))
  }, { backendAtDefault: backend })
})

test('magpie19: UI spec 无 Emoji、scope 绑定 magpie、client 轨道组件导出真实可用', () =>
  withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => statusDoc(env).reachable === true)
    const ui = env.host.listUi().filter((u) => u.pluginId === MAGPIE)
    for (const item of ui) assert.equal(/\p{Extended_Pictographic}/u.test(JSON.stringify(item.spec)), false)
    assert.equal(ui.some((u) => u.surface === 'composer.pill'), false)

    const panel = ui.find((u) => u.surface === 'settings.panel')!.spec as { label: unknown; json?: unknown; docs?: unknown; client?: { module: string; export: string } }
    assert.deepEqual(panel.label, { en: 'Magpie Gateway', 'zh-CN': 'Magpie 网关' })
    assert.equal(panel.json, undefined)
    assert.equal(panel.docs, undefined)
    assert.deepEqual(panel.client, { module: 'settings.tsx', export: 'MagpieSettingsPanel' })

    const clientRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'magpie', 'client')
    const cacheDir = mkdtempSync(join(tmpdir(), 'helmx-magpie-client-'))
    try {
      for (const entry of ['composer-quota.tsx', 'settings.tsx']) {
        const { code } = await compilePluginClientModule(MAGPIE, clientRoot, entry, cacheDir)
        assert.ok(code.length > 0)
        assert.doesNotMatch(code, /\p{Extended_Pictographic}/u)
      }
    } finally {
      rmSync(cacheDir, { recursive: true, force: true })
    }

    const command = ui.find((u) => u.surface === 'commandPalette')!.spec as { title: unknown; actionId: string }
    assert.deepEqual(command.title, { en: 'Refresh the Magpie model catalog', 'zh-CN': '刷新 Magpie 模型目录' })
    assert.equal(command.actionId, 'refresh')

    const callsBefore = env.fetchState.calls.length
    await settleTurn(env, 1, 'other/model')
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(env.fetchState.calls.length, callsBefore)
  }, { backendAtDefault: { models: { data: [] }, quotas: { data: [] } } }),
)

test('magpie20 & 21: auth.resolve 携带冻结 root 的 env；stream 按请求时刻 root 修正 baseUrl', () =>
  withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => env.models.getModels('magpie').length > 0)
    const provider = env.models.getProvider('magpie')!

    const resolved = await provider.auth.apiKey!.resolve({ signal: new AbortController().signal } as never)
    assert.equal(resolved!.auth.apiKey, DEFAULT_MAGPIE_TOKEN)
    assert.equal(resolved!.env?.MAGPIE_GW_URL, DEFAULT_MAGPIE_ROOT)
    assert.equal((await env.models.getAuth('magpie'))?.env?.MAGPIE_GW_URL, DEFAULT_MAGPIE_ROOT)

    const anthropicModel = env.models.getModel('magpie', 'anthropic/claude-sonnet-4.6')!
    assert.equal(anthropicModel.baseUrl, DEFAULT_MAGPIE_ROOT)
    assert.equal(env.models.getModel('magpie', 'openai/gpt-5.2')!.baseUrl, `${DEFAULT_MAGPIE_ROOT}/v1`)
    const events: string[] = []
    for await (const event of provider.streamSimple(anthropicModel, { messages: [] } as never)) {
      events.push((event as { type: string }).type)
      if (events.length > 3) break
    }
    assert.ok(events.length >= 1)
  }),
)

test.each(['resolve', 'reject'] as const)('magpie22: stop() 取消启动后台刷新任务（%s 路径）不写 status doc', async (mode) => {
  const refreshGate = deferred<{ providers: string[]; aborted: boolean; errors: Record<string, string>; models: never[]; providerCatalog: never[] }>()
  const entered = deferred<void>()
  await withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await entered.promise
    const writesAtStop = env.docs.writes.length
    const fetchCallsAtStop = env.fetchState.calls.length

    await env.host.dispose()
    if (mode === 'resolve') refreshGate.resolve({ providers: [MAGPIE_PROVIDER_ID], aborted: false, errors: {}, models: [], providerCatalog: [] })
    else refreshGate.reject(new Error('late refresh rejection'))
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(env.docs.writes.length, writesAtStop)
    if (mode === 'resolve') assert.equal(env.fetchState.calls.length, fetchCallsAtStop)
  }, { hostApi: { refreshModels: (async () => { entered.resolve(); return refreshGate.promise }) as never } })
})

test('magpie23: quotaRows 保留非百分比单位、pool、last、readAt、resetsAt 与错误字段', () => {
  const now = Date.parse('2026-11-21T12:00:00Z')
  const resetsAt = '2026-11-21T14:00:00Z'
  const rows = quotaRows(
    [
      {
        provider: 'antigravity-bridge', alias: 'halt', user: 'halt@example.com', last: true,
        lastServedAt: '2026-11-21T11:59:00Z', readAt: '2026-11-21T11:58:00Z',
        windows: [
          { name: 'Gemini · 5 hours', pool: 'Gemini', remaining: 96, resetsAt, display: '4% used' },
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
    ],
    now,
  )
  assert.doesNotThrow(() => redactJsonValue(rows, (s) => s))
  assert.equal(rows.length, 9)
  assert.deepEqual(
    { account: rows[0]!.account, pool: rows[0]!.pool, last: rows[0]!.last, resetsAt: rows[0]!.resetsAt, resetText: rows[0]!.resetText, remainingPercent: rows[0]!.remainingPercent, displayText: rows[0]!.displayText, readAt: rows[0]!.readAt },
    { account: 'halt', pool: 'Gemini', last: true, resetsAt, resetText: '2h', remainingPercent: 96, displayText: '4% used', readAt: '2026-11-21T11:58:00Z' },
  )
  assert.deepEqual([rows[1]!.remainingPercent, rows[1]!.unlimited, rows[1]!.displayText], [-1, true, '∞'])
  assert.deepEqual([rows[2]!.remainingPercent, rows[2]!.displayText], [-1, '0 / 6900'])
  assert.deepEqual([rows[3]!.remainingPercent, rows[3]!.displayText], [-1, '$12.50'])
  assert.deepEqual([rows[4]!.error, rows[4]!.remainingPercent], ['external service exposes no quota API', -1])
  assert.deepEqual([rows[5]!.displayText, rows[5]!.windowLabel], ['$8.40', 'Balance'])
  assert.deepEqual([rows[6]!.displayText, rows[6]!.windowLabel, Object.values(rows[6]!).includes(undefined)], ['$15.00', 'Balance', false])
  assert.deepEqual([rows[7]!.displayText, rows[7]!.windowLabel], ['42.5', 'Balance'])
  assert.deepEqual([rows[8]!.remainingPercent, 'windowLabel' in rows[8]!], [-1, false])
})

test('magpie24: status 暴露 modelOwners；onlyIfChanged 轮询无变更跳过目录落盘、变更时热更新；quota 回写 status；configSchema 含 showQuotaStatus 与 refreshIntervalSec', async () => {
  const backend: FakeBackend = {
    models: {
      data: [
        { id: 'auto/gemini-4-carbon', native_endpoints: ['/v1/messages'], owned_by: 'antigravity-bridge' },
        { id: 'group/relay', native_endpoints: [], owned_by: 'opencode-go' },
        { id: 'zhipu/glm-5.3', native_endpoints: [] },
      ],
    },
    quotas: { data: [...QUOTAS.data, { provider: 'newapi', user: 'key-balance', balance: '$19.80', windows: [] }] },
  }
  let hostRefreshCount = 0
  await withEnv(async (env) => {
    const origRefresh = env.models.refresh.bind(env.models)
    const refreshSpy = vi.spyOn(env.models, 'refresh').mockImplementation(async (opts?: Parameters<typeof origRefresh>[0]) => {
      hostRefreshCount += 1
      return origRefresh(opts)
    })
    try {
      await env.host.enable(MAGPIE)
      await waitFor(() => statusDoc(env).reachable === true && statusDoc(env).quotas.length > 0)

      assert.deepEqual(statusDoc(env).modelOwners, { 'auto/gemini-4-carbon': 'antigravity-bridge', 'group/relay': 'opencode-go', 'zhipu/glm-5.3': 'zhipu' })
      assert.equal(statusDoc(env).quotasRefreshedAt, undefined)

      const refreshBeforePoll = hostRefreshCount
      assert.deepEqual(await invokeMagpie(env, 'refresh', { onlyIfChanged: true }), { refreshed: true, modelCount: 3, reachable: true })
      assert.equal(hostRefreshCount, refreshBeforePoll)
      assert.ok(typeof statusDoc(env).quotasRefreshedAt === 'number')
      assert.equal(env.fetchState.calls.filter((c) => c.includes('/v1/magpie/quotas')).at(-1)!.includes('kept=1'), false)

      backend.models = {
        data: [...(backend.models as { data: unknown[] }).data, { id: 'auto/gpt-6.2-sol', native_endpoints: ['/v1/responses'], owned_by: 'newapi' }],
      }
      assert.equal((await invokeMagpie<{ modelCount: number }>(env, 'refresh', { onlyIfChanged: true })).modelCount, 4)
      assert.equal(hostRefreshCount, refreshBeforePoll + 1)
      assert.equal(statusDoc(env).modelOwners['auto/gpt-6.2-sol'], 'newapi')

      backend.failQuotas = 'upstream timeout'
      await expectErr(() => invokeMagpie(env, 'quota'), 'magpie_gateway_unreachable', 502)
      assert.ok(statusDoc(env).quotas.length > 0)
      assert.match(statusDoc(env).quotasError ?? '', /upstream timeout/)

      backend.failQuotas = undefined
      await invokeMagpie(env, 'quota')
      assert.equal(statusDoc(env).quotasError, undefined)

      const schema = env.host.getConfigSchema(MAGPIE)
      assert.deepEqual({ type: schema['showQuotaStatus']?.type, def: schema['showQuotaStatus']?.default }, { type: 'boolean', def: true })
      assert.deepEqual(
        { type: schema['refreshIntervalSec']?.type, def: schema['refreshIntervalSec']?.default, min: schema['refreshIntervalSec']?.minimum, max: schema['refreshIntervalSec']?.maximum, int: schema['refreshIntervalSec']?.integer },
        { type: 'number', def: 5, min: 0, max: 3600, int: true },
      )
    } finally {
      refreshSpy.mockRestore()
    }
  }, { backendAtDefault: backend })
})

test('magpie25: onlyIfChanged 仅请求一次 /v1/models、turn_settled 忽略 resetText 跳变、错误脱敏、auto-refresh 移除同一 listener', async () => {
  const secretToken = 'sk-magpie-err-secret-777'
  const backend: FakeBackend = {
    models: { data: [{ id: 'group/relay', native_endpoints: [], owned_by: 'opencode-go' }] },
    quotas: { data: [{ provider: 'opencode-go', user: 'u1', windows: [{ label: '5h', remaining_percent: 80, reset_at: Math.floor((Date.now() + 7200_000) / 1000) }] }] },
  }
  await withEnv(async (env) => {
    await env.host.enable(MAGPIE)
    await waitFor(() => statusDoc(env).reachable === true && statusDoc(env).quotas.length === 1)

    env.fetchState.calls.length = 0
    backend.models = { data: [{ id: 'group/relay', native_endpoints: [], owned_by: 'opencode-go' }, { id: 'auto/new-model', native_endpoints: ['/v1/messages'], owned_by: 'opencode-go' }] }
    await invokeMagpie(env, 'refresh', { onlyIfChanged: true })
    assert.equal(env.fetchState.calls.filter((u) => u.includes('/v1/models')).length, 1)
    assert.equal(statusDoc(env).modelCount, 2)

    let statusWrites = 0
    const origSet = env.docs.set.bind(env.docs)
    env.docs.set = (key: string, val: unknown) => {
      if (key === `${MAGPIE}:status`) statusWrites += 1
      origSet(key, val)
    }
    backend.quotas = { data: [{ provider: 'opencode-go', user: 'u1', windows: [{ label: '5h', remaining_percent: 80, reset_at: Math.floor((Date.now() + 3600_000) / 1000) }] }] }
    statusWrites = 0
    env.fetchState.calls.length = 0
    await settleTurn(env, 1, 'magpie/group/relay')
    await waitFor(() => env.fetchState.calls.some((u) => u.includes('/v1/magpie/quotas')))
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(statusWrites, 0)

    backend.failQuotas = `upstream rejected key ${secretToken}`
    await assert.rejects(() => invokeMagpie(env, 'quota'))
    assert.equal(JSON.stringify(statusDoc(env)).includes(secretToken), false)
    assert.match(statusDoc(env).quotasError ?? '', /\[REDACTED\]/)

    const { createMagpieAutoRefreshCoordinator } = await import('../src/magpie/client/auto-refresh.js')
    const added: Array<() => void> = []
    const removed: Array<() => void> = []
    const coordinator = createMagpieAutoRefreshCoordinator({
      visibilityState: 'visible',
      addEventListener: (_ev, fn) => added.push(fn),
      removeEventListener: (_ev, fn) => removed.push(fn),
    })
    try {
      const release = coordinator.subscribe({ intervalMs: 60_000, run: async () => {} })
      assert.equal(added.length, 1)
      release()
      assert.equal(removed.length, 1)
      assert.ok(added[0] === removed[0])
    } finally {
      coordinator.dispose()
    }
  }, { backendAtDefault: backend, hostApi: { redact: (text: string) => text.replaceAll(secretToken, '[REDACTED]') } })
})

test('magpie27: refresh(onlyIfChanged / full) 在途切网关拒 409 且不向旧网关拉配额；新网关空目录不误判已同步', async () => {
  const backendA: FakeBackend = { models: CATALOG, quotas: QUOTAS }
  const backendB: FakeBackend = { models: { data: [] }, quotas: { data: [] } }
  const ROOT_B = 'http://127.0.0.1:4425'
  const ROOT_C = 'http://127.0.0.1:4426'
  await withEnv(async (env) => {
    env.backends.set(ROOT_B, backendB)
    env.backends.set(ROOT_C, { models: { data: CATALOG.data.slice(0, 1) }, quotas: { data: [] } })
    await env.host.enable(MAGPIE)
    await waitFor(() => statusDoc(env).reachable === true && statusDoc(env).modelCount === 5)

    for (const [srcBackend, srcRoot, nextRoot, input] of [
      [backendA, DEFAULT_MAGPIE_ROOT, ROOT_B, { onlyIfChanged: true }],
      [backendB, ROOT_B, ROOT_C, {}],
    ] as const) {
      if (srcRoot === ROOT_B) {
        const refreshCallsBeforeB = env.refreshCalls.length
        assert.deepEqual(await invokeMagpie(env, 'refresh', { onlyIfChanged: true }), { refreshed: true, modelCount: 0, reachable: true })
        assert.equal(env.refreshCalls.length, refreshCallsBeforeB + 1)
      }
      let releaseGate!: () => void
      srcBackend.gateModels = new Promise<void>((r) => { releaseGate = r })
      env.fetchState.calls.length = 0
      const pending = invokeMagpie(env, 'refresh', input)
      await waitFor(() => env.fetchState.calls.some((c) => c.includes('/v1/models') && c.includes(srcRoot)))
      await env.host.setConfig(MAGPIE, { gatewayUrl: nextRoot })
      releaseGate()
      await expectErr(() => pending, 'magpie_gateway_changed', 409)
      assert.equal(env.fetchState.calls.some((c) => c.includes('/v1/magpie/quotas') && c.includes(srcRoot)), false)
    }
  }, { backendAtDefault: backendA })
})

test('magpie28: 受管技能 magpie 启动自举、停用即时消失（零幻影提示词）与重新启用恢复', async () => {
  const { createHelmx } = await import('../../hub/src/app.js')
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-magpie-skill-'))
  const fetchMock = installFetchMock(new Map([[new URL(DEFAULT_MAGPIE_ROOT).origin, { models: CATALOG, quotas: QUOTAS }]]))
  let app: Awaited<ReturnType<typeof createHelmx>> | undefined
  try {
    app = await createHelmx({ buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [makeFauxProvider().provider] })
    const { kernel } = app
    assert.equal((await kernel.skills.list()).find((s) => s.id === MAGPIE_SKILL_ID)?.managedByPlugin, MAGPIE)
    const skillMd = await kernel.skills.readFile(MAGPIE_SKILL_ID)
    assert.ok(skillMd.includes('managedByPlugin: builtin:magpie'))
    for (const actionId of ['status', 'quota', 'refresh']) assert.ok(skillMd.includes(`builtin:magpie.${actionId}`))

    const listAvailableIds = async () =>
      (await kernel.scopedSkills.listAvailableForConversation('assistant', kernel.conversations.getConversation(1))).available.map((s) => s.id)
    assert.ok((await listAvailableIds()).includes(MAGPIE_SKILL_ID))
    assert.ok((await kernel.scopedSkills.loadSkillForConversation(1, { skillId: MAGPIE_SKILL_ID })).text.includes('# Magpie Dynamic Model Gateway'))

    await waitFor(() => kernel.plugins.activeTaskCount(MAGPIE) === 0)
    await kernel.plugins.disable(MAGPIE)
    assert.equal((await listAvailableIds()).includes(MAGPIE_SKILL_ID), false)
    await expectErr(() => kernel.scopedSkills.loadSkillForConversation(1, { skillId: MAGPIE_SKILL_ID }), 'skill_not_available', 403)

    await kernel.plugins.enable(MAGPIE)
    assert.ok((await listAvailableIds()).includes(MAGPIE_SKILL_ID))
  } finally {
    await app?.close().catch(() => {})
    fetchMock.restore()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

