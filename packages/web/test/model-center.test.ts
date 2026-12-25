import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { act } from 'react'
import { renderToStaticMarkup, renderToString } from 'react-dom/server'
import type { ModelProvidersRefreshResult, ModelProviderSummary, ProviderConfig } from '@helmx/protocol'
import { actClick, actType, buttonByText, ensureHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { jsonOk, withApiStubs, withFetchStub } from './helpers/fetch-stub.js'
import { clickCategoryTab, withTestStore } from './helpers/center-harness.js'
import { assetsApi, type ModelDescriptor } from '../src/lib/api.js'
import { ModelCard } from '../src/models/ModelCard.js'
import { ModelCenter } from '../src/models/ModelCenter.js'
import {
  buildDefaultProviders, buildMergedProviders, buildProviderCategoryCounts,
  filterProviders, isProviderFilterEligible, listProviderDefaultCandidates, parseCustomModelIds, sortProvidersConfiguredFirst,
  summarizeCardModels, validateProviderDialogDraft, type ProviderItem,
} from '../src/models/model-center-model.js'
import { ModelDetailDialog } from '../src/models/ModelDetailDialog.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { deferred } from './helpers/fixtures.js'

ensureHappyDom()

const e = React.createElement
const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const DEFAULT_PROVIDERS = buildDefaultProviders(enT)
const EMOJI_RE = /[\u{1F300}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u
const ASSET_ARRAY_PATHS = new Set(['/api/credentials', '/api/skills', '/api/profiles', '/api/models', '/api/providers', '/api/actions'])

const renderHtml = (el: React.ReactElement, storeOpts?: Parameters<typeof makeTestStore>[0], asString = false): string => {
  const tree = e(HostStoreProviders, { value: makeTestStore(storeOpts) }, el)
  return asString ? renderToString(tree) : renderToStaticMarkup(tree)
}

const withModelCenter = (...[element, overrides, run]: Parameters<typeof withTestStore<void>>) =>
  withTestStore(element, overrides, async (mounted) => {
    try { await run(mounted) } finally { localStorage.removeItem('helmx:locale') }
  })

const makeModel = (provider: string, modelId: string, extra: Partial<ModelDescriptor> = {}): ModelDescriptor => ({
  id: `${provider}/${modelId}`, provider, modelId, available: true, thinkingLevels: ['off'], ...extra,
})

const assertMatches = (text: string, patterns: ReadonlyArray<string | RegExp>) => {
  for (const p of patterns) {
    if (typeof p === 'string') assert.ok(text.includes(p), `missing: ${p}`)
    else assert.match(text, p)
  }
}

const magpieCatalog = (modelCount = 5): ModelProviderSummary[] => [{
  id: 'magpie', name: 'Magpie', modelCount, dynamic: true,
  baseUrl: 'http://127.0.0.1:3425/v1', pluginId: 'builtin:magpie',
  authMethods: [{ type: 'api_key', label: 'Magpie gateway' }],
}]

// 1. Pure model tests

test('model-center-model: presets, custom validation, filter eligibility, fuzzy search, merging, tags & zh-CN localization', () => {
  const ids = DEFAULT_PROVIDERS.map((p) => p.id)
  for (const expected of ['anthropic', 'openai', 'deepseek', 'gemini', 'ollama', 'openrouter', 'mistral', 'groq']) {
    assert.ok(ids.includes(expected), expected)
  }
  assert.ok(!ids.includes('custom') && !ids.includes('magpie'))
  assert.ok(Boolean(DEFAULT_PROVIDERS.find((p) => p.id === 'ollama')?.baseUrl))
  assert.ok((DEFAULT_PROVIDERS.find((p) => p.id === 'anthropic')?.models?.length ?? 0) > 0)
  for (const p of DEFAULT_PROVIDERS) assert.equal(p.pluginId, undefined, p.id)

  assert.deepEqual(parseCustomModelIds('gpt-4o, claude-3\nqwen-72b, gpt-4o'), ['gpt-4o', 'claude-3', 'qwen-72b'])
  const checkGw = (id: string) => validateProviderDialogDraft({ isNewCustom: true, isCustom: true, providerId: id, customId: id, baseUrl: 'http://127.0.0.1:8000/v1', customModelsText: 'qwen-72b', apiKey: '', existingIds: [] }, enT).firstError
  assert.equal(checkGw('vllm-local'), null)
  for (const bad of ['BAD ID', 'new', 'defaults']) assert.notEqual(checkGw(bad), null, bad)

  assert.equal(isProviderFilterEligible({ id: 'openai', name: 'OpenAI', configured: false, modelsCount: 2 }, []), false)
  assert.equal(isProviderFilterEligible({ id: 'openai', name: 'OpenAI', configured: true, modelsCount: 1 }, [makeModel('openai', 'gpt-4o')]), true)

  const searchProviders: ProviderItem[] = [
    { id: 'anthropic', name: 'Anthropic', configured: true, modelsCount: 2, description: '前沿 Claude 系列大模型', models: [{ id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet', enabled: true }, { id: 'claude-3-5-haiku', name: 'Claude 3.5 Haiku', enabled: true }] },
    { id: 'openai', name: 'OpenAI', configured: false, modelsCount: 2, description: 'GPT-4o 与通用基座', models: [{ id: 'gpt-4o', name: 'GPT-4o', enabled: true }, { id: 'o1', name: 'o1 Reasoning', enabled: true }] },
  ]
  for (const [query, expected] of [['anthropic', ['anthropic']], ['OPENAI', ['openai']], ['sonnet', ['anthropic']], ['Reasoning', ['openai']], ['not-found-xyz', []]] as const) {
    assert.deepEqual(filterProviders(searchProviders, { query }).map((p) => p.id), [...expected], query)
  }

  // Disabled vs available decoupling
  const fauxMerged = buildMergedProviders(
    [{ id: 'faux', name: 'Faux', configured: false, modelsCount: 0 }],
    [{ id: 'faux', configured: false }],
    [],
    [
      makeModel('faux', 'faux-1', { label: 'Faux 1' }),
      makeModel('faux', 'faux-2', { disabled: true, label: 'Faux 2' }),
      makeModel('faux', 'faux-3', { available: false, disabled: true, label: 'Faux 3' }),
      makeModel('faux', 'faux-4', { available: false, label: 'Faux 4' }),
    ],
    undefined, enT,
  )
  const fauxById = new Map((fauxMerged.find((p) => p.id === 'faux')?.models ?? []).map((m) => [m.id, m.enabled]))
  assert.deepEqual([fauxById.get('faux-1'), fauxById.get('faux-2'), fauxById.get('faux-3'), fauxById.get('faux-4')], [true, false, false, true])

  // Credentials + custom gateways + remote catalog
  const mergedGw = buildMergedProviders(
    DEFAULT_PROVIDERS, [{ id: 'anthropic', configured: true }],
    [{ id: 'custom-vllm', protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', models: ['qwen-72b'], enabled: true, label: '本地 vLLM' }],
    [makeModel('anthropic', 'claude-3-7-sonnet', { thinkingLevels: ['high'], label: 'Claude 3.7 Sonnet (Remote)' })],
    undefined, enT,
  )
  const anth = mergedGw.find((p) => p.id === 'anthropic')
  assert.deepEqual([anth?.configured, anth?.modelsCount, anth?.models?.[0]?.name], [true, 1, 'Claude 3.7 Sonnet (Remote)'])
  const vllm = mergedGw.find((p) => p.id === 'custom-vllm')
  assert.deepEqual([vllm?.name, vllm?.configured], ['本地 vLLM', true])

  const labeled = [makeModel('magpie', 'm/auto/sol', { label: 'GPT / Sol' })]
  const [provider] = buildMergedProviders([], [], [], labeled, [{ id: 'magpie', name: 'Magpie', modelCount: 1, authMethods: [] }], enT)
  assert.deepEqual(summarizeCardModels(provider!).previewNames, ['GPT / Sol'])
  assert.deepEqual(listProviderDefaultCandidates(provider, provider!.models!, labeled), [
    { id: 'magpie/m/auto/sol', label: 'GPT / Sol (m/auto/sol)' },
  ])

  // Context window & thinking tags
  const tagged = buildMergedProviders(
    [{ id: 'magpie', name: 'Magpie', configured: true, modelsCount: 0 }], [{ id: 'magpie', configured: true }], [],
    [
      makeModel('magpie', 'glm-4.6', { thinkingLevels: ['off', 'high'], contextWindow: 200_000, label: 'GLM 4.6' }),
      makeModel('magpie', 'kimi-k2', { thinkingLevels: ['off', 'low'], label: 'Kimi K2' }),
      makeModel('magpie', 'qwen3-coder', { contextWindow: 1_000_000, label: 'Qwen3 Coder' }),
      makeModel('magpie', 'plain-mini', { label: 'Plain Mini' }),
    ],
    undefined, enT,
  )
  const tagById = new Map((tagged.find((p) => p.id === 'magpie')?.models ?? []).map((m) => [m.id, m.tags]))
  assert.deepEqual(tagById.get('glm-4.6'), ['Thinking models', '200k context'])
  assert.deepEqual(tagById.get('kimi-k2'), ['Thinking models'])
  assert.deepEqual(tagById.get('qwen3-coder'), ['1.0M context'])
  assert.equal(tagById.get('plain-mini'), undefined)

  // Zero-model dynamic catalog stays listed
  const emptyDyn = buildMergedProviders([], [], [], [], [{ id: 'empty-dynamic', name: 'Empty Dynamic', modelCount: 0, dynamic: true, baseUrl: 'http://127.0.0.1:9001', authMethods: [{ type: 'api_key', label: 'API Key' }] }], enT)
  assert.deepEqual([emptyDyn.length, emptyDyn[0]?.id, emptyDyn[0]?.dynamic, emptyDyn[0]?.baseUrl, emptyDyn[0]?.configured], [1, 'empty-dynamic', true, 'http://127.0.0.1:9001', false])

  // zh-CN presets & merged descriptions/tags/tabs
  const zhAnth = buildDefaultProviders(zhT).find((p) => p.id === 'anthropic')
  assert.equal(zhAnth?.description, 'Claude 系列前沿模型，支持超长上下文窗口与深度逻辑推理。')
  assert.deepEqual(zhAnth?.models?.[0]?.tags, ['混合推理', '代码', '200K'])
  const zhMerged = buildMergedProviders([{ id: 'magpie', name: 'Magpie', configured: false, modelsCount: 0 }], [{ id: 'magpie', configured: true }], [], [makeModel('magpie', 'glm-4.6', { thinkingLevels: ['off', 'high'], contextWindow: 200_000, label: 'GLM 4.6' })], undefined, zhT)
  assert.deepEqual(zhMerged.find((p) => p.id === 'magpie')?.models?.[0]?.tags, ['思考模型', '200k 上下文'])
  const zhDyn = buildMergedProviders([], [], [], [], [{ id: 'dyn-x', name: 'DynX', modelCount: 0, dynamic: true, authMethods: [] }], zhT)
  assert.equal(zhDyn.find((p) => p.id === 'dyn-x')?.description, '支持动态模型目录刷新的大语言模型供应商。')
})

// 2. ModelCard, ModelDetailDialog & ModelCenter SSR tests

test('ModelCard & ModelDetailDialog SSR: configured/unconfigured cards, drawer forms, and zero Emoji', () => {
  const dsHtml = renderHtml(e(ModelCard, {
    provider: { id: 'deepseek', name: 'DeepSeek', type: 'commercial', configured: true, modelsCount: 2, description: '深度求索 R1 与通用基座。', models: [{ id: 'deepseek-reasoner', name: 'DeepSeek R1', enabled: true }, { id: 'deepseek-chat', name: 'DeepSeek V3', enabled: true }] },
    selected: false, onSelect: () => {},
  }))
  assertMatches(dsHtml, [
    /class="[^"]*helmx-select-card[^"]*"/, /class="[^"]*helmx-select-card-header[^"]*"/, 'DeepSeek',
    /class="[^"]*mono[^"]*"[^>]*>deepseek<\/span>/, /helmx-select-card-status[\s\S]*?helmx-status-light-done[\s\S]*?status-dot-done[\s\S]*?Configured/,
    '深度求索 R1 与通用基座。', '2 models available',
  ])
  assert.ok(!dsHtml.split('helmx-select-card-status')[0]!.includes('helmx-status-light'))
  assert.doesNotMatch(dsHtml, EMOJI_RE)

  const ollamaHtml = renderHtml(e(ModelCard, {
    provider: { id: 'ollama', name: 'Ollama', type: 'local', configured: false, modelsCount: 3, description: '本地模型运行环境。' },
    selected: true, onSelect: () => {},
  }))
  assertMatches(ollamaHtml, [/class="[^"]*is-selected[^"]*"/, 'aria-pressed="true"', /helmx-status-light-pending[\s\S]*?Not configured/, '3 models available'])
  assert.doesNotMatch(ollamaHtml, EMOJI_RE)

  const drawerHtml = renderHtml(e(ModelDetailDialog, {
    provider: {
      id: 'openai', name: 'OpenAI', type: 'commercial', configured: true, modelsCount: 2, baseUrl: 'https://api.openai.com/v1',
      models: [{ id: 'gpt-4o', name: 'GPT-4o', tags: ['Multimodal', '128K'], enabled: true }, { id: 'o1', name: 'o1 Reasoning', tags: ['Deep reasoning'], enabled: false }],
    },
    open: true, inline: true, onClose: () => {},
  }))
  assertMatches(drawerHtml, [
    'OpenAI', /class="[^"]*helmx-mono-id-code[^"]*"[^>]*>openai<\/code>/, 'API key', 'type="password"',
    'placeholder="Configured (leave empty to keep unchanged)"', 'Endpoint', 'https://api.openai.com/v1',
    'built in and cannot be changed', 'Models and routing control', 'aria-label="Select enabled models"',
    'helmx-toggle-chip-group', 'helmx-toggle-chip', 'role="checkbox"', 'GPT-4o', 'Multimodal',
    'Enable all', 'Disable all', 'Save configuration', 'Test connection',
  ])
  assert.doesNotMatch(drawerHtml, /id="model-drawer-base-url"|mchip-check/)
  assert.doesNotMatch(drawerHtml, EMOJI_RE)

  const groqHtml = renderHtml(e(ModelDetailDialog, {
    provider: { id: 'groq', name: 'Groq', type: 'commercial', configured: false, modelsCount: 1, models: [{ id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', enabled: true }] },
    open: true, inline: true, onClose: () => {},
  }))
  assertMatches(groqHtml, ['placeholder="Enter API key"', 'Not configured'])
  assert.doesNotMatch(groqHtml, EMOJI_RE)
})

test('ModelCenter SSR: en/zh-CN chrome, drawer deep-link, empty/split, defaults tab, and dynamic catalog plugin gateway', () => {
  const enHtml = renderHtml(e(ModelCenter, { inlineDialog: true }), {
    primaryTarget: { kind: 'models' },
    credentials: [{ id: 'anthropic', configured: true }, { id: 'deepseek', configured: true }],
  }, true)
  assertMatches(enHtml, [
    /class="[^"]*pane-title[^"]*"/, 'Models &amp; Credentials Center', /class="[^"]*screen-toolbar-bar[^"]*"/,
    /class="[^"]*segmented-control[^"]*"/, 'helmx-tab-count', 'Providers</span>', 'Global default',
    /class="[^"]*search-box-toolbar[^"]*search-box-sm[^"]*"/, 'placeholder="Search provider name, ID or included models..."',
    /class="[^"]*helmx-card-grid[^"]*"/, 'Anthropic', 'OpenAI', 'DeepSeek', 'Ollama',
  ])
  const refreshPos = enHtml.indexOf('Refresh catalog')
  assert.ok(refreshPos > 0 && enHtml.indexOf('Add custom gateway') > refreshPos)
  assert.doesNotMatch(enHtml, /model-center-tabs/)
  assert.doesNotMatch(enHtml, EMOJI_RE)

  const drawerOpenHtml = renderHtml(e(ModelCenter, { inlineDialog: true }), { primaryTarget: { kind: 'models', providerId: 'anthropic' }, credentials: [{ id: 'anthropic', configured: true }] }, true)
  assertMatches(drawerOpenHtml, [/class="[^"]*helmx-modal[^"]*"/, 'Claude 3.7 Sonnet', 'Hybrid reasoning', 'API key', 'Test connection'])
  assert.doesNotMatch(drawerOpenHtml, EMOJI_RE)

  const emptySplitHtml = renderHtml(e(ModelCenter, { providers: [], isSplit: true, inlineDialog: true }), { primaryTarget: { kind: 'models' } }, true)
  assertMatches(emptySplitHtml, ['No matching providers', 'is-split'])
  assert.doesNotMatch(emptySplitHtml, EMOJI_RE)

  const defaultsHtml = renderHtml(e(ModelCenter, { inlineDialog: true }), {
    primaryTarget: { kind: 'models', tab: 'defaults' },
    models: [makeModel('anthropic', 'claude-3-7-sonnet', { thinkingLevels: ['off', 'low', 'high'] }), makeModel('openai', 'gpt-4o')],
  }, true)
  assertMatches(defaultsHtml, [
    'Global model rules', 'The inheritance chain for new conversations', 'Save global defaults',
    'aria-label="Global default model"', 'aria-label="Global compaction model"',
    'Not set (inherits system baseline)', 'Not set (use current conversation model)',
    'helmx-model-picker-field', 'helmx-model-picker-trigger', 'composer-model-button',
  ])
  assert.doesNotMatch(defaultsHtml, /class="[^"]*helmx-modal[^"]*"/)
  assert.doesNotMatch(defaultsHtml, EMOJI_RE)

  // Plugin gateway catalog SSR
  const magpieOpts = { primaryTarget: { kind: 'models' as const, providerId: 'magpie' } }
  assert.doesNotMatch(renderHtml(e(ModelCenter, { inlineDialog: true }), magpieOpts, true), /Magpie/)
  const merged = buildMergedProviders(DEFAULT_PROVIDERS, [], [], [], magpieCatalog(5), enT)
  const magpie = merged.find((p) => p.id === 'magpie')
  assert.deepEqual([magpie?.pluginId, magpie?.dynamic, magpie?.modelsCount], ['builtin:magpie', true, 5])
  const magpieHtml = renderHtml(e(ModelCenter, { providers: merged, inlineDialog: true }), magpieOpts, true)
  assertMatches(magpieHtml, ['Magpie', 'Dynamic sync', 'Refresh catalog'])
  assert.doesNotMatch(magpieHtml, EMOJI_RE)

  // zh-CN locale
  const zhHtml = renderHtml(e(ModelCenter, { inlineDialog: true }), { locale: 'zh-CN', primaryTarget: { kind: 'models', providerId: 'anthropic' }, credentials: [{ id: 'anthropic', configured: true }] }, true)
  assertMatches(zhHtml, ['模型与凭证中心', '供应商</span>', '全局默认', '刷新目录', '已配置', '未配置', '3 个模型可用', 'Claude 系列前沿模型，支持超长上下文窗口与深度逻辑推理。', '混合推理', '凭证与连接设置', '模型清单与路由控制', '测试连接'])
  assert.doesNotMatch(zhHtml, EMOJI_RE)
})

// 3. Interactive ModelCenter tests

test('ModelCenter: GlobalDefaultsPanel saves compactionModel/ThinkingLevel; custom gateway save updates only target baseUrl; plugin gateway writes zero providers', async () => {
  const putBodies: Array<Record<string, unknown>> = []
  await withFetchStub(
    async (input, init) => {
      const path = String(input)
      if (path === '/api/models/providers' || ASSET_ARRAY_PATHS.has(path)) return jsonOk([])
      if (path === '/api/models/default' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        putBodies.push(body)
        return jsonOk({ ok: true, defaultModel: body['model'] ?? '', defaultThinkingLevel: body['thinkingLevel'] ?? '', modelThinkingLevels: body['modelThinkingLevels'] ?? {}, defaultCompactionModel: body['compactionModel'] ?? '', defaultCompactionThinkingLevel: body['compactionThinkingLevel'] ?? '' })
      }
      if (path === '/api/models/default') return jsonOk({ defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'high', defaultCompactionModel: 'openai/gpt-4o-mini', defaultCompactionThinkingLevel: 'low' })
      return jsonOk({ ok: true })
    },
    async () => {
      await withModelCenter(e(ModelCenter, { inlineDialog: true }), {
        primaryTarget: { kind: 'models', tab: 'defaults' },
        models: [makeModel('anthropic', 'claude-3-7-sonnet', { thinkingLevels: ['off', 'low', 'high'] }), makeModel('openai', 'gpt-4o-mini', { thinkingLevels: ['off', 'low', 'medium'] })],
        modelDefaults: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'high', defaultCompactionModel: 'openai/gpt-4o-mini', defaultCompactionThinkingLevel: 'low' },
      }, async (m) => {
        assertMatches(m.container.textContent ?? '', ['Compaction:', 'openai/gpt-4o-mini'])
        assertMatches(m.container.querySelector('#model-defaults-model')!.textContent ?? '', ['claude-3-7-sonnet', 'high'])
        assertMatches(m.container.querySelector('#model-defaults-compaction-model')!.textContent ?? '', ['gpt-4o-mini', 'low'])
        await actClick(buttonByText(m.container, 'Save global defaults')!)
        assert.deepEqual(putBodies, [{ model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', compactionModel: 'openai/gpt-4o-mini', compactionThinkingLevel: 'low', modelThinkingLevels: {} }])
      })
    },
  )

  const gateways: ProviderConfig[] = [
    { id: 'my-gateway', protocol: 'openai', baseUrl: 'http://10.0.0.8:8000/v1', models: ['gw-model'], label: 'My Gateway', enabled: true },
    { id: 'other-gateway', protocol: 'anthropic', baseUrl: 'https://other.example.com/v1', models: ['other-model'], enabled: true },
  ]
  const gwPuts: Array<{ providers: ProviderConfig[] }> = []
  let rejectGatewaySave = true
  const mountFetches = new Set<string>()
  await withFetchStub(
    async (input, init) => {
      const path = String(input)
      if (init?.method === 'PUT' && path === '/api/providers') {
        gwPuts.push(JSON.parse(String(init.body)) as { providers: ProviderConfig[] })
        if (rejectGatewaySave) return jsonOk({ error: { code: 'invalid_provider', message: 'Gateway endpoint rejected' } }, 400)
      }
      if (path === '/api/models/providers') { mountFetches.add(path); return jsonOk([]) }
      if (ASSET_ARRAY_PATHS.has(path)) return jsonOk([])
      if (path === '/api/models/default') return jsonOk({})
      return jsonOk({ ok: true })
    },
    async () => {
      await withModelCenter(e(ModelCenter, { inlineDialog: true }), { providers: gateways, primaryTarget: { kind: 'models', providerId: 'my-gateway' } }, async (m) => {
        await waitForCondition(() => mountFetches.has('/api/models/providers'))
        await act(async () => {})
        const input = m.container.querySelector<HTMLInputElement>('input#model-drawer-base-url')!
        assert.equal(input.value, 'http://10.0.0.8:8000/v1')
        await actType(input, 'http://192.168.1.5:9000/v1')
        const save = buttonByText(m.container, 'Save configuration')!
        await actClick(save)
        assert.match(m.container.querySelector('.callout-error')?.textContent ?? '', /Gateway endpoint rejected/)
        assert.deepEqual(m.store.getNotices(), [])

        rejectGatewaySave = false
        await actClick(save)
        assert.equal(gwPuts.length, 2)
        const updated = gwPuts[1]!.providers.find((g) => g.id === 'my-gateway')
        const untouched = gwPuts[1]!.providers.find((g) => g.id === 'other-gateway')
        assert.deepEqual([updated?.baseUrl, updated?.protocol, untouched?.baseUrl, untouched?.protocol], ['http://192.168.1.5:9000/v1', 'openai', 'https://other.example.com/v1', 'anthropic'])
      })
    },
  )

  const cat = magpieCatalog(3)
  const merged = buildMergedProviders(DEFAULT_PROVIDERS, [], [], [], cat, enT)
  const writes: string[] = []
  await withFetchStub(
    async (input, init) => {
      const path = String(input)
      if (init?.method === 'PUT' || init?.method === 'POST') writes.push(`${init.method} ${path}`)
      if (path === '/api/models/providers') return jsonOk(cat)
      return jsonOk(path === '/api/models/default' ? {} : { ok: true })
    },
    async () => {
      await withModelCenter(e(ModelCenter, { providers: merged, inlineDialog: true }), { primaryTarget: { kind: 'models', providerId: 'magpie' } }, async (m) => {
        assert.ok(m.container.querySelector('input#model-drawer-base-url') === null)
        assert.match(m.container.textContent ?? '', /This endpoint is managed by the configuration of plugin builtin:magpie/)
        await actClick(buttonByText(m.container, 'Save configuration')!)
        assert.equal(writes.filter((w) => w.includes('/api/providers')).length, 0)
      })
    },
  )
})

test('ModelCenter keeps the current navigation when a custom gateway mutation settles after leaving its dialog', async () => {
  const pendingCreate = deferred<Response>()
  const pendingDelete = deferred<Response>()
  const gateway: ProviderConfig = { id: 'existing-gateway', protocol: 'openai', baseUrl: 'https://example.com/v1', models: ['model'], enabled: true }
  let writes = 0
  await withFetchStub(async (input, init) => {
    const path = String(input)
    if (path === '/api/providers' && init?.method === 'PUT') return ++writes === 1 ? pendingCreate.promise : pendingDelete.promise
    return jsonOk(path === '/api/models/default' ? {} : [])
  }, () => withModelCenter(e(ModelCenter, { inlineDialog: true }), {
    primaryTarget: { kind: 'models', providerId: 'new' }, providers: [gateway],
    actionOverrides: { refreshAssets: async () => {} },
  }, async ({ container, store }) => {
    await actType(container.querySelector<HTMLInputElement>('#model-drawer-custom-id'), 'test-gateway')
    await actType(container.querySelector<HTMLInputElement>('#model-drawer-base-url'), 'https://example.com/v1')
    await actType(container.querySelector<HTMLTextAreaElement>('#model-drawer-custom-models'), 'test-model')
    await actClick(buttonByText(container, 'Create gateway'))
    assert.equal(writes, 1)
    await act(async () => { store.actions.openTarget({ kind: 'models', providerId: gateway.id }) })
    await act(async () => pendingCreate.resolve(jsonOk({ ok: true })))
    await waitForCondition(() => store.getNotices().length === 1)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'models', providerId: gateway.id })
    assert.match(store.getNotices()[0]?.title ?? '', /test-gateway/)

    await actClick(buttonByText(container, 'Delete gateway'))
    await actClick(buttonByText(container, 'Confirm deletion'))
    assert.equal(writes, 2)
    await act(async () => { store.actions.openTarget({ kind: 'models', providerId: 'openai' }) })
    await act(async () => pendingDelete.resolve(jsonOk({ ok: true })))
    await waitForCondition(() => store.getNotices().length === 2)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'models', providerId: 'openai' })
    assert.match(store.getNotices()[1]?.title ?? '', /existing-gateway/)
  }))
})

test('ModelCenter reports catalogue refresh diagnostics and uses a single line for success', async () => {
  let result: ModelProvidersRefreshResult = { aborted: false, errors: { magpie: 'Gateway unavailable' }, models: [], providers: [], providerCatalog: magpieCatalog() }
  await withApiStubs(assetsApi, { refreshModels: async () => result }, () =>
    withModelCenter(e(ModelCenter), {
      primaryTarget: { kind: 'models' }, actionOverrides: { refreshAssets: async () => {} },
    }, async ({ container, store }) => {
      const refresh = buttonByText(container, 'Refresh catalog')!
      await actClick(refresh)
      assert.equal(store.getNotices().length, 1)
      assert.equal(store.getNotices()[0]?.level, 'error')
      assert.equal(store.getNotices()[0]?.body, 'magpie: Gateway unavailable')

      result = { ...result, aborted: true, errors: {} }
      await actClick(refresh)
      assert.equal(store.getNotices().length, 2)
      assert.equal(store.getNotices()[1]?.level, 'error')
      assert.match(store.getNotices()[1]?.title ?? '', /refresh was cancelled/)

      result = { ...result, aborted: false }
      await actClick(refresh)
      assert.equal(store.getNotices().length, 3)
      const { level, title, body } = store.getNotices()[2]!
      assert.deepEqual({ level, title, body }, { level: 'success', title: 'Model catalog refreshed', body: undefined })
    }))
})

test('ModelCenter: All/Configured filter pills, first-3 model preview, unified callout, and live locale switch', async () => {
  const customList: ProviderItem[] = [
    { id: 'unconfigured-first', name: 'Beta 未配置', configured: false, modelsCount: 1, models: [{ id: 'beta-1', name: 'Beta 1', enabled: true }] },
    {
      id: 'anthropic', name: 'Anthropic', configured: true, modelsCount: 4,
      models: [
        { id: 'anthropic/claude-opus-4', name: 'anthropic/claude-opus-4', enabled: true },
        { id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet', enabled: true },
        { id: 'claude-3-5-haiku', name: 'Claude 3.5 Haiku', enabled: true },
        { id: 'claude-3-opus', name: 'Claude 3 Opus', enabled: true },
      ],
    },
  ]

  assert.deepEqual(buildProviderCategoryCounts(customList), { all: 2, configured: 1 })
  assert.deepEqual(filterProviders(customList, { statusTab: 'configured' }).map((p) => p.id), ['anthropic'])
  assert.deepEqual(summarizeCardModels(customList[1]!, 3), { previewNames: ['claude-opus-4', 'Claude 3.7 Sonnet', 'Claude 3.5 Haiku'], remainingCount: 1 })
  assert.equal(sortProvidersConfiguredFirst(customList)[0]?.id, 'anthropic')

  const cardHtml = renderHtml(e(ModelCard, { provider: customList[1]!, onSelect: () => {} }))
  assertMatches(cardHtml, ['claude-opus-4', 'Claude 3.7 Sonnet', 'Claude 3.5 Haiku', '+1'])
  assert.ok(!cardHtml.includes('Claude 3 Opus') && !cardHtml.includes('style='))

  await withFetchStub(async () => jsonOk({}), async () => {
    await withModelCenter(e(ModelCenter, { providers: customList, inlineDialog: true }), { locale: 'en', primaryTarget: { kind: 'models' } }, async ({ container, store }) => {
      const before = [...container.querySelectorAll('.helmx-select-card')]
      assert.equal(before.length, 2)
      assert.match(before[0]?.textContent ?? '', /Anthropic/)

      const pills = [...container.querySelectorAll('.tabs-pills [role="tab"]')]
      assert.ok(pills.length > 0)
      for (const pill of pills) {
        const controlsId = pill.getAttribute('aria-controls')!
        assert.ok(controlsId.length > 0)
        assert.equal(container.querySelector(`[id="${CSS.escape(controlsId)}"]`)?.getAttribute('role'), 'tabpanel')
      }

      await clickCategoryTab(container, 'Configured')
      const after = [...container.querySelectorAll('.helmx-select-card')]
      assert.equal(after.length, 1)
      assert.match(after[0]?.textContent ?? '', /Anthropic/)

      const drawerHtml = renderToStaticMarkup(e(HostStoreProviders, { value: store }, e(ModelDetailDialog, { provider: customList[1]!, open: true, inline: true, onClose: () => {} })))
      assert.ok(drawerHtml.includes('btn btn-ghost btn-icon-sm') && !drawerHtml.includes('callout--'))

      assertMatches(container.textContent ?? '', ['Models & Credentials Center', 'Global default'])
      await act(async () => { store.setLocale('zh-CN') })
      assertMatches(container.textContent ?? '', ['模型与凭证中心', '全局默认'])
      await act(async () => { store.setLocale('en') })
      assert.match(container.textContent ?? '', /Models & Credentials Center/)
    })
  })
})

test('ModelCenter(isSplit=true):「配置插件」与「全局默认」跳转保持右侧分屏面板，不替换主屏', async () => {
  await withFetchStub(
    async (input) => {
      const path = String(input)
      if (path === '/api/models/providers' || ASSET_ARRAY_PATHS.has(path)) return jsonOk([])
      if (path === '/api/models/default') return jsonOk({})
      return jsonOk({ ok: true })
    },
    async () => {
      const merged = buildMergedProviders(DEFAULT_PROVIDERS, [], [], [], magpieCatalog(2), enT)
      const primary = { kind: 'conversation' as const, conversationId: 42 }
      const center = e(ModelCenter, { isSplit: true, inlineDialog: true, providers: merged })
      const storeOptions = { primaryTarget: primary, rightTarget: { kind: 'models', providerId: 'magpie' } } as const
      for (const [label, target] of [
        ['Configure plugin builtin:magpie', { kind: 'plugins', pluginId: 'builtin:magpie' }],
        ['All defaults', { kind: 'models', tab: 'defaults' }],
      ] as const) {
        await withTestStore(center, storeOptions, async ({ container, store }) => {
          await actClick(buttonByText(container, label)!)
          const { primaryTarget, rightTarget } = store.zustand.getState().locationTargets
          assert.deepEqual(primaryTarget, primary)
          assert.deepEqual(rightTarget, target)
        })
      }
    },
  )
})
