/**
 * Tests for Global Omnibox Search (`GET /api/omnibox/search`, `GET /api/omnibox/suggest`,
 * `runOmniboxSearch`, `runOmniboxSuggest`, `matchProviderSurfaceAffinity`) and Static Plugin
 * Config Catalog (`GET /api/plugins/config-catalog`).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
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
import {
  OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN,
  OMNIBOX_MAX_ITEMS_PER_PLUGIN,
  OMNIBOX_PRIMARY_PROVIDER_LIMIT,
  matchProviderSurfaceAffinity,
  runOmniboxSearch,
  runOmniboxSuggest,
} from '../src/runtime/index.js'
import { waitFor } from './helpers.js'
import { rejectsCode } from './helpers/errors.js'
import { apiCall } from './helpers/http-api.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

test('GET /api/plugins/config-catalog: secret-stripped schemas across enabled/disabled plugins without PluginSummary bloat', async (t) => {
  const kernel = await openTestRuntime(t, { prefix: 'helmx-config-catalog-' })
  kernel.stash.addRedaction('SUPER_SECRET_STASH_VALUE')

  await kernel.plugins.register({
    id: 'z:alpha', name: { en: 'Alpha Plugin', 'zh-CN': '阿尔法插件' }, icon: 'sliders',
    definePlugin(ctx) {
      ctx.configSchema({ type: 'object', additionalProperties: false, required: ['apiToken'], properties: {
        endpoint: { type: 'string', default: 'https://api.example.com', 'x-helmx': { title: { en: 'Endpoint', 'zh-CN': '接口地址' }, description: 'Desc SUPER_SECRET_STASH_VALUE' } },
        apiToken: { type: 'string', 'x-helmx': { secret: true, title: 'API Token' } },
        retries: { type: 'integer', default: 2, minimum: 0, maximum: 5 },
      } })
    },
  })
  await kernel.plugins.setConfig('z:alpha', { apiToken: 'LIVE_API_SECRET_999', endpoint: 'https://custom.example.com' })
  await kernel.plugins.register({
    id: 'a:disabled-cfg', name: 'Disabled Config Plugin',
    definePlugin(ctx) {
      ctx.configSchema({ type: 'object', additionalProperties: false, properties: {
        mode: { type: 'string', default: 'fast', enum: ['fast', 'accurate'], 'x-helmx': { title: 'Mode' } },
        webhookSecret: { type: 'string', 'x-helmx': { secret: true } },
      } })
    },
  }, { enabled: false })
  await kernel.plugins.register({ id: 'm:no-schema', name: 'No Schema', definePlugin() {} })

  for (const s of kernel.plugins.list()) assert.equal(Object.hasOwn(s, 'configFields'), false)

  const res = await apiCall<PluginConfigCatalogEntry[]>(kernel, 'GET', '/api/plugins/config-catalog')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.map((e) => e.pluginId), ['a:disabled-cfg', 'z:alpha'])

  const [dis, alpha] = res.body as [PluginConfigCatalogEntry, PluginConfigCatalogEntry]
  assert.equal(dis.enabled, false); assert.equal(dis.pluginName, 'Disabled Config Plugin'); assert.equal(dis.pluginIcon, undefined)
  assert.deepEqual(dis.fields.map((f) => f.key), ['mode', 'webhookSecret'])
  assert.equal(Object.hasOwn(dis.fields.find((f) => f.key === 'webhookSecret')!, 'default'), false)

  assert.equal(alpha.enabled, true); assert.deepEqual(alpha.pluginName, { en: 'Alpha Plugin', 'zh-CN': '阿尔法插件' }); assert.equal(alpha.pluginIcon, 'sliders')
  const tokField = alpha.fields.find((f) => f.key === 'apiToken')!
  assert.equal(tokField.secret, true); assert.equal(tokField.required, true); assert.equal(Object.hasOwn(tokField, 'default'), false)
  assert.equal(alpha.fields.find((f) => f.key === 'endpoint')!.default, 'https://api.example.com')

  const raw = JSON.stringify(res.body)
  for (const leaked of ['LIVE_API_SECRET_999', 'SUPER_SECRET_STASH_VALUE']) {
    assert.equal(raw.includes(leaked), false)
  }
  assert.equal((await apiCall(kernel, 'POST', '/api/plugins/config-catalog')).code, 'method_not_allowed')
  assert.equal((await apiCall(kernel, 'GET', '/api/plugins/config-catalog/extra')).status, 404)
})

test('GET /api/omnibox/search: E2E FTS5 + providers, disable lifecycle, current-conv & profile-scoped boost, and strict validation', async (t) => {
  const kernel = await openTestRuntime(t, { prefix: 'helmx-omnibox-e2e-' })
  const runTurn = async (cid: number, input: string, reply: string) => {
    kernel.__faux.setResponses([fauxAssistantMessage(reply)])
    await kernel.conversations.submitInput(cid, input)
    await waitFor(() => kernel.conversations.getConversation(cid).status !== 'working', { timeoutMs: 10_000 })
  }

  const conv = await kernel.conversations.createConversation({ title: 'Nebula Rollout' })
  await runTurn(conv.id, 'Please inspect nebula deployment logs', 'Deploy nebula pipeline completed cleanly.')

  const received: Array<{ pluginId: string; query: string; limit: number; locale?: string; conversationId?: number }> = []
  await kernel.plugins.register({
    id: 'demo:workflows', name: 'Demo Workflows',
    definePlugin(ctx) {
      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        search(input) {
          received.push({ pluginId: 'demo:workflows', ...input })
          return [{
            id: 'wf-nebula', kind: 'resource', title: { en: 'Nebula Release', 'zh-CN': '星云发布' },
            subtitle: { en: 'Auto', 'zh-CN': '自动' }, breadcrumb: [{ en: 'Workflows', 'zh-CN': '工作流' }],
            icon: 'workflow', badge: { en: 'Ready', 'zh-CN': '就绪' }, target: 'screen:demo:workflows/library?wf=nebula',
            focusAnchor: 'wf:nebula', score: 92,
          }]
        },
      })
    },
  })
  await kernel.plugins.register({
    id: 'demo:tiers', name: 'Demo Tiers',
    definePlugin(ctx) {
      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        async search(input) {
          received.push({ pluginId: 'demo:tiers', ...input })
          return [{ id: 'tier-nebula', kind: 'setting', title: 'Nebula Fast', target: 'screen:demo:tiers/manager', score: 120 }]
        },
      })
    },
  })

  // /api/search stays pure FTS; /api/omnibox/search aggregates + clamps score + disables cleanly
  const pure = await apiCall<{ hits: unknown[] }>(kernel, 'GET', '/api/search?q=nebula')
  assert.equal(pure.status, 200); assert.ok(pure.body.hits.length >= 1)

  const omni = await apiCall<OmniboxSearchResponse>(kernel, 'GET', `/api/omnibox/search?q=nebula&limit=5&locale=zh-CN&conversationId=${conv.id}`)
  assert.equal(omni.status, 200); assert.equal(omni.body.query, 'nebula')
  assert.ok(omni.body.messages.length >= 1); assert.equal(omni.body.messagesUnavailable, undefined); assert.equal(omni.body.failedPlugins, undefined)
  assert.deepEqual(omni.body.pluginItems.map((i) => [i.id, i.score]), [['demo:tiers/tier-nebula', 100], ['demo:workflows/wf-nebula', 92]])
  assert.equal(omni.body.pluginItems[1]!.focusAnchor, 'wf:nebula')
  const search = (input: unknown) => kernel.plugins.invokeAction('core:omnibox', 'search', input, { conversationId: 1 })
  assert.deepEqual(await search({ q: 'nebula', limit: 5, locale: 'zh-CN', conversationId: conv.id }), omni.body)
  for (const input of [
    { q: '\0' }, { q: 'a'.repeat(1001) }, { q: Array.from({ length: 33 }, (_, i) => `t${i}`).join(' ') },
    { q: 'ok', surfaceParams: '{broken' }, { q: 'ok', contextOnly: 'true' }, { q: 'ok', limit: 101 },
  ]) await rejectsCode(search(input), 'validation_error', 400)
  assert.equal(received.length, 4)
  for (const c of received) assert.deepEqual([c.query, c.limit, c.locale, c.conversationId], ['nebula', 5, 'zh-CN', conv.id])

  await kernel.plugins.disable('demo:tiers')
  assert.deepEqual((await apiCall<OmniboxSearchResponse>(kernel, 'GET', '/api/omnibox/search?q=nebula')).body.pluginItems.map((i) => i.id), ['demo:workflows/wf-nebula'])
  await kernel.plugins.enable('demo:tiers')
  assert.equal((await apiCall<OmniboxSearchResponse>(kernel, 'GET', '/api/omnibox/search?q=nebula')).body.pluginItems.length, 2)

  // Current-conversation FTS recall despite newer conversations + short-term + profile-scoped agent contextOnly
  const target = await kernel.conversations.createConversation({ title: 'Target Quantum' })
  await runTurn(target.id, 'discuss quantum_beacon 量子 alpha', 'quantum_beacon 量子 alpha baseline')
  for (let i = 0; i < 4; i++) {
    const o = await kernel.conversations.createConversation({ title: `Other ${i}` })
    await runTurn(o.id, `quantum_beacon 量子 quantum_beacon newer ${i}`, `quantum_beacon 量子 newer ${i}`)
  }
  const boosted = await apiCall<OmniboxSearchResponse>(kernel, 'GET', `/api/omnibox/search?q=quantum_beacon&limit=3&conversationId=${target.id}`)
  assert.equal(boosted.body.messages[0]!.conversationId, target.id)
  const convOnly = await apiCall<OmniboxSearchResponse>(kernel, 'GET', `/api/omnibox/search?q=quantum_beacon&surface=conversation&conversationId=${target.id}&contextOnly=true`)
  assert.ok(convOnly.body.messages.length >= 1 && convOnly.body.messages.every((m) => m.conversationId === target.id))
  assert.deepEqual(await search({ q: 'quantum_beacon', surface: 'conversation', conversationId: target.id, contextOnly: true }), convOnly.body)
  const shortHits = (await kernel.conversations.search('量子', { conversationId: target.id, limit: 10 })).hits
  assert.ok(shortHits.length >= 1 && shortHits.every((m) => m.conversationId === target.id))
  for (const badId of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(() => kernel.conversations.search('quantum_beacon', { conversationId: badId }), /conversationId/)
  }

  await kernel.profiles.save({ id: 'prof-alpha', name: 'Alpha' })
  await kernel.profiles.save({ id: 'prof-beta', name: 'Beta' })
  const alphaC = await kernel.conversations.createConversation({ title: 'Alpha', profileId: 'prof-alpha' })
  await runTurn(alphaC.id, 'check nebula_profile_token alpha', 'nebula_profile_token alpha')
  for (let i = 0; i < 3; i++) {
    const bc = await kernel.conversations.createConversation({ title: `Beta ${i}`, profileId: 'prof-beta' })
    await runTurn(bc.id, `nebula_profile_token nebula_profile_token beta ${i}`, `nebula_profile_token beta ${i}`)
  }
  const agentScoped = await apiCall<OmniboxSearchResponse>(kernel, 'GET', '/api/omnibox/search?q=nebula_profile_token&limit=2&surface=agent&profileId=prof-alpha&contextOnly=true')
  assert.ok(agentScoped.body.messages.length >= 1 && agentScoped.body.messages.every((m) => m.conversationId === alphaC.id))

  // Strict HTTP query & method validation for search & suggest
  const tooManyKeys = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, 'v']))
  const badUrls = [
    '/api/omnibox/search', '/api/omnibox/search?q=', '/api/omnibox/search?q=%20%20',
    `/api/omnibox/search?q=${'a'.repeat(1001)}`,
    `/api/omnibox/search?q=${encodeURIComponent(Array.from({ length: 33 }, (_, i) => `t${i}`).join(' '))}`,
    '/api/omnibox/search?q=ok&limit=0', '/api/omnibox/search?q=ok&limit=101', '/api/omnibox/search?q=ok&limit=abc', '/api/omnibox/search?q=ok&limit=1.5',
    '/api/omnibox/search?q=ok&locale=fr', '/api/omnibox/search?q=ok&locale=',
    '/api/omnibox/search?q=ok&conversationId=0', '/api/omnibox/search?q=ok&conversationId=-3', '/api/omnibox/search?q=ok&conversationId=abc',
    '/api/omnibox/search?q=ok&surface=invalid', '/api/omnibox/search?q=ok&contextOnly=maybe',
    `/api/omnibox/search?q=ok&surfaceParams=${encodeURIComponent('{invalid')}`,
    `/api/omnibox/search?q=ok&surfaceParams=${encodeURIComponent('{"__proto__":"pollute"}')}`,
    '/api/omnibox/suggest', '/api/omnibox/suggest?surface=invalid', '/api/omnibox/suggest?surface=models&limit=0', '/api/omnibox/suggest?surface=models&limit=101',
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent('{bad-json')}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent('[1,2]')}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent('{"__proto__":"x"}')}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent('{"constructor":"x"}')}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent('{"prototype":"x"}')}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent(JSON.stringify(tooManyKeys))}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent(JSON.stringify({ ['k'.repeat(129)]: 'v' }))}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent(JSON.stringify({ k: 'v'.repeat(129) }))}`,
    `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent(JSON.stringify({ k: 123 }))}`,
  ]
  for (const url of badUrls) {
    const r = await apiCall(kernel, 'GET', url)
    assert.equal(r.status, 400, url); assert.equal(r.code, 'validation_error', url)
  }
  const invalidContext = { surface: 'models', screenId: '😀'.repeat(129), surfaceParams: '{invalid' } as const
  for (const [endpoint, fields] of [['search', { q: 'ok', ...invalidContext }], ['suggest', invalidContext]] as const) {
    const query = new URLSearchParams(fields)
    const r = await apiCall<{ error: { message: string } }>(kernel, 'GET', `/api/omnibox/${endpoint}?${query}`)
    assert.equal(r.status, 400)
    assert.equal(r.code, 'validation_error')
    assert.equal(r.body.error.message, 'surfaceParams must be valid JSON')
  }
  const screenIdError = {
    code: 'validation_error',
    message: 'screenId must be a trimmed non-empty single-line string (max 256 chars)',
  }
  await assert.rejects(() => runOmniboxSearch(kernel, { q: 'ok', ...invalidContext }), screenIdError)
  await assert.rejects(() => runOmniboxSuggest(kernel, invalidContext), screenIdError)

  for (const path of ['/api/omnibox/search?q=ok', '/api/omnibox/suggest?surface=models']) {
    const r = await apiCall(kernel, 'POST', path)
    assert.equal(r.status, 405); assert.equal(r.code, 'method_not_allowed')
  }
  assert.equal((await apiCall(kernel, 'GET', '/api/omnibox/search/extra')).status, 404)
  assert.equal((await apiCall(kernel, 'GET', '/api/omnibox/suggest/extra')).status, 404)
})

test('runOmniboxSearch: timeout/error isolation, shape/secondaryAction validation, caps, redaction, and surface affinity', async () => {
  const SECRET = 'sk-live-secret-token-42'
  const redact = (s: string) => s.replaceAll(SECRET, '[REDACTED]')
  let slowAborted = false

  const noisyProvider: { pluginId: string; impl: PluginSearchProvider } = {
    pluginId: 'p:noisy',
    impl: {
      search: () => [
        null as never,
        { id: '', title: 'blank', target: 'screen:a/b' },
        { id: 'bad-target', title: 't', target: '   ' },
        { id: 'long-target', title: 't', target: 'x'.repeat(513) },
        { id: 'bad-title', title: { fr: 'Bonjour' } as never, target: 'screen:a/b' },
        { id: 'bad-kind', kind: 'bogus' as never, title: 'x', target: 'screen:a/b' },
        { id: 'nan-score', title: 'x', target: 'screen:a/b', score: Number.NaN },
        { id: 'inf-score', title: 'x', target: 'screen:a/b', score: Number.POSITIVE_INFINITY },
        {
          id: 'item-secret', kind: 'resource', title: { en: `Title ${SECRET}`, 'zh-CN': `标题 ${SECRET}` },
          subtitle: `Sub ${SECRET}`, breadcrumb: [{ en: `Crumb ${SECRET}` }], badge: `Badge ${SECRET}`,
          target: `screen:p:noisy/view?q=${SECRET}`, focusAnchor: `anchor:${SECRET}`, score: -25,
        },
        { id: 'item-secret', title: 'Dup', target: 'screen:p:noisy/dup', score: 99 },
        ...Array.from({ length: 10 }, (_, i) => ({ id: `valid-${i}`, title: `Item ${i}`, target: `screen:p:noisy/item/${i}`, score: 50 + i })),
      ],
    },
  }
  const providers: Array<{ pluginId: string; impl: PluginSearchProvider }> = [
    { pluginId: 'p:slow', impl: { search: (_i, sig) => new Promise((r) => sig.addEventListener('abort', () => { slowAborted = true; r([]) }, { once: true })) } },
    { pluginId: 'p:throws', impl: { search: () => { throw new Error('boom') } } },
    { pluginId: 'p:bad-return', impl: { search: () => ('not-an-array' as never) } },
    noisyProvider,
  ]

  const res = await runOmniboxSearch(
    { conversations: { search: () => { throw new Error('sqlite busy') } }, plugins: { consumeCapability: () => providers as never } },
    { q: 'test' }, { redact, providerTimeoutMs: 30 },
  )
  assert.equal(slowAborted, true); assert.equal(res.messagesUnavailable, true); assert.deepEqual(res.messages, [])
  assert.deepEqual(res.failedPlugins, ['p:bad-return', 'p:slow', 'p:throws'])
  assert.equal(res.pluginItems.length, OMNIBOX_DEFAULT_ITEMS_PER_PLUGIN)
  const sec = res.pluginItems.find((i) => i.itemId === 'item-secret')!
  assert.equal(sec.score, 0); assert.deepEqual(sec.title, { en: 'Title [REDACTED]', 'zh-CN': '标题 [REDACTED]' })
  assert.equal(sec.subtitle, 'Sub [REDACTED]'); assert.equal(sec.target, 'screen:p:noisy/view?q=[REDACTED]')
  assert.equal(JSON.stringify(res).includes(SECRET), false)

  // Smaller limit=3 + message redaction clears highlights
  const lim = await runOmniboxSearch(
    {
      conversations: { search: async () => ({ hits: [{ conversationId: 7, title: `Conv ${SECRET}`, snippet: `Leaked ${SECRET} val`, highlights: [{ start: 0, end: 6 }] }], hasMore: false }) },
      plugins: { consumeCapability: () => [noisyProvider] as never },
    },
    { q: 'test', limit: 3 }, { redact, providerTimeoutMs: 50 },
  )
  assert.equal(lim.pluginItems.length, 3); assert.equal(lim.messages[0]!.title, 'Conv [REDACTED]')
  assert.equal(lim.messages[0]!.snippet, 'Leaked [REDACTED] val'); assert.deepEqual(lim.messages[0]!.highlights, [])

  // secondaryAction validation & redaction
  const secAct = await runOmniboxSearch(
    {
      conversations: { search: async () => ({ hits: [], hasMore: false }) },
      plugins: {
        consumeCapability: () => [{
          pluginId: 'demo:wf',
          impl: {
            search: () => [
              { id: 'ok-nav', kind: 'resource', title: 'Deploy', target: 'screen:demo:wf/l?p=1', score: 95, secondaryAction: { label: { en: `Run ${SECRET}`, 'zh-CN': '运行' }, icon: 'play', target: `screen:demo:wf/l?tok=${SECRET}`, focusAnchor: `anchor-${SECRET}` } },
              { id: 'ok-action', kind: 'resource', title: 'Action', target: 'screen:demo:wf/l?p=2', score: 94, secondaryAction: { label: { en: 'Run', 'zh-CN': '运行' }, icon: 'play', actionId: 'run', input: { preset: 'p2', note: `tok=${SECRET}` }, confirm: { title: { en: 'C', 'zh-CN': '确' }, description: { en: `T ${SECRET}`, 'zh-CN': `目 ${SECRET}` }, confirmText: { en: 'Go', 'zh-CN': '走' }, danger: false }, noticeLevel: 'info', successNotice: { en: `Done ${SECRET}`, 'zh-CN': '完' } } },
              { id: 'bad-empty', kind: 'resource', title: 'B1', target: 'screen:demo:wf/l?p=3', score: 90, secondaryAction: { label: '', target: 'screen:demo:wf/l?p=3' } as unknown as PluginSearchItem['secondaryAction'] },
              { id: 'bad-both', kind: 'resource', title: 'B2', target: 'screen:demo:wf/l?p=4', score: 89, secondaryAction: { label: 'R', target: 'screen:demo:wf/l?p=4', actionId: 'run' } as unknown as PluginSearchItem['secondaryAction'] },
              { id: 'bad-input', kind: 'resource', title: 'B3', target: 'screen:demo:wf/l?p=5', score: 88, secondaryAction: { label: 'R', actionId: 'run', input: ['arr'] } as unknown as PluginSearchItem['secondaryAction'] },
            ],
          },
        }] as never,
      },
    },
    { q: 'deploy' }, { redact },
  )
  assert.equal(secAct.pluginItems.length, 2)
  assert.equal(JSON.stringify(secAct).includes(SECRET), false)
  const navSa = secAct.pluginItems.find((i) => i.itemId === 'ok-nav')!.secondaryAction
  assert.ok(navSa && 'focusAnchor' in navSa && navSa.focusAnchor === 'anchor-[REDACTED]')
  const actSa = secAct.pluginItems.find((i) => i.itemId === 'ok-action')!.secondaryAction
  assert.ok(actSa && 'input' in actSa)
  assert.equal(actSa.noticeLevel, 'info')
  assert.deepEqual(actSa.input, { preset: 'p2', note: 'tok=[REDACTED]' })

  // Surface affinity matching, tier caps, contextOnly across screen/conversation/overview/agent
  const pPri = { pluginId: 'ext:notes', impl: { meta: { surfaces: ['conversation'] as const }, search: () => [] } }
  const pDom = { pluginId: 'ext:memory', impl: { meta: { surfaces: ['screen', 'conversation', 'models'] as const }, search: () => [] } }
  const pNeu = { pluginId: 'ext:other', impl: { search: () => [] } }
  assert.equal(matchProviderSurfaceAffinity(pPri, { kind: 'screen', pluginId: 'ext:notes' }), 'primary')
  assert.equal(matchProviderSurfaceAffinity(pPri, { kind: 'plugins', pluginId: 'ext:notes' }), 'primary')
  assert.equal(matchProviderSurfaceAffinity(pPri, { kind: 'conversation' }), 'domain')
  assert.equal(matchProviderSurfaceAffinity(pDom, { kind: 'screen', pluginId: 'ext:notes' }), 'domain')
  assert.equal(matchProviderSurfaceAffinity(pDom, { kind: 'models' }), 'domain')
  assert.equal(matchProviderSurfaceAffinity(pNeu, { kind: 'screen', pluginId: 'ext:notes' }), 'none')
  assert.equal(matchProviderSurfaceAffinity(pPri, undefined), 'none')

  const seenQ: Array<{ pluginId: string; input: PluginSearchQuery }> = []
  const mkProv = (pluginId: string, count: number, baseScore: number, surfaces?: readonly string[]) => ({
    pluginId,
    impl: {
      ...(surfaces ? { meta: { surfaces } } : {}),
      search: (input: PluginSearchQuery) => {
        seenQ.push({ pluginId, input })
        return Array.from({ length: count }, (_, i) => ({ id: `${pluginId}-${i}`, title: `${pluginId} ${i}`, target: `screen:${pluginId}/${i}`, score: baseScore - i }))
      },
    },
  })
  const affProvs = [mkProv('ext:neutral', 15, 100), mkProv('ext:domain', 15, 70, ['screen', 'models']), mkProv('ext:primary', 60, 100)]
  const ftsCalls: Array<{ query: string; options?: Record<string, unknown> }> = []
  const affDeps = {
    conversations: {
      search: async (query: string, opts?: Record<string, unknown>) => {
        ftsCalls.push({ query, options: opts })
        return opts?.conversationId === 42
          ? { hits: [{ conversationId: 42, entryId: 10, title: 'A', snippet: 'h1' }, { conversationId: 42, entryId: 11, title: 'A', snippet: 'h2' }], hasMore: false }
          : { hits: [{ conversationId: 99, entryId: 1, title: 'G', snippet: 'g1' }, { conversationId: 42, entryId: 10, title: 'A', snippet: 'h1' }, { conversationId: 100, entryId: 2, title: 'G2', snippet: 'g2' }], hasMore: false }
      },
    },
    plugins: { consumeCapability: () => affProvs as never },
  }

  const normal = await runOmniboxSearch(affDeps, { q: 'n', conversationId: 42, surface: 'screen', pluginId: 'ext:primary', screenId: 'editor', entityId: 'doc-9', surfaceParams: JSON.stringify({ view: 'split' }) })
  assert.equal(normal.pluginItems.filter((i) => i.pluginId === 'ext:primary').length, OMNIBOX_PRIMARY_PROVIDER_LIMIT)
  assert.equal(normal.pluginItems.filter((i) => i.pluginId === 'ext:domain').length, 8)
  assert.equal(normal.pluginItems.filter((i) => i.pluginId === 'ext:neutral').length, 8)
  assert.equal(normal.pluginItems[0]!.contextMatch, 'primary'); assert.equal(normal.pluginItems[12]!.contextMatch, 'domain'); assert.equal(normal.pluginItems[20]!.contextMatch, undefined)
  assert.deepEqual(seenQ.find((c) => c.pluginId === 'ext:primary')!.input.surface, { kind: 'screen', conversationId: 42, pluginId: 'ext:primary', screenId: 'editor', entityId: 'doc-9', params: { view: 'split' } })
  assert.deepEqual(normal.messages.map((m) => `${m.conversationId}:${m.entryId}`), ['42:10', '42:11', '99:1', '100:2'])

  seenQ.length = 0; ftsCalls.length = 0
  const ctxScr = await runOmniboxSearch(affDeps, { q: 'n', surface: 'screen', pluginId: 'ext:primary', contextOnly: true })
  assert.equal(ftsCalls.length, 0); assert.equal(seenQ.some((c) => c.pluginId === 'ext:neutral'), false)
  assert.equal(ctxScr.pluginItems.filter((i) => i.pluginId === 'ext:primary').length, 16)
  assert.equal((await runOmniboxSearch(affDeps, { q: 'n', limit: 40, surface: 'screen', pluginId: 'ext:primary' })).pluginItems.filter((i) => i.pluginId === 'ext:primary').length, 40)
  assert.equal((await runOmniboxSearch(affDeps, { q: 'n', limit: 100, surface: 'screen', pluginId: 'ext:primary', contextOnly: true })).pluginItems.filter((i) => i.pluginId === 'ext:primary').length, OMNIBOX_MAX_ITEMS_PER_PLUGIN)

  ftsCalls.length = 0
  const ctxConv = await runOmniboxSearch(affDeps, { q: 'n', surface: 'conversation', conversationId: 42, contextOnly: true })
  assert.equal(ftsCalls.length, 1); assert.equal(ftsCalls[0]!.options?.conversationId, 42)
  assert.deepEqual(ctxConv.messages.map((m) => `${m.conversationId}:${m.entryId}`), ['42:10', '42:11'])
  for (const [surface, profileId] of [['overview', undefined], ['agent', undefined], ['agent', 'architect']] as const) {
    ftsCalls.length = 0
    await runOmniboxSearch(affDeps, { q: 'n', surface, ...(profileId ? { profileId } : {}), contextOnly: true })
    assert.equal(ftsCalls[0]!.options?.profileId, profileId)
  }
})

test('runOmniboxSuggest & GET /api/omnibox/suggest: affinity filtering, sorting, isolation, redaction, and disable lifecycle', async (t) => {
  const SECRET = 'sk-suggest-secret-999'
  const redact = (s: string) => s.replaceAll(SECRET, '[REDACTED]')
  let slowAborted = false; let unrelatedCalled = false
  const providers: Array<{ pluginId: string; impl: PluginSearchProvider }> = [
    { pluginId: 'p:domain-a', impl: { meta: { surfaces: ['screen', 'models'] }, search: () => [], suggest: () => [{ id: 'd-tie', title: `A ${SECRET}`, target: `screen:p:domain-a/v?s=${SECRET}`, score: 80 }, { id: 'd-high', title: 'High', target: 'screen:p:domain-a/high', score: 99 }] } },
    { pluginId: 'p:domain-b', impl: { meta: { surfaces: ['screen'] }, search: () => [], suggest: () => [{ id: 'd-tie', title: 'B Tie', target: 'screen:p:domain-b/tie', score: 80 }] } },
    { pluginId: 'p:domain-no-suggest', impl: { meta: { surfaces: ['screen'] }, search: () => [] } },
    { pluginId: 'p:primary', impl: { search: () => [], suggest: () => [{ id: 'p-1', title: 'Pri', target: 'screen:p:primary/new', score: 30 }] } },
    { pluginId: 'p:unrelated', impl: { meta: { surfaces: ['nodes'] }, search: () => [], suggest: () => { unrelatedCalled = true; return [] } } },
    { pluginId: 'p:slow-domain', impl: { meta: { surfaces: ['screen'] }, search: () => [], suggest: (_i, sig) => new Promise((r) => sig.addEventListener('abort', () => { slowAborted = true; r([]) }, { once: true })) } },
    { pluginId: 'p:throws-domain', impl: { meta: { surfaces: ['screen'] }, search: () => [], suggest: () => { throw new Error('boom') } } },
  ]
  const res = await runOmniboxSuggest(
    { plugins: { consumeCapability: () => providers as never } },
    { surface: 'screen', pluginId: 'p:primary', screenId: 'main', entityId: `ent-${SECRET}`, conversationId: 7, locale: 'en', surfaceParams: JSON.stringify({ token: SECRET, tab: 'all' }) },
    { redact, providerTimeoutMs: 30 },
  )
  assert.equal(unrelatedCalled, false); assert.equal(slowAborted, true)
  assert.deepEqual(res.failedPlugins, ['p:slow-domain', 'p:throws-domain'])
  assert.deepEqual(res.items.map((i) => `${i.id}:${i.contextMatch}`), ['p:primary/p-1:primary', 'p:domain-a/d-high:domain', 'p:domain-a/d-tie:domain', 'p:domain-b/d-tie:domain'])
  assert.equal(res.surface.entityId, 'ent-[REDACTED]'); assert.deepEqual(res.surface.params, { token: '[REDACTED]', tab: 'all' })
  assert.equal(JSON.stringify(res).includes(SECRET), false)

  // HTTP end-to-end suggest + disable lifecycle
  const kernel = await openTestRuntime(t, { prefix: 'helmx-omnibox-suggest-' })
  kernel.stash.addRedaction(SECRET)
  await kernel.plugins.register({
    id: 'demo:tiers', name: 'Demo Tiers',
    definePlugin(ctx) {
      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { surfaces: ['models'] }, search: () => [],
        suggest: (inp: PluginSearchSuggestQuery) => [{ id: 'tier-fast', kind: 'setting', title: `Fast (${inp.surface.params?.mode ?? 'd'})`, target: 'screen:demo:tiers/m', score: 85 }],
      })
    },
  })
  const http = await apiCall<OmniboxSuggestResponse>(kernel, 'GET', `/api/omnibox/suggest?surface=models&surfaceParams=${encodeURIComponent(JSON.stringify({ mode: SECRET }))}`)
  assert.equal(http.status, 200); assert.equal(http.body.items[0]!.contextMatch, 'domain'); assert.equal(JSON.stringify(http.body).includes(SECRET), false)
  const suggest = (input: unknown) => kernel.plugins.invokeAction('core:omnibox', 'suggest', input)
  assert.deepEqual(await suggest({ surface: 'models', surfaceParams: JSON.stringify({ mode: SECRET }) }), http.body)
  const cancelled = await kernel.plugins.invokeAction('core:omnibox', 'suggest', { surface: 'models' }, { signal: AbortSignal.abort() })
  assert.deepEqual(cancelled, { surface: { kind: 'models' }, items: [], failedPlugins: ['demo:tiers'] })
  for (const input of [{}, { surface: 'bad' }, { surface: 'models', surfaceParams: '{"constructor":"x"}' }]) {
    await rejectsCode(suggest(input), 'validation_error', 400)
  }
  await kernel.plugins.disable('demo:tiers')
  assert.deepEqual(await suggest({ surface: 'models' }), { surface: { kind: 'models' }, items: [] })
  assert.deepEqual((await apiCall<OmniboxSuggestResponse>(kernel, 'GET', '/api/omnibox/suggest?surface=models')).body.items, [])
})
