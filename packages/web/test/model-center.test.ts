import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { act } from 'react'
import { renderToStaticMarkup, renderToString } from 'react-dom/server'
import type { ModelProviderSummary, ProviderConfig } from '@helmx/protocol'
import { actClick, actType, buttonByText, ensureHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { clickCategoryTab, mountWithTestStore } from './helpers/center-harness.js'
import type { ModelDescriptor } from '../src/lib/api.js'
import { ModelCard } from '../src/models/ModelCard.js'
import { ModelCenter } from '../src/models/ModelCenter.js'
import {
  buildDefaultProviders,
  buildMergedProviders,
  buildProviderCategoryCounts,
  buildProviderFilterTabs,
  filterProviders,
  isProviderFilterEligible,
  parseCustomModelIds,
  sortProvidersConfiguredFirst,
  summarizeCardModels,
  validateCustomGatewayInput,
  type ProviderItem,
} from '../src/models/model-center-model.js'
import { ModelDetailDrawer } from '../src/models/ModelDetailDrawer.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

ensureHappyDom()

const e = React.createElement
const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const DEFAULT_PROVIDERS = buildDefaultProviders(enT)
const EMOJI_REGEX =
  /[\u{1F300}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

const ASSET_ARRAY_PATHS = new Set([
  '/api/credentials',
  '/api/skills',
  '/api/profiles',
  '/api/models',
  '/api/providers',
  '/api/actions',
])

function renderHtml(
  element: React.ReactElement,
  storeOpts?: Parameters<typeof makeTestStore>[0],
  asString = false,
): string {
  const tree = e(HostStoreProviders, { value: makeTestStore(storeOpts) }, element)
  return asString ? renderToString(tree) : renderToStaticMarkup(tree)
}

function makeModel(
  provider: string,
  modelId: string,
  extra: Partial<ModelDescriptor> = {},
): ModelDescriptor {
  return {
    id: `${provider}/${modelId}`,
    provider,
    modelId,
    available: true,
    thinkingLevels: ['off'],
    ...extra,
  }
}

// 1. model-center-model pure-function tests
test('model-center-model: default provider list covers the 8 mainstream presets without a broken static custom placeholder', () => {
  const ids = DEFAULT_PROVIDERS.map((p) => p.id)
  for (const expected of ['anthropic', 'openai', 'deepseek', 'gemini', 'ollama', 'openrouter', 'mistral', 'groq']) {
    assert.equal(ids.includes(expected), true, expected)
  }
  assert.equal(ids.includes('custom'), false)
  assert.equal(Boolean(DEFAULT_PROVIDERS.find((p) => p.id === 'ollama')?.baseUrl), true)
  assert.equal((DEFAULT_PROVIDERS.find((p) => p.id === 'anthropic')?.models?.length ?? 0) > 0, true)

  assert.deepEqual(parseCustomModelIds('gpt-4o, claude-3\nqwen-72b, gpt-4o'), ['gpt-4o', 'claude-3', 'qwen-72b'])
  const checkGw = (id: string) =>
    validateCustomGatewayInput(
      { id, baseUrl: 'http://127.0.0.1:8000/v1', modelsText: 'qwen-72b', isNew: true, existingIds: [] },
      enT,
    )
  assert.equal(checkGw('vllm-local'), null)
  for (const bad of ['BAD ID', 'new', 'defaults']) assert.notEqual(checkGw(bad), null, bad)

  assert.equal(
    isProviderFilterEligible({ id: 'openai', name: 'OpenAI', configured: false, modelsCount: 2 }, []),
    false,
  )
  assert.equal(
    isProviderFilterEligible(
      { id: 'openai', name: 'OpenAI', configured: true, modelsCount: 1 },
      [makeModel('openai', 'gpt-4o')],
    ),
    true,
  )
})

test('model-center-model: static presets hardcode zero plugin providers (plugin gateways come only from the live backend catalog)', () => {
  for (const p of DEFAULT_PROVIDERS) assert.equal(p.pluginId, undefined, p.id)
  assert.equal(DEFAULT_PROVIDERS.some((p) => p.id === 'magpie'), false)
})

test('filterProviders: fuzzy multi-dimensional search (name, ID, description, included models; case-insensitive)', () => {
  const testProviders: ProviderItem[] = [
    {
      id: 'anthropic',
      name: 'Anthropic',
      configured: true,
      modelsCount: 2,
      description: '前沿 Claude 系列大模型',
      models: [
        { id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet', enabled: true },
        { id: 'claude-3-5-haiku', name: 'Claude 3.5 Haiku', enabled: true },
      ],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      configured: false,
      modelsCount: 2,
      description: 'GPT-4o 与通用基座',
      models: [
        { id: 'gpt-4o', name: 'GPT-4o', enabled: true },
        { id: 'o1', name: 'o1 Reasoning', enabled: true },
      ],
    },
  ]
  for (const [query, expected] of [
    ['anthropic', ['anthropic']],
    ['OPENAI', ['openai']],
    ['sonnet', ['anthropic']],
    ['Reasoning', ['openai']],
    ['not-found-xyz', []],
  ] as const) {
    assert.deepEqual(filterProviders(testProviders, { query }).map((p) => p.id), [...expected], query)
  }
})

test('buildMergedProviders: catalog-disabled models merge unchecked; enabled decouples from availability (credentials)', () => {
  const catalogModels = [
    makeModel('faux', 'faux-1', { label: 'Faux 1' }),
    makeModel('faux', 'faux-2', { disabled: true, label: 'Faux 2' }),
    makeModel('faux', 'faux-3', { available: false, disabled: true, label: 'Faux 3' }),
    makeModel('faux', 'faux-4', { available: false, label: 'Faux 4' }),
  ]
  const merged = buildMergedProviders(
    [{ id: 'faux', name: 'Faux', configured: false, modelsCount: 0 }],
    [{ id: 'faux', configured: false }],
    [],
    catalogModels,
    undefined,
    enT,
  )
  const byId = new Map((merged.find((p) => p.id === 'faux')?.models ?? []).map((m) => [m.id, m]))
  assert.equal(byId.get('faux-1')?.enabled, true)
  assert.equal(byId.get('faux-2')?.enabled, false)
  assert.equal(byId.get('faux-3')?.enabled, false)
  assert.equal(byId.get('faux-4')?.enabled, true)
})

test('buildMergedProviders: merges credentials, custom gateways and remote catalog models', () => {
  const gateways: ProviderConfig[] = [
    {
      id: 'custom-vllm',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      models: ['qwen-72b'],
      enabled: true,
      label: '本地 vLLM',
    },
  ]
  const merged = buildMergedProviders(
    DEFAULT_PROVIDERS,
    [{ id: 'anthropic', configured: true }],
    gateways,
    [makeModel('anthropic', 'claude-3-7-sonnet', { thinkingLevels: ['high'], label: 'Claude 3.7 Sonnet (Remote)' })],
    undefined,
    enT,
  )
  const anthropic = merged.find((p) => p.id === 'anthropic')
  assert.equal(anthropic?.configured, true)
  assert.equal(anthropic?.modelsCount, 1)
  assert.equal(anthropic?.models?.[0]?.name, 'Claude 3.7 Sonnet (Remote)')
  const vllm = merged.find((p) => p.id === 'custom-vllm')
  assert.equal(vllm?.name, '本地 vLLM')
  assert.equal(vllm?.configured, true)
})

test('buildMergedProviders: known context windows produce an "N context" tag after the thinking tag; unknown windows add none', () => {
  const catalogModels = [
    makeModel('magpie', 'glm-4.6', { thinkingLevels: ['off', 'high'], contextWindow: 200_000, label: 'GLM 4.6' }),
    makeModel('magpie', 'kimi-k2', { thinkingLevels: ['off', 'low'], label: 'Kimi K2' }),
    makeModel('magpie', 'qwen3-coder', { contextWindow: 1_000_000, label: 'Qwen3 Coder' }),
    makeModel('magpie', 'plain-mini', { label: 'Plain Mini' }),
  ]
  const merged = buildMergedProviders(
    [{ id: 'magpie', name: 'Magpie', configured: true, modelsCount: 0 }],
    [{ id: 'magpie', configured: true }],
    [],
    catalogModels,
    undefined,
    enT,
  )
  const byId = new Map((merged.find((p) => p.id === 'magpie')?.models ?? []).map((m) => [m.id, m]))
  assert.deepEqual(byId.get('glm-4.6')?.tags, ['Thinking models', '200k context'])
  assert.deepEqual(byId.get('kimi-k2')?.tags, ['Thinking models'])
  assert.deepEqual(byId.get('qwen3-coder')?.tags, ['1.0M context'])
  assert.equal(byId.get('plain-mini')?.tags, undefined)
})

test('model-center-model zh-CN: preset builders resolve descriptions and tags through the zh translator', () => {
  const anthropic = buildDefaultProviders(zhT).find((p) => p.id === 'anthropic')
  assert.equal(anthropic?.description, 'Claude 系列前沿模型，支持超长上下文窗口与深度逻辑推理。')
  assert.deepEqual(anthropic?.models?.[0]?.tags, ['混合推理', '代码', '200K'])
  assert.deepEqual(buildProviderFilterTabs(zhT).map((t) => t.label), ['全部', '已配置'])
  assert.deepEqual(buildProviderFilterTabs(enT).map((t) => t.label), ['All', 'Configured'])

  const merged = buildMergedProviders(
    [{ id: 'magpie', name: 'Magpie', configured: false, modelsCount: 0 }],
    [{ id: 'magpie', configured: true }],
    [],
    [makeModel('magpie', 'glm-4.6', { thinkingLevels: ['off', 'high'], contextWindow: 200_000, label: 'GLM 4.6' })],
    undefined,
    zhT,
  )
  assert.deepEqual(merged.find((p) => p.id === 'magpie')?.models?.[0]?.tags, ['思考模型', '200k 上下文'])

  const mergedDyn = buildMergedProviders(
    [],
    [],
    [],
    [],
    [{ id: 'dyn-x', name: 'DynX', modelCount: 0, dynamic: true, authMethods: [] }],
    zhT,
  )
  assert.equal(mergedDyn.find((p) => p.id === 'dyn-x')?.description, '支持动态模型目录刷新的大语言模型供应商。')
})

// 2. ModelCard SSR tests
test('ModelCard SSR: renders provider card header, badges, description and model-count pill with zero Emoji', () => {
  const html = renderHtml(
    e(ModelCard, {
      provider: {
        id: 'deepseek',
        name: 'DeepSeek',
        type: 'commercial',
        configured: true,
        modelsCount: 2,
        description: '深度求索 R1 与通用基座。',
        models: [
          { id: 'deepseek-reasoner', name: 'DeepSeek R1', enabled: true },
          { id: 'deepseek-chat', name: 'DeepSeek V3', enabled: true },
        ],
      },
      selected: false,
      onSelect: () => {},
    }),
  )
  for (const re of [
    /class="[^"]*helmx-select-card[^"]*"/,
    /class="[^"]*helmx-select-card-header[^"]*"/,
    /DeepSeek/,
    /class="[^"]*mono[^"]*"[^>]*>deepseek<\/span>/,
    /helmx-select-card-status[\s\S]*?helmx-status-light-done[\s\S]*?status-dot-done[\s\S]*?Configured/,
    /深度求索 R1 与通用基座。/,
    /2 models available/,
  ]) {
    assert.match(html, re)
  }
  assert.ok(!html.split('helmx-select-card-status')[0]!.includes('helmx-status-light'))
  assert.equal(EMOJI_REGEX.test(html), false)
})

test('ModelCard SSR: unconfigured and selected-state assertions', () => {
  const html = renderHtml(
    e(ModelCard, {
      provider: {
        id: 'ollama',
        name: 'Ollama',
        type: 'local',
        configured: false,
        modelsCount: 3,
        description: '本地模型运行环境。',
      },
      selected: true,
      onSelect: () => {},
    }),
  )
  assert.match(html, /class="[^"]*is-selected[^"]*"/)
  assert.match(html, /aria-pressed="true"/)
  assert.match(html, /helmx-status-light-pending[\s\S]*?Not configured/)
  assert.match(html, /3 models available/)
  assert.equal(EMOJI_REGEX.test(html), false)
})

// 3. ModelDetailDrawer SSR tests
test('ModelDetailDrawer SSR: inline={true} renders the credentials form, connectivity button and flat model chips with zero Emoji', () => {
  const html = renderHtml(
    e(ModelDetailDrawer, {
      provider: {
        id: 'openai',
        name: 'OpenAI',
        type: 'commercial',
        configured: true,
        modelsCount: 2,
        baseUrl: 'https://api.openai.com/v1',
        models: [
          { id: 'gpt-4o', name: 'GPT-4o', tags: ['Multimodal', '128K'], enabled: true },
          { id: 'o1', name: 'o1 Reasoning', tags: ['Deep reasoning'], enabled: false },
        ],
      },
      open: true,
      inline: true,
      onClose: () => {},
    }),
  )
  for (const re of [
    /OpenAI/,
    /class="[^"]*helmx-mono-id-code[^"]*"[^>]*>openai<\/code>/,
    /API key/,
    /type="password"/,
    /placeholder="Configured \(leave empty to keep unchanged\)"/,
    /Endpoint/,
    /https:\/\/api\.openai\.com\/v1/,
    /built in and cannot be changed/,
    /Models and routing control/,
    /aria-label="Select enabled models"/,
    /helmx-toggle-chip-group/,
    /helmx-toggle-chip/,
    /role="checkbox"/,
    /GPT-4o/,
    /Multimodal/,
    /Enable all/,
    /Disable all/,
    /Save configuration/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /id="model-drawer-base-url"|Test connection|mchip-check/)
  assert.equal(EMOJI_REGEX.test(html), false)
})

test('ModelDetailDrawer SSR: unconfigured provider shows the right placeholder', () => {
  const html = renderHtml(
    e(ModelDetailDrawer, {
      provider: {
        id: 'groq',
        name: 'Groq',
        type: 'commercial',
        configured: false,
        modelsCount: 1,
        models: [{ id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', enabled: true }],
      },
      open: true,
      inline: true,
      onClose: () => {},
    }),
  )
  assert.match(html, /placeholder="Enter API key"/)
  assert.match(html, /Not configured/)
  assert.equal(EMOJI_REGEX.test(html), false)
})

// 4. ModelCenter SSR & interactive tests
test('ModelCenter SSR: renders the top bar, tabs, search box, category pills and grid flow with zero Emoji', () => {
  const html = renderHtml(
    e(ModelCenter, { inlineDrawer: true }),
    {
      primaryTarget: { kind: 'models' },
      credentials: [{ id: 'anthropic', configured: true }, { id: 'deepseek', configured: true }],
    },
    true,
  )
  for (const re of [
    /class="[^"]*pane-title[^"]*"/,
    /Models &amp; Credentials Center/,
    /class="[^"]*screen-toolbar-bar[^"]*"/,
    /class="[^"]*segmented-control[^"]*"/,
    /helmx-tab-count/,
    /Providers<\/span>/,
    /Global default/,
    /class="[^"]*search-box-toolbar[^"]*search-box-sm[^"]*"/,
    /placeholder="Search provider name, ID or included models\.\.\."/,
    /class="[^"]*helmx-card-grid[^"]*"/,
    /Anthropic/,
    /OpenAI/,
    /DeepSeek/,
    /Ollama/,
  ]) {
    assert.match(html, re)
  }
  const refreshPos = html.indexOf('Refresh catalog')
  assert.ok(refreshPos > 0 && html.indexOf('Add custom gateway') > refreshPos)
  assert.doesNotMatch(html, /model-center-tabs/)
  assert.equal(EMOJI_REGEX.test(html), false)
})

test('ModelCenter SSR: target with providerId opens the matching detail drawer', () => {
  const html = renderHtml(
    e(ModelCenter, { inlineDrawer: true }),
    {
      primaryTarget: { kind: 'models', providerId: 'anthropic' },
      credentials: [{ id: 'anthropic', configured: true }],
    },
    true,
  )
  for (const re of [/class="[^"]*primary-drawer-content[^"]*"/, /Claude 3\.7 Sonnet/, /Hybrid reasoning/, /API key/]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /Test connection/)
  assert.equal(EMOJI_REGEX.test(html), false)
})

test('ModelCenter SSR: empty state and split mode', () => {
  const html = renderHtml(
    e(ModelCenter, { providers: [], isSplit: true, inlineDrawer: true }),
    { primaryTarget: { kind: 'models' } },
    true,
  )
  assert.match(html, /No matching providers/)
  assert.match(html, /is-split/)
  assert.equal(EMOJI_REGEX.test(html), false)
})

test('ModelCenter SSR: target with tab=defaults inlines the global-default form', () => {
  const html = renderHtml(
    e(ModelCenter, { inlineDrawer: true }),
    {
      primaryTarget: { kind: 'models', tab: 'defaults' },
      models: [
        makeModel('anthropic', 'claude-3-7-sonnet', { thinkingLevels: ['off', 'low', 'high'] }),
        makeModel('openai', 'gpt-4o'),
      ],
    },
    true,
  )
  for (const re of [
    /Global model rules/,
    /The inheritance chain for new conversations/,
    /Save global defaults/,
    /aria-label="Global default model"/,
    /aria-label="Global compaction model"/,
    /Not set \(inherits system baseline\)/,
    /Not set \(use current conversation model\)/,
    /helmx-model-picker-field/,
    /helmx-model-picker-trigger/,
    /composer-model-button/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /class="[^"]*primary-drawer-content[^"]*"/)
  assert.equal(EMOJI_REGEX.test(html), false)
})

test('ModelCenter: GlobalDefaultsPanel reuses ModelPickerControl (model · level) and saves compactionModel + compactionThinkingLevel via PUT /api/models/default', async () => {
  const putBodies: Array<Record<string, unknown>> = []
  await withFetchStub(
    async (input, init) => {
      const path = String(input)
      if (path === '/api/models/providers' || ASSET_ARRAY_PATHS.has(path)) return jsonOk([])
      if (path === '/api/models/default' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        putBodies.push(body)
        return jsonOk({
          ok: true,
          defaultModel: body['model'] ?? '',
          defaultThinkingLevel: body['thinkingLevel'] ?? '',
          modelThinkingLevels: body['modelThinkingLevels'] ?? {},
          defaultCompactionModel: body['compactionModel'] ?? '',
          defaultCompactionThinkingLevel: body['compactionThinkingLevel'] ?? '',
        })
      }
      if (path === '/api/models/default') {
        return jsonOk({
          defaultModel: 'anthropic/claude-3-7-sonnet',
          defaultThinkingLevel: 'high',
          defaultCompactionModel: 'openai/gpt-4o-mini',
          defaultCompactionThinkingLevel: 'low',
        })
      }
      return jsonOk({ ok: true })
    },
    async () => {
      const mounted = await mountWithTestStore(e(ModelCenter, { inlineDrawer: true }), {
        primaryTarget: { kind: 'models', tab: 'defaults' },
        models: [
          makeModel('anthropic', 'claude-3-7-sonnet', { thinkingLevels: ['off', 'low', 'high'] }),
          makeModel('openai', 'gpt-4o-mini', { thinkingLevels: ['off', 'low', 'medium'] }),
        ],
        modelDefaults: {
          defaultModel: 'anthropic/claude-3-7-sonnet',
          defaultThinkingLevel: 'high',
          defaultCompactionModel: 'openai/gpt-4o-mini',
          defaultCompactionThinkingLevel: 'low',
        },
      })
      const { container } = mounted
      try {
        assert.match(container.textContent ?? '', /Compaction:/)
        assert.match(container.textContent ?? '', /openai\/gpt-4o-mini/)
        const defaultBtn = container.querySelector<HTMLButtonElement>('#model-defaults-model')!
        const compactionBtn = container.querySelector<HTMLButtonElement>('#model-defaults-compaction-model')!
        assert.match(defaultBtn.textContent ?? '', /claude-3-7-sonnet/)
        assert.match(defaultBtn.textContent ?? '', /high/)
        assert.match(compactionBtn.textContent ?? '', /gpt-4o-mini/)
        assert.match(compactionBtn.textContent ?? '', /low/)

        await actClick(buttonByText(container, 'Save global defaults')!)
        assert.deepEqual(putBodies, [
          {
            model: 'anthropic/claude-3-7-sonnet',
            thinkingLevel: 'high',
            compactionModel: 'openai/gpt-4o-mini',
            compactionThinkingLevel: 'low',
            modelThinkingLevels: {},
          },
        ])
      } finally {
        localStorage.removeItem('helmx:locale')
        await mounted.unmount()
      }
    },
  )
})

test('ModelCenter SSR: backend catalog plugin gateways render as dynamic provider cards and drawer', () => {
  const storeOpts = { primaryTarget: { kind: 'models' as const, providerId: 'magpie' } }
  const catalog: ModelProviderSummary[] = [
    {
      id: 'magpie',
      name: 'Magpie',
      modelCount: 5,
      dynamic: true,
      baseUrl: 'http://127.0.0.1:3425/v1',
      pluginId: 'builtin:magpie',
      authMethods: [{ type: 'api_key', label: 'Magpie gateway' }],
    },
  ]
  assert.doesNotMatch(renderHtml(e(ModelCenter, { inlineDrawer: true }), storeOpts, true), /Magpie/)

  const merged = buildMergedProviders(DEFAULT_PROVIDERS, [], [], [], catalog, enT)
  const magpie = merged.find((p) => p.id === 'magpie')
  assert.equal(magpie?.pluginId, 'builtin:magpie')
  assert.equal(magpie?.dynamic, true)
  assert.equal(magpie?.modelsCount, 5)

  const html = renderHtml(e(ModelCenter, { providers: merged, inlineDrawer: true }), storeOpts, true)
  assert.match(html, /Magpie/)
  assert.match(html, /Dynamic sync/)
  assert.match(html, /Refresh catalog/)
  assert.equal(EMOJI_REGEX.test(html), false)
})

test('buildMergedProviders: zero-model dynamic catalog providers stay in the list', () => {
  const merged = buildMergedProviders(
    [],
    [],
    [],
    [],
    [{
      id: 'empty-dynamic',
      name: 'Empty Dynamic',
      modelCount: 0,
      dynamic: true,
      baseUrl: 'http://127.0.0.1:9001',
      authMethods: [{ type: 'api_key', label: 'API Key' }],
    }],
    enT,
  )
  assert.equal(merged.length, 1)
  assert.equal(merged[0]?.id, 'empty-dynamic')
  assert.equal(merged[0]?.dynamic, true)
  assert.equal(merged[0]?.baseUrl, 'http://127.0.0.1:9001')
  assert.equal(merged[0]?.configured, false)
})

test('ModelCenter: custom gateway endpoint save goes through PUT /api/providers and changes only that baseUrl (other gateways untouched)', async () => {
  const gateways: ProviderConfig[] = [
    {
      id: 'my-gateway',
      protocol: 'openai',
      baseUrl: 'http://10.0.0.8:8000/v1',
      models: ['gw-model'],
      label: 'My Gateway',
      enabled: true,
    },
    {
      id: 'other-gateway',
      protocol: 'anthropic',
      baseUrl: 'https://other.example.com/v1',
      models: ['other-model'],
      enabled: true,
    },
  ]
  const putBodies: unknown[] = []
  const mountFetches = new Set<string>()

  await withFetchStub(
    async (input, init) => {
      const path = String(input)
      if (init?.method === 'PUT' && path === '/api/providers') putBodies.push(JSON.parse(String(init.body)))
      if (path === '/api/models/providers') {
        mountFetches.add(path)
        return jsonOk([])
      }
      if (path === '/api/models/default' && init?.method !== 'PUT') mountFetches.add(path)
      if (ASSET_ARRAY_PATHS.has(path)) return jsonOk([])
      if (path === '/api/models/default') return jsonOk({})
      return jsonOk({ ok: true })
    },
    async () => {
      const mounted = await mountWithTestStore(e(ModelCenter, { inlineDrawer: true }), {
        providers: gateways,
        primaryTarget: { kind: 'models', providerId: 'my-gateway' },
      })
      const { container } = mounted
      try {
        await waitForCondition(() => mountFetches.has('/api/models/providers'))
        await act(async () => {})
        const endpointInput = container.querySelector<HTMLInputElement>('input#model-drawer-base-url')!
        assert.equal(endpointInput.value, 'http://10.0.0.8:8000/v1')
        await actType(endpointInput, 'http://192.168.1.5:9000/v1')
        await actClick(buttonByText(container, 'Save configuration')!)

        assert.equal(putBodies.length, 1)
        const body = putBodies[0] as { providers: ProviderConfig[] }
        const updated = body.providers.find((g) => g.id === 'my-gateway')
        const untouched = body.providers.find((g) => g.id === 'other-gateway')
        assert.equal(updated?.baseUrl, 'http://192.168.1.5:9000/v1')
        assert.equal(updated?.protocol, 'openai')
        assert.equal(untouched?.baseUrl, 'https://other.example.com/v1')
        assert.equal(untouched?.protocol, 'anthropic')
      } finally {
        localStorage.removeItem('helmx:locale')
        await mounted.unmount()
      }
    },
  )
})

test('ModelCenter: plugin gateway save triggers zero providers writes (endpoints are owned by the plugin configuration)', async () => {
  const catalog: ModelProviderSummary[] = [
    {
      id: 'magpie',
      name: 'Magpie',
      modelCount: 3,
      dynamic: true,
      baseUrl: 'http://127.0.0.1:3425/v1',
      pluginId: 'builtin:magpie',
      authMethods: [{ type: 'api_key', label: 'Magpie gateway' }],
    },
  ]
  const merged = buildMergedProviders(DEFAULT_PROVIDERS, [], [], [], catalog, enT)
  assert.equal(merged.find((p) => p.id === 'magpie')?.pluginId, 'builtin:magpie')
  const writes: string[] = []

  await withFetchStub(
    async (input, init) => {
      const path = String(input)
      if (init?.method === 'PUT' || init?.method === 'POST') writes.push(`${init.method} ${path}`)
      if (path === '/api/models/providers') return jsonOk(catalog)
      if (path === '/api/models/default') return jsonOk({})
      return jsonOk({ ok: true })
    },
    async () => {
      const mounted = await mountWithTestStore(e(ModelCenter, { providers: merged, inlineDrawer: true }), {
        primaryTarget: { kind: 'models', providerId: 'magpie' },
      })
      try {
        assert.ok(mounted.container.querySelector('input#model-drawer-base-url') === null)
        assert.match(
          mounted.container.textContent ?? '',
          /This endpoint is managed by the configuration of plugin builtin:magpie/,
        )
        await actClick(buttonByText(mounted.container, 'Save configuration')!)
        assert.equal(writes.filter((w) => w.includes('/api/providers')).length, 0)
      } finally {
        localStorage.removeItem('helmx:locale')
        await mounted.unmount()
      }
    },
  )
})

test('ModelCenter: All/Configured filter pills, configured-card first-3 model preview and unified callout', async () => {
  const customList: ProviderItem[] = [
    {
      id: 'unconfigured-first',
      name: 'Beta 未配置',
      configured: false,
      modelsCount: 1,
      models: [{ id: 'beta-1', name: 'Beta 1', enabled: true }],
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      configured: true,
      modelsCount: 4,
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
  assert.deepEqual(summarizeCardModels(customList[1]!, 3), {
    previewNames: ['claude-opus-4', 'Claude 3.7 Sonnet', 'Claude 3.5 Haiku'],
    remainingCount: 1,
  })
  assert.equal(sortProvidersConfiguredFirst(customList)[0]?.id, 'anthropic')

  const cardHtml = renderHtml(e(ModelCard, { provider: customList[1]!, onSelect: () => {} }))
  for (const re of [/claude-opus-4/, /Claude 3\.7 Sonnet/, /Claude 3\.5 Haiku/, /\+1/]) assert.match(cardHtml, re)
  assert.doesNotMatch(cardHtml, /Claude 3 Opus/)
  assert.ok(!cardHtml.includes('style='))

  await withFetchStub(async () => jsonOk({}), async () => {
    const mounted = await mountWithTestStore(e(ModelCenter, { providers: customList, inlineDrawer: true }), {
      primaryTarget: { kind: 'models' },
    })
    const { container, store } = mounted
    try {
      const cardsBefore = [...container.querySelectorAll('.helmx-select-card')]
      assert.equal(cardsBefore.length, 2)
      assert.match(cardsBefore[0]?.textContent ?? '', /Anthropic/)

      const filterPills = [...container.querySelectorAll('.tabs-pills [role="tab"]')]
      assert.ok(filterPills.length > 0)
      for (const pill of filterPills) {
        const controlsId = pill.getAttribute('aria-controls')!
        assert.ok(controlsId.length > 0)
        assert.equal(container.querySelector(`[id="${CSS.escape(controlsId)}"]`)?.getAttribute('role'), 'tabpanel')
      }

      await clickCategoryTab(container, 'Configured')
      const cardsAfter = [...container.querySelectorAll('.helmx-select-card')]
      assert.equal(cardsAfter.length, 1)
      assert.match(cardsAfter[0]?.textContent ?? '', /Anthropic/)

      const drawerHtml = renderToStaticMarkup(
        e(
          HostStoreProviders,
          { value: store },
          e(ModelDetailDrawer, { provider: customList[1]!, open: true, inline: true, onClose: () => {} }),
        ),
      )
      assert.match(drawerHtml, /btn btn-ghost btn-icon-sm/)
      assert.ok(!drawerHtml.includes('callout--'))
    } finally {
      localStorage.removeItem('helmx:locale')
      await mounted.unmount()
    }
  })
})

// 5. zh-CN locale rendering & live switching
test('ModelCenter zh-CN: renders center chrome, preset cards, drawer copy and interpolated counts in Chinese', () => {
  const html = renderHtml(
    e(ModelCenter, { inlineDrawer: true }),
    {
      locale: 'zh-CN',
      primaryTarget: { kind: 'models', providerId: 'anthropic' },
      credentials: [{ id: 'anthropic', configured: true }],
    },
    true,
  )
  for (const re of [
    /模型与凭证中心/,
    /供应商<\/span>/,
    /全局默认/,
    /刷新目录/,
    /已配置/,
    /未配置/,
    /3 个模型可用/,
    /Claude 系列前沿模型，支持超长上下文窗口与深度逻辑推理。/,
    /混合推理/,
    /凭证与连接设置/,
    /模型清单与路由控制/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /测试连接/)
  assert.equal(EMOJI_REGEX.test(html), false)
})

test('ModelCenter locale switch: setLocale re-renders en -> zh-CN -> en in place', async () => {
  await withFetchStub(async () => jsonOk([]), async () => {
    const mounted = await mountWithTestStore(e(ModelCenter, { inlineDrawer: true }), {
      locale: 'en',
      primaryTarget: { kind: 'models' },
    })
    try {
      assert.match(mounted.container.textContent ?? '', /Models & Credentials Center/)
      assert.match(mounted.container.textContent ?? '', /Global default/)
      await act(async () => { mounted.store.setLocale('zh-CN') })
      assert.match(mounted.container.textContent ?? '', /模型与凭证中心/)
      assert.match(mounted.container.textContent ?? '', /全局默认/)
      await act(async () => { mounted.store.setLocale('en') })
      assert.match(mounted.container.textContent ?? '', /Models & Credentials Center/)
    } finally {
      localStorage.removeItem('helmx:locale')
      await mounted.unmount()
    }
  })
})
