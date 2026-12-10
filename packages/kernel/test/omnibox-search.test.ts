/**
 * Tests for Global Omnibox Search & Static Plugin Config Catalog:
 * - `GET /api/plugins/config-catalog` & `PluginHost.listConfigCatalog()` (secret stripping,
 *   secret default omission, enabled/disabled reporting, deterministic ordering, redaction,
 *   zero `PluginSummary` SSE bloat);
 * - `GET /api/omnibox/search` & `runOmniboxSearch()` (parallel FTS5 + active `helmx.search`
 *   providers, pure `ConversationService.search` decoupling, immediate removal on plugin disable,
 *   per-provider timeout/error isolation -> `failedPlugins`, strict shape validation & score
 *   clamping, per-plugin 8-item cap, SecretStash redaction, `messagesUnavailable` handling,
 *   and strict HTTP query/method validation).
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import {
  HELMX_SEARCH_CAPABILITY_ID,
  type OmniboxSearchResponse,
  type OmniboxSuggestResponse,
  type PluginConfigCatalogEntry,
  type PluginSearchItem,
  type PluginSearchProvider,
  type PluginSearchQuery,
  type PluginSearchSuggestQuery,
} from '@helmx/protocol'
import { errorToResponse, handleApi } from '@helmx/hub-http'
import {
  KernelRuntime,
  OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN,
  OMNIBOX_MAX_ITEMS_PER_PLUGIN,
  OMNIBOX_PRIMARY_PROVIDER_LIMIT,
  matchProviderSurfaceAffinity,
  runOmniboxSearch,
  runOmniboxSuggest,
} from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { makeFauxModels, waitFor } from './helpers.js'
import { registerClosableTempDir } from '@helmx/test-kit/node'
import { createEnvFabric } from '@helmx/envfabric'

/**
 * Open a runtime under a temp dir whose single after hook closes the runtime BEFORE removing the dir:
 * Windows refuses to unlink files an open SQLite handle still holds (EBUSY), and a failing after hook
 * makes node:test skip the remaining hooks (leaking fs.watch handles and hanging the process).
 */
async function openRuntime(t: TestContext, prefix: string) {
  const { models, faux } = makeFauxModels()
  let runtime: KernelRuntime | undefined
  const dir = await registerClosableTempDir(t, prefix, async () => {
    await runtime?.close()
  })
  const dataDir = join(dir, 'data')
  runtime = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir,
    cwd: dataDir,
    model: 'faux/faux-1',
    models,
  })
  return Object.assign(runtime, { __faux: faux })
}

async function apiJson<T = unknown>(
  kernel: KernelRuntime,
  method: string,
  path: string,
  signal?: AbortSignal,
): Promise<{ status: number; body: T }> {
  let response: Response
  try {
    response = await handleApi(
      new Request(`http://hub${path}`, { method, ...(signal !== undefined ? { signal } : {}) }),
      kernel as never,
      (value) => JSON.stringify(value),
    )
  } catch (error) {
    response = errorToResponse(
      (value) => JSON.stringify(value),
      (text) => kernel.stash.redact(text),
      error,
    )
  }
  const body = (await response.json()) as T
  return { status: response.status, body }
}

test('GET /api/plugins/config-catalog: projects secret-stripped schemas across enabled & disabled plugins without bloating PluginSummary', async (t) => {
  const kernel = await openRuntime(t, 'helmx-config-catalog-')

  kernel.stash.addRedaction('SUPER_SECRET_STASH_VALUE')

  await kernel.plugins.register({
    id: 'z:alpha',
    name: { en: 'Alpha Plugin', 'zh-CN': '阿尔法插件' },
    icon: 'sliders',
    definePlugin(ctx) {
      ctx.configSchema({
        endpoint: {
          type: 'string',
          default: 'https://api.example.com',
          label: { en: 'Endpoint', 'zh-CN': '接口地址' },
          description: 'Endpoint with SUPER_SECRET_STASH_VALUE inside description',
        },
        apiToken: {
          type: 'string',
          secret: true,
          required: true,
          default: 'HARDCODED_SECRET_DEFAULT_DO_NOT_LEAK',
          label: 'API Token',
        },
        retries: {
          type: 'number',
          integer: true,
          minimum: 0,
          maximum: 5,
          default: 2,
        },
      })
    },
  })

  // Store a live secret value to ensure runtime secrets never appear in config-catalog
  await kernel.plugins.setConfig('z:alpha', {
    apiToken: 'LIVE_API_SECRET_999',
    endpoint: 'https://custom.example.com',
  })

  // Disabled plugin declaring configSchema must still appear with enabled: false
  await kernel.plugins.register(
    {
      id: 'a:disabled-cfg',
      name: 'Disabled Config Plugin',
      definePlugin(ctx) {
        ctx.configSchema({
          mode: {
            type: 'string',
            enum: ['fast', 'accurate'],
            default: 'fast',
            label: 'Mode',
          },
          webhookSecret: {
            type: 'string',
            secret: true,
            default: 'DISABLED_SECRET_DEFAULT',
          },
        })
      },
    },
    { enabled: false },
  )

  // Plugin without configSchema must be omitted
  await kernel.plugins.register({
    id: 'm:no-schema',
    name: 'No Schema Plugin',
    definePlugin() {},
  })

  // PluginSummary must stay slim (no configFields field added!)
  for (const summary of kernel.plugins.list()) {
    assert.equal(Object.hasOwn(summary, 'configFields'), false, 'PluginSummary must not carry configFields')
  }

  const res = await apiJson<PluginConfigCatalogEntry[]>(kernel, 'GET', '/api/plugins/config-catalog')
  assert.equal(res.status, 200)
  assert.ok(Array.isArray(res.body))
  assert.deepEqual(
    res.body.map((e) => e.pluginId),
    ['a:disabled-cfg', 'z:alpha'],
  )

  const disabledEntry = res.body[0]!
  assert.equal(disabledEntry.enabled, false)
  assert.equal(disabledEntry.pluginName, 'Disabled Config Plugin')
  assert.equal(disabledEntry.pluginIcon, undefined)
  assert.deepEqual(
    disabledEntry.fields.map((f) => f.key),
    ['mode', 'webhookSecret'],
  )
  const webhookField = disabledEntry.fields.find((f) => f.key === 'webhookSecret')!
  assert.equal(webhookField.secret, true)
  assert.equal(Object.hasOwn(webhookField, 'default'), false, 'secret field must never expose default')

  const alphaEntry = res.body[1]!
  assert.equal(alphaEntry.enabled, true)
  assert.deepEqual(alphaEntry.pluginName, { en: 'Alpha Plugin', 'zh-CN': '阿尔法插件' })
  assert.equal(alphaEntry.pluginIcon, 'sliders')
  const apiTokenField = alphaEntry.fields.find((f) => f.key === 'apiToken')!
  assert.equal(apiTokenField.secret, true)
  assert.equal(apiTokenField.required, true)
  assert.equal(Object.hasOwn(apiTokenField, 'default'), false, 'secret default must be stripped')

  const endpointField = alphaEntry.fields.find((f) => f.key === 'endpoint')!
  assert.equal(endpointField.default, 'https://api.example.com')
  assert.equal(typeof endpointField.description, 'string')
  assert.ok(!(endpointField.description as string).includes('SUPER_SECRET_STASH_VALUE'))

  const serialized = JSON.stringify(res.body)
  assert.ok(!serialized.includes('LIVE_API_SECRET_999'), 'live secret value must never leak')
  assert.ok(!serialized.includes('HARDCODED_SECRET_DEFAULT_DO_NOT_LEAK'), 'hardcoded secret default must never leak')
  assert.ok(!serialized.includes('DISABLED_SECRET_DEFAULT'), 'disabled plugin secret default must never leak')
  assert.ok(!serialized.includes('SUPER_SECRET_STASH_VALUE'), 'stashed secret must be redacted')

  // Method & route guards
  const postRes = await apiJson<{ error: { code: string } }>(kernel, 'POST', '/api/plugins/config-catalog')
  assert.equal(postRes.status, 405)
  assert.equal(postRes.body.error.code, 'method_not_allowed')

  const extraRes = await apiJson<{ error: { code: string } }>(kernel, 'GET', '/api/plugins/config-catalog/extra')
  assert.equal(extraRes.status, 404)
})

test('GET /api/omnibox/search: aggregates FTS5 + multiple helmx.search providers, respects disable lifecycle, keeps /api/search pure', async (t) => {
  const kernel = await openRuntime(t, 'helmx-omnibox-e2e-')

  // Seed a real conversation with searchable FTS content
  kernel.__faux.setResponses([fauxAssistantMessage('Deploy nebula pipeline completed cleanly.')])
  const conv = await kernel.conversations.createConversation({ title: 'Nebula Rollout' })
  await kernel.conversations.submitInput(conv.id, 'Please inspect nebula deployment logs')
  await waitFor(() => kernel.conversations.getConversation(conv.id).status !== 'working', { timeoutMs: 10_000 })

  const receivedQueries: Array<{ pluginId: string; query: string; limit: number; locale?: string; conversationId?: number }> = []

  await kernel.plugins.register({
    id: 'demo:workflows',
    name: 'Demo Workflows',
    definePlugin(ctx) {
      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        search(input) {
          receivedQueries.push({ pluginId: 'demo:workflows', ...input })
          return [
            {
              id: 'wf-nebula',
              kind: 'resource',
              title: { en: 'Nebula Release', 'zh-CN': '星云发布' },
              subtitle: { en: 'Automated release workflow', 'zh-CN': '自动发布工作流' },
              breadcrumb: [{ en: 'Workflows', 'zh-CN': '工作流' }],
              icon: 'workflow',
              badge: { en: 'Ready', 'zh-CN': '就绪' },
              target: 'screen:demo:workflows/library?wf=nebula',
              focusAnchor: 'wf:nebula',
              score: 92,
            },
          ]
        },
      })
    },
  })

  await kernel.plugins.register({
    id: 'demo:tiers',
    name: 'Demo Tiers',
    definePlugin(ctx) {
      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        async search(input) {
          receivedQueries.push({ pluginId: 'demo:tiers', ...input })
          return [
            {
              id: 'tier-nebula',
              kind: 'setting',
              title: 'Nebula Fast Tier',
              target: 'screen:demo:tiers/manager?edit=nebula',
              score: 120, // clamped to 100
            },
          ]
        },
      })
    },
  })

  // /api/search stays completely pure (FTS hits only, zero plugin items)
  const pureRes = await apiJson<{ hits: unknown[]; hasMore: boolean }>(kernel, 'GET', '/api/search?q=nebula')
  assert.equal(pureRes.status, 200)
  assert.ok(Array.isArray(pureRes.body.hits))
  assert.ok(pureRes.body.hits.length >= 1)

  // /api/omnibox/search combines both FTS messages and active plugin providers
  const omniRes = await apiJson<OmniboxSearchResponse>(
    kernel,
    'GET',
    `/api/omnibox/search?q=nebula&limit=5&locale=zh-CN&conversationId=${conv.id}`,
  )
  assert.equal(omniRes.status, 200)
  assert.equal(omniRes.body.query, 'nebula')
  assert.ok(omniRes.body.messages.length >= 1)
  assert.equal(omniRes.body.messagesUnavailable, undefined)
  assert.equal(omniRes.body.failedPlugins, undefined)
  assert.equal(omniRes.body.pluginItems.length, 2)

  // Sorted descending by clamped score: tier-nebula (100) before wf-nebula (92)
  assert.equal(omniRes.body.pluginItems[0]!.id, 'demo:tiers/tier-nebula')
  assert.equal(omniRes.body.pluginItems[0]!.pluginId, 'demo:tiers')
  assert.equal(omniRes.body.pluginItems[0]!.itemId, 'tier-nebula')
  assert.equal(omniRes.body.pluginItems[0]!.score, 100)

  assert.equal(omniRes.body.pluginItems[1]!.id, 'demo:workflows/wf-nebula')
  assert.deepEqual(omniRes.body.pluginItems[1]!.title, { en: 'Nebula Release', 'zh-CN': '星云发布' })
  assert.equal(omniRes.body.pluginItems[1]!.focusAnchor, 'wf:nebula')

  // Verify query parameters forwarded accurately
  for (const call of receivedQueries) {
    assert.equal(call.query, 'nebula')
    assert.equal(call.limit, 5)
    assert.equal(call.locale, 'zh-CN')
    assert.equal(call.conversationId, conv.id)
  }

  // Disabling a plugin removes its items immediately
  await kernel.plugins.disable('demo:tiers')
  const afterDisable = await apiJson<OmniboxSearchResponse>(kernel, 'GET', '/api/omnibox/search?q=nebula')
  assert.equal(afterDisable.status, 200)
  assert.deepEqual(
    afterDisable.body.pluginItems.map((i) => i.id),
    ['demo:workflows/wf-nebula'],
  )

  // Re-enabling restores them cleanly
  await kernel.plugins.enable('demo:tiers')
  const afterEnable = await apiJson<OmniboxSearchResponse>(kernel, 'GET', '/api/omnibox/search?q=nebula')
  assert.equal(afterEnable.status, 200)
  assert.equal(afterEnable.body.pluginItems.length, 2)
})

test('runOmniboxSearch: timeout/error isolation, shape validation, per-plugin 8-item cap, redaction, and messagesUnavailable', async () => {
  const SECRET = 'sk-live-secret-token-42'
  const redact = (text: string): string => text.replaceAll(SECRET, '[REDACTED]')
  let slowAborted = false

  const providers: Array<{ pluginId: string; impl: PluginSearchProvider }> = [
    {
      pluginId: 'p:slow',
      impl: {
        search(_input, signal) {
          return new Promise((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                slowAborted = true
                resolve([])
              },
              { once: true },
            )
          })
        },
      },
    },
    {
      pluginId: 'p:throws',
      impl: {
        search() {
          throw new Error('provider boom')
        },
      },
    },
    {
      pluginId: 'p:bad-return',
      impl: {
        search: () => ('not-an-array' as unknown as never),
      },
    },
    {
      pluginId: 'p:noisy',
      impl: {
        search() {
          return [
            // Invalid items (must be skipped cleanly without failing the plugin)
            null as never,
            { id: '', title: 'blank id', target: 'screen:a/b' },
            { id: 'bad-target', title: 'blank target', target: '   ' },
            { id: 'long-target', title: 'overlong target', target: 'x'.repeat(513) },
            { id: 'bad-title', title: { fr: 'Bonjour' } as never, target: 'screen:a/b' },
            { id: 'bad-kind', kind: 'bogus' as never, title: 'x', target: 'screen:a/b' },
            { id: 'nan-score', title: 'x', target: 'screen:a/b', score: Number.NaN },
            { id: 'inf-score', title: 'x', target: 'screen:a/b', score: Number.POSITIVE_INFINITY },
            // Valid item containing secrets across every string field + negative score clamped to 0
            {
              id: 'item-secret',
              kind: 'resource',
              title: { en: `Title ${SECRET}`, 'zh-CN': `标题 ${SECRET}` },
              subtitle: `Sub ${SECRET}`,
              breadcrumb: [{ en: `Crumb ${SECRET}` }],
              badge: `Badge ${SECRET}`,
              target: `screen:p:noisy/view?q=${SECRET}`,
              focusAnchor: `anchor:${SECRET}`,
              score: -25,
            },
            // Duplicate itemId must be deduplicated
            { id: 'item-secret', title: 'Duplicate', target: 'screen:p:noisy/dup', score: 99 },
            // 10 more valid items -> total per-plugin accepted must be capped at 8!
            ...Array.from({ length: 10 }, (_, idx) => ({
              id: `valid-${idx}`,
              title: `Item ${idx}`,
              target: `screen:p:noisy/item/${idx}`,
              score: 50 + idx,
            })),
          ]
        },
      },
    },
  ]

  // Case 1: FTS fails -> messagesUnavailable: true, messages: [], healthy plugin items still returned
  // Omitting `limit` enforces the compact default per-plugin cap (8) even when provider returns >10 valid items.
  const res = await runOmniboxSearch(
    {
      conversations: {
        search() {
          throw new Error('sqlite busy')
        },
      },
      plugins: {
        consumeCapability<T>() {
          return providers as unknown as ReadonlyArray<{ pluginId: string; impl: T }>
        },
      },
    },
    { q: 'test' },
    { redact, providerTimeoutMs: 30 },
  )

  assert.equal(slowAborted, true, 'slow provider AbortSignal must be aborted on timeout')
  assert.equal(res.messagesUnavailable, true)
  assert.deepEqual(res.messages, [])
  assert.deepEqual(res.failedPlugins, ['p:bad-return', 'p:slow', 'p:throws'])

  // Default per-plugin cap enforced at 8 when limit is omitted
  assert.equal(res.pluginItems.length, OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN)
  const secretHit = res.pluginItems.find((item) => item.itemId === 'item-secret')!
  assert.ok(secretHit !== undefined)
  assert.equal(secretHit.score, 0, 'negative finite score must clamp to 0')
  assert.deepEqual(secretHit.title, { en: 'Title [REDACTED]', 'zh-CN': '标题 [REDACTED]' })
  assert.equal(secretHit.subtitle, 'Sub [REDACTED]')
  assert.deepEqual(secretHit.breadcrumb, [{ en: 'Crumb [REDACTED]' }])
  assert.equal(secretHit.badge, 'Badge [REDACTED]')
  assert.equal(secretHit.target, 'screen:p:noisy/view?q=[REDACTED]')
  assert.equal(secretHit.focusAnchor, 'anchor:[REDACTED]')
  assert.ok(!JSON.stringify(res).includes(SECRET), 'secret must never appear anywhere in OmniboxSearchResponse')

  // Case 2: Smaller limit (limit=3) bounds per-plugin results to 3 and redacts message hits
  const limited = await runOmniboxSearch(
    {
      conversations: {
        async search() {
          return {
            hits: [
              {
                conversationId: 7,
                title: `Conv ${SECRET}`,
                snippet: `Leaked ${SECRET} value`,
                highlights: [{ start: 0, end: 6 }],
              },
            ],
            hasMore: false,
          }
        },
      },
      plugins: {
        consumeCapability<T>() {
          return [providers[3]!] as unknown as ReadonlyArray<{ pluginId: string; impl: T }>
        },
      },
    },
    { q: 'test', limit: 3 },
    { redact, providerTimeoutMs: 50 },
  )
  assert.equal(limited.messagesUnavailable, undefined)
  assert.equal(limited.failedPlugins, undefined)
  assert.equal(limited.pluginItems.length, 3)
  assert.equal(limited.messages.length, 1)
  assert.equal(limited.messages[0]!.title, 'Conv [REDACTED]')
  assert.equal(limited.messages[0]!.snippet, 'Leaked [REDACTED] value')
  assert.deepEqual(limited.messages[0]!.highlights, [], 'redacted snippet must clear shifted highlight spans')
})

test('GET /api/omnibox/search: validates query params strictly and rejects unsupported methods/routes', async (t) => {
  const kernel = await openRuntime(t, 'helmx-omnibox-http-val-')

  const badUrls = [
    '/api/omnibox/search',
    '/api/omnibox/search?q=',
    '/api/omnibox/search?q=%20%20',
    `/api/omnibox/search?q=${'a'.repeat(1001)}`,
    `/api/omnibox/search?q=${encodeURIComponent(Array.from({ length: 33 }, (_, i) => `t${i}`).join(' '))}`,
    '/api/omnibox/search?q=ok&limit=0',
    '/api/omnibox/search?q=ok&limit=101',
    '/api/omnibox/search?q=ok&limit=abc',
    '/api/omnibox/search?q=ok&limit=1.5',
    '/api/omnibox/search?q=ok&locale=fr',
    '/api/omnibox/search?q=ok&locale=',
    '/api/omnibox/search?q=ok&conversationId=0',
    '/api/omnibox/search?q=ok&conversationId=-3',
    '/api/omnibox/search?q=ok&conversationId=abc',
  ]
  for (const url of badUrls) {
    const res = await apiJson<{ error: { code: string } }>(kernel, 'GET', url)
    assert.equal(res.status, 400, `expected 400 for ${url}, got ${res.status}`)
    assert.equal(res.body.error.code, 'validation_error', `expected validation_error for ${url}`)
  }

  const postRes = await apiJson<{ error: { code: string } }>(kernel, 'POST', '/api/omnibox/search?q=ok')
  assert.equal(postRes.status, 405)
  assert.equal(postRes.body.error.code, 'method_not_allowed')

  const extraRes = await apiJson<{ error: { code: string } }>(kernel, 'GET', '/api/omnibox/search/extra')
  assert.equal(extraRes.status, 404)
})

test('HTTP routes return honest 501 not_supported when listConfigCatalog or consumeCapability is unwired', async () => {
  const minimalStub = {
    conversations: { search: () => ({ hits: [], hasMore: false }) },
    plugins: { list: () => [] },
  }
  const catalogRes = await handleApi(new Request('http://hub/api/plugins/config-catalog'), minimalStub as never)
  assert.equal(catalogRes.status, 501)
  assert.equal(((await catalogRes.json()) as { error: { code: string } }).error.code, 'not_supported')

  const omniboxRes = await handleApi(new Request('http://hub/api/omnibox/search?q=hello'), minimalStub as never)
  assert.equal(omniboxRes.status, 501)
  assert.equal(((await omniboxRes.json()) as { error: { code: string } }).error.code, 'not_supported')

  const suggestRes = await handleApi(new Request('http://hub/api/omnibox/suggest?surface=models'), minimalStub as never)
  assert.equal(suggestRes.status, 501)
  assert.equal(((await suggestRes.json()) as { error: { code: string } }).error.code, 'not_supported')
})

test('matchProviderSurfaceAffinity & runOmniboxSearch: primary/domain affinity, boosted caps, contextOnly, and current-conversation FTS boost', async () => {
  // 1. Generic zero-hardcoded affinity rules
  const pPrimary = {
    pluginId: 'ext:notes',
    impl: { meta: { surfaces: ['conversation'] as const }, search: () => [] },
  }
  const pDomain = {
    pluginId: 'ext:memory',
    impl: { meta: { surfaces: ['screen', 'conversation', 'models'] as const }, search: () => [] },
  }
  const pNeutral = {
    pluginId: 'ext:other',
    impl: { search: () => [] },
  }

  assert.equal(matchProviderSurfaceAffinity(pPrimary, { kind: 'screen', pluginId: 'ext:notes' }), 'primary')
  assert.equal(matchProviderSurfaceAffinity(pPrimary, { kind: 'plugins', pluginId: 'ext:notes' }), 'primary')
  assert.equal(matchProviderSurfaceAffinity(pPrimary, { kind: 'conversation' }), 'domain')
  assert.equal(matchProviderSurfaceAffinity(pDomain, { kind: 'screen', pluginId: 'ext:notes' }), 'domain')
  assert.equal(matchProviderSurfaceAffinity(pDomain, { kind: 'models' }), 'domain')
  assert.equal(matchProviderSurfaceAffinity(pNeutral, { kind: 'screen', pluginId: 'ext:notes' }), 'none')
  assert.equal(matchProviderSurfaceAffinity(pPrimary, undefined), 'none')

  // 2. Normal mode: primary gets cap=12, domain & none get cap=8, contextMatch stamped, primary > domain > none sorted ahead of raw score
  const seenQueries: Array<{ pluginId: string; input: PluginSearchQuery }> = []
  const providers: Array<{ pluginId: string; impl: PluginSearchProvider }> = [
    {
      pluginId: 'ext:neutral',
      impl: {
        search(input) {
          seenQueries.push({ pluginId: 'ext:neutral', input })
          return Array.from({ length: 15 }, (_, idx) => ({
            id: `n-${idx}`,
            title: `Neutral ${idx}`,
            target: `screen:ext:neutral/item/${idx}`,
            score: 100 - idx,
          }))
        },
      },
    },
    {
      pluginId: 'ext:domain',
      impl: {
        meta: { surfaces: ['screen', 'models'] },
        search(input) {
          seenQueries.push({ pluginId: 'ext:domain', input })
          return Array.from({ length: 15 }, (_, idx) => ({
            id: `d-${idx}`,
            title: `Domain ${idx}`,
            target: `screen:ext:domain/item/${idx}`,
            score: 70 - idx,
          }))
        },
      },
    },
    {
      pluginId: 'ext:primary',
      impl: {
        search(input) {
          seenQueries.push({ pluginId: 'ext:primary', input })
          return Array.from({ length: 60 }, (_, idx) => ({
            id: `p-${idx}`,
            title: `Primary ${idx}`,
            target: `screen:ext:primary/item/${idx}`,
            score: 100 - idx,
          }))
        },
      },
    },
  ]

  const ftsCalls: Array<{ query: string; options?: Record<string, unknown> }> = []
  const deps = {
    conversations: {
      async search(query: string, opts?: Record<string, unknown>) {
        ftsCalls.push({ query, options: opts })
        if (opts?.conversationId === 42) {
          return {
            hits: [
              { conversationId: 42, entryId: 10, title: 'Active Conv', snippet: 'current conv hit 1' },
              { conversationId: 42, entryId: 11, title: 'Active Conv', snippet: 'current conv hit 2' },
            ],
            hasMore: false,
          }
        }
        return {
          hits: [
            { conversationId: 99, entryId: 1, title: 'Global Conv', snippet: 'global hit 1' },
            { conversationId: 42, entryId: 10, title: 'Active Conv', snippet: 'current conv hit 1' }, // duplicate
            { conversationId: 100, entryId: 2, title: 'Global Conv 2', snippet: 'global hit 2' },
          ],
          hasMore: false,
        }
      },
    },
    plugins: {
      consumeCapability<T>() {
        return providers as unknown as ReadonlyArray<{ pluginId: string; impl: T }>
      },
    },
  }

  // Default call (omitted limit): primary cap 12, domain cap 8, neutral cap 8 -> 28 total
  const normal = await runOmniboxSearch(deps, {
    q: 'needle',
    conversationId: 42,
    surface: 'screen',
    pluginId: 'ext:primary',
    screenId: 'editor',
    entityId: 'doc-9',
    surfaceParams: JSON.stringify({ view: 'split' }),
  })

  // Primary cap 12, domain cap 8, neutral cap 8 -> 28 total
  assert.equal(normal.pluginItems.filter((i) => i.pluginId === 'ext:primary').length, OMNIBOX_PRIMARY_PROVIDER_LIMIT)
  assert.equal(normal.pluginItems.filter((i) => i.pluginId === 'ext:domain').length, 8)
  assert.equal(normal.pluginItems.filter((i) => i.pluginId === 'ext:neutral').length, 8)

  // Tier ordering: primary (12) -> domain (8) -> neutral (8), even though neutral had higher raw score (100 vs 40)
  assert.equal(normal.pluginItems[0]!.pluginId, 'ext:primary')
  assert.equal(normal.pluginItems[0]!.contextMatch, 'primary')
  assert.equal(normal.pluginItems[11]!.pluginId, 'ext:primary')
  assert.equal(normal.pluginItems[12]!.pluginId, 'ext:domain')
  assert.equal(normal.pluginItems[12]!.contextMatch, 'domain')
  assert.equal(normal.pluginItems[20]!.pluginId, 'ext:neutral')
  assert.equal(normal.pluginItems[20]!.contextMatch, undefined)

  // Verify surface context & per-provider limit forwarded accurately
  const primaryCall = seenQueries.find((c) => c.pluginId === 'ext:primary')!
  assert.equal(primaryCall.input.limit, 12)
  assert.deepEqual(primaryCall.input.surface, {
    kind: 'screen',
    conversationId: 42,
    pluginId: 'ext:primary',
    screenId: 'editor',
    entityId: 'doc-9',
    params: { view: 'split' },
  })
  const domainCall = seenQueries.find((c) => c.pluginId === 'ext:domain')!
  assert.equal(domainCall.input.limit, 8)

  // Current-conversation FTS prioritized first and deduplicated against global FTS
  assert.deepEqual(
    normal.messages.map((m) => `${m.conversationId}:${m.entryId}`),
    ['42:10', '42:11', '99:1', '100:2'],
  )

  // 3. contextOnly on screen surface: ONLY primary + domain run (neutral skipped), default cap 16 (max 24), global FTS skipped!
  seenQueries.length = 0
  ftsCalls.length = 0
  const ctxOnlyScreen = await runOmniboxSearch(deps, {
    q: 'needle',
    surface: 'screen',
    pluginId: 'ext:primary',
    contextOnly: true,
  })
  assert.equal(ftsCalls.length, 0, 'contextOnly on screen surface must skip FTS')
  assert.deepEqual(ctxOnlyScreen.messages, [])
  assert.equal(seenQueries.some((c) => c.pluginId === 'ext:neutral'), false, 'unmatched provider must not run in contextOnly')
  assert.equal(ctxOnlyScreen.pluginItems.filter((i) => i.pluginId === 'ext:primary').length, 16)
  assert.equal(ctxOnlyScreen.pluginItems.filter((i) => i.pluginId === 'ext:domain').length, 15)

  // Explicit high limit (limit=40) lifts per-plugin cap monotonically up to OMNIBOX_MAX_ITEMS_PER_PLUGIN (50)
  const expanded = await runOmniboxSearch(deps, {
    q: 'needle',
    limit: 40,
    surface: 'screen',
    pluginId: 'ext:primary',
  })
  assert.equal(expanded.pluginItems.filter((i) => i.pluginId === 'ext:primary').length, 40)
  assert.equal(expanded.pluginItems.filter((i) => i.pluginId === 'ext:domain').length, 15)

  // contextOnly with limit=100 caps per-plugin results at OMNIBOX_MAX_ITEMS_PER_PLUGIN (50)
  const ctxOnlyMax = await runOmniboxSearch(deps, {
    q: 'needle',
    limit: 100,
    surface: 'screen',
    pluginId: 'ext:primary',
    contextOnly: true,
  })
  assert.equal(ctxOnlyMax.pluginItems.filter((i) => i.pluginId === 'ext:primary').length, OMNIBOX_MAX_ITEMS_PER_PLUGIN)

  // 4. contextOnly on conversation surface with conversationId: runs ONLY conversation-scoped FTS
  ftsCalls.length = 0
  const ctxOnlyConv = await runOmniboxSearch(deps, {
    q: 'needle',
    surface: 'conversation',
    conversationId: 42,
    contextOnly: true,
  })
  assert.equal(ftsCalls.length, 1)
  assert.equal(ftsCalls[0]!.options?.conversationId, 42)
  assert.deepEqual(
    ctxOnlyConv.messages.map((m) => `${m.conversationId}:${m.entryId}`),
    ['42:10', '42:11'],
  )

  // 5. contextOnly on overview/agent surface: runs global FTS, scoping agent surface by profileId when present
  ftsCalls.length = 0
  await runOmniboxSearch(deps, { q: 'needle', surface: 'overview', contextOnly: true })
  assert.equal(ftsCalls.length, 1)
  assert.equal(ftsCalls[0]!.options?.conversationId, undefined)
  assert.equal(ftsCalls[0]!.options?.profileId, undefined)

  ftsCalls.length = 0
  await runOmniboxSearch(deps, { q: 'needle', surface: 'agent', contextOnly: true })
  assert.equal(ftsCalls.length, 1)
  assert.equal(ftsCalls[0]!.options?.conversationId, undefined)
  assert.equal(ftsCalls[0]!.options?.profileId, undefined)

  ftsCalls.length = 0
  await runOmniboxSearch(deps, {
    q: 'needle',
    surface: 'agent',
    profileId: 'architect',
    contextOnly: true,
  })
  assert.equal(ftsCalls.length, 1)
  assert.equal(ftsCalls[0]!.options?.conversationId, undefined)
  assert.equal(ftsCalls[0]!.options?.profileId, 'architect')
})

test('GET /api/omnibox/search: guarantees current-conversation FTS recall even when global limit truncates older conversations', async (t) => {
  const kernel = await openRuntime(t, 'helmx-omnibox-cur-fts-')

  // Create target conversation first, then create 4 newer conversations matching the exact same needle
  kernel.__faux.setResponses([fauxAssistantMessage('quantum_beacon 量子 alpha baseline')])
  const targetConv = await kernel.conversations.createConversation({ title: 'Target Quantum' })
  await kernel.conversations.submitInput(targetConv.id, 'discuss quantum_beacon 量子 alpha')
  await waitFor(() => kernel.conversations.getConversation(targetConv.id).status !== 'working', { timeoutMs: 10_000 })

  for (let i = 0; i < 4; i += 1) {
    kernel.__faux.setResponses([fauxAssistantMessage(`quantum_beacon 量子 newer ${i}`)])
    const other = await kernel.conversations.createConversation({ title: `Other Quantum ${i}` })
    await kernel.conversations.submitInput(other.id, `quantum_beacon 量子 quantum_beacon newer ${i}`)
    await waitFor(() => kernel.conversations.getConversation(other.id).status !== 'working', { timeoutMs: 10_000 })
  }

  // Global search with limit=2 omits targetConv due to global truncation, while conversationId boost recalls it first
  const boosted = await apiJson<OmniboxSearchResponse>(
    kernel,
    'GET',
    `/api/omnibox/search?q=quantum_beacon&limit=3&conversationId=${targetConv.id}`,
  )
  assert.equal(boosted.status, 200)
  assert.ok(boosted.body.messages.length >= 1)
  assert.equal(boosted.body.messages[0]!.conversationId, targetConv.id)

  // contextOnly on conversation surface returns ONLY hits from targetConv (both trigram & <3-char short-term paths)
  const convOnly = await apiJson<OmniboxSearchResponse>(
    kernel,
    'GET',
    `/api/omnibox/search?q=quantum_beacon&surface=conversation&conversationId=${targetConv.id}&contextOnly=true`,
  )
  assert.equal(convOnly.status, 200)
  assert.ok(convOnly.body.messages.length >= 1)
  assert.ok(convOnly.body.messages.every((m) => m.conversationId === targetConv.id))

  const { hits: shortConvOnly } = await kernel.conversations.search('量子', { conversationId: targetConv.id, limit: 10 })
  assert.ok(shortConvOnly.length >= 1)
  assert.ok(shortConvOnly.every((m) => m.conversationId === targetConv.id))

  for (const badConvId of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(
      () => kernel.conversations.search('quantum_beacon', { conversationId: badConvId }),
      (err: unknown) => err instanceof Error && err.message.includes('conversationId'),
    )
  }

  // contextOnly on agent surface with profileId scopes FTS to that profile (no cross-profile leakage or starvation)
  await kernel.profiles.save({ id: 'prof-alpha', name: 'Alpha' })
  await kernel.profiles.save({ id: 'prof-beta', name: 'Beta' })

  kernel.__faux.setResponses([fauxAssistantMessage('nebula_profile_token from alpha')])
  const alphaConv = await kernel.conversations.createConversation({
    title: 'Alpha Profile Session',
    profileId: 'prof-alpha',
  })
  await kernel.conversations.submitInput(alphaConv.id, 'check nebula_profile_token alpha')
  await waitFor(() => kernel.conversations.getConversation(alphaConv.id).status !== 'working', { timeoutMs: 10_000 })

  for (let i = 0; i < 3; i += 1) {
    kernel.__faux.setResponses([fauxAssistantMessage(`nebula_profile_token beta ${i}`)])
    const betaConv = await kernel.conversations.createConversation({
      title: `Beta Profile Session ${i}`,
      profileId: 'prof-beta',
    })
    await kernel.conversations.submitInput(betaConv.id, `nebula_profile_token nebula_profile_token beta ${i}`)
    await waitFor(() => kernel.conversations.getConversation(betaConv.id).status !== 'working', { timeoutMs: 10_000 })
  }

  const agentScoped = await apiJson<OmniboxSearchResponse>(
    kernel,
    'GET',
    '/api/omnibox/search?q=nebula_profile_token&limit=2&surface=agent&profileId=prof-alpha&contextOnly=true',
  )
  assert.equal(agentScoped.status, 200)
  assert.ok(agentScoped.body.messages.length >= 1, 'profile-scoped agent contextOnly must recall alpha profile hits')
  assert.ok(
    agentScoped.body.messages.every((m) => m.conversationId === alphaConv.id),
    'profile-scoped agent contextOnly must never leak messages from other profiles',
  )
})

test('runOmniboxSuggest & GET /api/omnibox/suggest: surface affinity filtering, sorting, timeout/error isolation, redaction, disable lifecycle, and strict validation', async (t) => {
  const SECRET = 'sk-suggest-secret-999'
  const redact = (text: string): string => text.replaceAll(SECRET, '[REDACTED]')
  let slowAborted = false
  let unrelatedCalled = false
  const receivedSuggestQueries: Array<{ pluginId: string; input: PluginSearchSuggestQuery }> = []

  const providers: Array<{ pluginId: string; impl: PluginSearchProvider }> = [
    {
      pluginId: 'p:domain-a',
      impl: {
        meta: { surfaces: ['screen', 'models'] },
        search: () => [],
        suggest(input) {
          receivedSuggestQueries.push({ pluginId: 'p:domain-a', input })
          return [
            { id: 'd-tie', title: `Domain A ${SECRET}`, target: `screen:p:domain-a/v?s=${SECRET}`, score: 80 },
            { id: 'd-high', title: 'Domain High', target: 'screen:p:domain-a/high', score: 99 },
          ]
        },
      },
    },
    {
      pluginId: 'p:domain-b',
      impl: {
        meta: { surfaces: ['screen'] },
        search: () => [],
        suggest(input) {
          receivedSuggestQueries.push({ pluginId: 'p:domain-b', input })
          return [{ id: 'd-tie', title: 'Domain B Tie', target: 'screen:p:domain-b/tie', score: 80 }]
        },
      },
    },
    {
      // Affinity matched, but does NOT implement suggest() -> must be skipped silently (NOT in failedPlugins)
      pluginId: 'p:domain-no-suggest',
      impl: {
        meta: { surfaces: ['screen'] },
        search: () => [],
      },
    },
    {
      pluginId: 'p:primary',
      impl: {
        search: () => [],
        suggest(input) {
          receivedSuggestQueries.push({ pluginId: 'p:primary', input })
          return [{ id: 'p-1', title: 'Primary Action', target: 'screen:p:primary/new', score: 30 }]
        },
      },
    },
    {
      pluginId: 'p:unrelated',
      impl: {
        meta: { surfaces: ['nodes'] },
        search: () => [],
        suggest() {
          unrelatedCalled = true
          return [{ id: 'u-1', title: 'Unrelated', target: 'screen:p:unrelated/x', score: 100 }]
        },
      },
    },
    {
      pluginId: 'p:slow-domain',
      impl: {
        meta: { surfaces: ['screen'] },
        search: () => [],
        suggest(_input, signal) {
          return new Promise((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                slowAborted = true
                resolve([])
              },
              { once: true },
            )
          })
        },
      },
    },
    {
      pluginId: 'p:throws-domain',
      impl: {
        meta: { surfaces: ['screen'] },
        search: () => [],
        suggest() {
          throw new Error('suggest exploded')
        },
      },
    },
  ]

  const suggestRes = await runOmniboxSuggest(
    {
      plugins: {
        consumeCapability<T>() {
          return providers as unknown as ReadonlyArray<{ pluginId: string; impl: T }>
        },
      },
    },
    {
      surface: 'screen',
      pluginId: 'p:primary',
      screenId: 'main',
      entityId: `ent-${SECRET}`,
      conversationId: 7,
      locale: 'en',
      surfaceParams: JSON.stringify({ token: SECRET, tab: 'all' }),
    },
    { redact, providerTimeoutMs: 30 },
  )

  assert.equal(unrelatedCalled, false, 'unmatched provider suggest() must never be invoked')
  assert.equal(slowAborted, true, 'slow suggest() provider must be aborted on timeout')
  assert.deepEqual(suggestRes.failedPlugins, ['p:slow-domain', 'p:throws-domain'])

  // Ordering: primary (score 30) -> domain high (score 99) -> domain-a tie (score 80) -> domain-b tie (score 80, preserving provider order)
  assert.deepEqual(
    suggestRes.items.map((i) => `${i.id}:${i.contextMatch}`),
    [
      'p:primary/p-1:primary',
      'p:domain-a/d-high:domain',
      'p:domain-a/d-tie:domain',
      'p:domain-b/d-tie:domain',
    ],
  )

  // SecretStash redaction applies to both returned items and echoed surface/params
  assert.equal(suggestRes.surface.entityId, 'ent-[REDACTED]')
  assert.deepEqual(suggestRes.surface.params, { token: '[REDACTED]', tab: 'all' })
  assert.ok(!JSON.stringify(suggestRes).includes(SECRET), 'secret must never leak in OmniboxSuggestResponse')

  // HTTP end-to-end suggest + disable lifecycle + strict validation on search & suggest
  const kernel = await openRuntime(t, 'helmx-omnibox-suggest-http-')
  kernel.stash.addRedaction(SECRET)
  await kernel.plugins.register({
    id: 'demo:tiers',
    name: 'Demo Tiers',
    definePlugin(ctx) {
      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { surfaces: ['models'] },
        search: () => [],
        suggest(input) {
          return [
            {
              id: 'tier-fast',
              kind: 'setting',
              title: `Fast Tier (${input.surface.params?.mode ?? 'default'})`,
              target: 'screen:demo:tiers/manager',
              score: 85,
            },
          ]
        },
      })
    },
  })

  const httpSuggest = await apiJson<OmniboxSuggestResponse>(
    kernel,
    'GET',
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent(JSON.stringify({ mode: SECRET }))}`,
  )
  assert.equal(httpSuggest.status, 200)
  assert.equal(httpSuggest.body.items.length, 1)
  assert.equal(httpSuggest.body.items[0]!.contextMatch, 'domain')
  assert.ok(!JSON.stringify(httpSuggest.body).includes(SECRET))

  await kernel.plugins.disable('demo:tiers')
  const afterDisable = await apiJson<OmniboxSuggestResponse>(kernel, 'GET', '/api/omnibox/suggest?surface=models')
  assert.equal(afterDisable.status, 200)
  assert.deepEqual(afterDisable.body.items, [])

  // Strict validation on /api/omnibox/suggest and surfaceParams/contextOnly on /api/omnibox/search
  const tooManyKeys = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, 'v']))
  const badUrls = [
    '/api/omnibox/suggest',
    '/api/omnibox/suggest?surface=invalid',
    '/api/omnibox/suggest?surface=models&limit=0',
    '/api/omnibox/suggest?surface=models&limit=101',
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent('{bad-json')}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent('[1,2]')}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent('{"__proto__":"x"}')}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent('{"constructor":"x"}')}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent('{"prototype":"x"}')}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent(JSON.stringify(tooManyKeys))}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent(JSON.stringify({ ['k'.repeat(129)]: 'v' }))}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent(JSON.stringify({ k: 'v'.repeat(129) }))}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent(JSON.stringify({ k: 123 }))}`,
    '/api/omnibox/search?q=ok&surface=invalid',
    '/api/omnibox/search?q=ok&contextOnly=maybe',
    `/api/omnibox/search?q=ok&surfaceParams=${encodeURIComponent('{invalid')}`,
    `/api/omnibox/search?q=ok&surfaceParams=${encodeURIComponent('{"__proto__":"pollute"}')}`,
  ]
  for (const url of badUrls) {
    const res = await apiJson<{ error: { code: string } }>(kernel, 'GET', url)
    assert.equal(res.status, 400, `expected 400 for ${url}, got ${res.status}`)
    assert.equal(res.body.error.code, 'validation_error', `expected validation_error for ${url}`)
  }

  const postSuggest = await apiJson<{ error: { code: string } }>(kernel, 'POST', '/api/omnibox/suggest?surface=models')
  assert.equal(postSuggest.status, 405)
  assert.equal(postSuggest.body.error.code, 'method_not_allowed')

  const extraSuggest = await apiJson<{ error: { code: string } }>(kernel, 'GET', '/api/omnibox/suggest/extra')
  assert.equal(extraSuggest.status, 404)
})

test('runOmniboxSearch: validates and redacts plugin secondaryAction (target & actionId), dropping malformed entries', async () => {
  const SECRET = 'sk-secondary-secret-9988'
  const redact = (text: string) => text.replaceAll(SECRET, '[REDACTED]')
  const res = await runOmniboxSearch(
    {
      conversations: { search: async () => ({ hits: [], hasMore: false }) },
      plugins: {
        consumeCapability: () => [
          {
            pluginId: 'demo:wf',
            impl: {
              search: () => [
                {
                  id: 'ok-nav',
                  kind: 'resource',
                  title: 'Deploy Script',
                  target: 'screen:demo:wf/library?preset=p1',
                  secondaryAction: {
                    label: { en: `Run ${SECRET}`, 'zh-CN': '运行' },
                    icon: 'play',
                    target: `screen:demo:wf/library?preset=p1&tok=${SECRET}`,
                    focusAnchor: `anchor-${SECRET}`,
                  },
                  score: 95,
                },
                {
                  id: 'ok-action',
                  kind: 'resource',
                  title: 'Deploy Action',
                  target: 'screen:demo:wf/library?preset=p2',
                  secondaryAction: {
                    label: { en: 'Run', 'zh-CN': '运行' },
                    icon: 'play',
                    actionId: 'run',
                    input: { preset: 'p2', note: `tok=${SECRET}` },
                    confirm: {
                      title: { en: 'Confirm run', 'zh-CN': '确认运行' },
                      description: { en: `Target ${SECRET}`, 'zh-CN': `目标 ${SECRET}` },
                      confirmText: { en: 'Run now', 'zh-CN': '立即运行' },
                      danger: false,
                    },
                    successNotice: { en: `Done ${SECRET}`, 'zh-CN': '完成' },
                  },
                  score: 94,
                },
                {
                  id: 'bad-empty-label',
                  kind: 'resource',
                  title: 'Broken Secondary',
                  target: 'screen:demo:wf/library?preset=p3',
                  secondaryAction: {
                    label: '',
                    target: 'screen:demo:wf/library?preset=p3',
                  } as unknown as PluginSearchItem['secondaryAction'],
                  score: 90,
                },
                {
                  id: 'bad-both-target-and-action',
                  kind: 'resource',
                  title: 'Conflicting Secondary',
                  target: 'screen:demo:wf/library?preset=p4',
                  secondaryAction: {
                    label: 'Run',
                    target: 'screen:demo:wf/library?preset=p4',
                    actionId: 'run',
                  } as unknown as PluginSearchItem['secondaryAction'],
                  score: 89,
                },
                {
                  id: 'bad-action-input',
                  kind: 'resource',
                  title: 'Non-Object Input',
                  target: 'screen:demo:wf/library?preset=p5',
                  secondaryAction: {
                    label: 'Run',
                    actionId: 'run',
                    input: ['not-an-object'],
                  } as unknown as PluginSearchItem['secondaryAction'],
                  score: 88,
                },
              ],
            },
          },
        ] as never,
      },
    },
    { q: 'deploy' },
    { redact },
  )

  assert.equal(res.pluginItems.length, 2)
  const navHit = res.pluginItems.find((item) => item.itemId === 'ok-nav')!
  assert.deepEqual(navHit.secondaryAction, {
    label: { en: 'Run [REDACTED]', 'zh-CN': '运行' },
    icon: 'play',
    target: 'screen:demo:wf/library?preset=p1&tok=[REDACTED]',
    focusAnchor: 'anchor-[REDACTED]',
  })
  const actionHit = res.pluginItems.find((item) => item.itemId === 'ok-action')!
  assert.deepEqual(actionHit.secondaryAction, {
    label: { en: 'Run', 'zh-CN': '运行' },
    icon: 'play',
    actionId: 'run',
    input: { preset: 'p2', note: 'tok=[REDACTED]' },
    confirm: {
      title: { en: 'Confirm run', 'zh-CN': '确认运行' },
      description: { en: 'Target [REDACTED]', 'zh-CN': '目标 [REDACTED]' },
      confirmText: { en: 'Run now', 'zh-CN': '立即运行' },
      danger: false,
    },
    successNotice: { en: 'Done [REDACTED]', 'zh-CN': '完成' },
  })
  assert.ok(!JSON.stringify(res).includes(SECRET))
})
