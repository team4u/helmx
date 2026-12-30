import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { act, createElement as e } from 'react'
import { MODEL_PROVIDER_DETAIL_SECTION_SLOT } from '@helmx/protocol'
import { actClick, actKey, actType, buttonByText } from './helpers/dom-harness.js'
import { ACTION_CATALOG_HEADERS } from '@helmx/protocol/browser'
import { withApiStubs, jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, stubStoreActions } from './helpers/fixtures.js'
import { assertHas, renderHtml, withTestStore } from './helpers/center-harness.js'
import { assetsApi } from '../src/lib/api.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { type TestStoreOverrides } from './helpers/store.js'
import type { ProviderItem, ProviderModelItem } from '../src/models/model-center-model.js'
import { ModelDetailDialog, type ModelDetailDialogProps as DrawerProps } from '../src/models/ModelDetailDialog.js'

const drawerEl = (props: Partial<DrawerProps> & { provider: ProviderItem | null }) =>
  e(ModelDetailDialog, { open: true, inline: true, onClose: () => {}, ...props })
const renderDrawerHtml = (props: Partial<DrawerProps> & { provider: ProviderItem | null }, storeOpts?: TestStoreOverrides) =>
  renderHtml(drawerEl(props), storeOpts)

const makeProvider = (overrides: Partial<ProviderItem> = {}): ProviderItem => ({
  id: 'openai', name: 'OpenAI', type: 'commercial', configured: true, modelsCount: 1,
  models: [{ id: 'gpt-4o', name: 'GPT-4o', enabled: true }], ...overrides,
})
const makeBulkProvider = (count: number, enabledIds: string[] = []): ProviderItem => {
  const enabled = new Set(enabledIds)
  return makeProvider({ id: 'openrouter', name: 'OpenRouter', modelsCount: count, models: Array.from({ length: count }, (_, i) => ({ id: `m-${i}`, name: `Model ${i}`, enabled: enabled.has(`m-${i}`) })) })
}
const makeTaggedProvider = (): ProviderItem => makeProvider({
  id: 'magpie', name: 'Magpie', modelsCount: 2,
  models: [{ id: 'glm-4.6', name: 'GLM 4.6', enabled: true, tags: ['Thinking models', '200k context'] }, { id: 'plain-mini', name: 'Plain Mini', enabled: true }],
})
const chipCheckedMap = (container: HTMLElement): Map<string, boolean> => {
  const map = new Map<string, boolean>()
  for (const chip of container.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')) {
    const title = chip.getAttribute('title') ?? ''
    map.set(title.match(/\((.+)\)/)?.[1] ?? title, chip.getAttribute('aria-checked') === 'true')
  }
  return map
}
const withDrawer = (
  props: Parameters<typeof drawerEl>[0],
  storeOpts: TestStoreOverrides,
  run: Parameters<typeof withTestStore<void>>[2],
) => withTestStore(drawerEl(props), storeOpts, run)

// 1. SSR: chip cutoff, tags, endpoint editability, zh-CN locale, and PluginSlot

test('ModelDetailDialog SSR: cutoff, tag order, read-only endpoints, zh-CN locale, and provider detail slot', () => {
  const bulk = renderDrawerHtml({ provider: makeBulkProvider(100, ['m-95']) })
  assertHas(bulk, [/Model 0\b/, /Model 79\b/, '20 hidden', 'Enable all', 'Disable all'])
  assert.doesNotMatch(bulk, /Model 81\b|Model 95\b|Model 99(?![0-9])/)

  const small = renderDrawerHtml({ provider: makeBulkProvider(20, ['m-19']) })
  assert.ok(!/\d+ hidden/.test(small) && /Model 19\b/.test(small))

  const tagged = renderDrawerHtml({ provider: makeTaggedProvider() })
  assert.match(tagged, />Thinking models<\/span><\/span><span class="badge badge-neutral"><span>200k context<\/span><\/span>/)
  assert.ok(!tagged.includes('mchip-check') && tagged.indexOf('Thinking models') < tagged.indexOf('200k context') && (tagged.match(/context/g) ?? []).length === 1)

  const pluginGw = renderDrawerHtml({ provider: makeProvider({ id: 'magpie', name: 'Magpie', modelsCount: 3, baseUrl: 'http://127.0.0.1:3425/v1', dynamic: true, pluginId: 'builtin:magpie', models: [{ id: 'glm-4.6', name: 'GLM 4.6', enabled: true }] }) })
  assert.doesNotMatch(pluginGw, /id="model-drawer-base-url"|id="model-drawer-api-key"/)
  assertHas(pluginGw, ['http://127.0.0.1:3425/v1', 'This endpoint is managed by the configuration of plugin builtin:magpie', 'plugin center', 'not stored in the kernel credential vault'])

  const builtin = renderDrawerHtml({ provider: makeProvider({ id: 'ollama', name: 'Ollama', type: 'local', configured: false, modelsCount: 0, baseUrl: 'http://127.0.0.1:11434', models: [] }) })
  assert.ok(!builtin.includes('id="model-drawer-base-url"') && builtin.includes('http://127.0.0.1:11434') && builtin.includes('built in and cannot be changed'))

  const zhHtml = renderDrawerHtml({
    provider: makeProvider({ modelsCount: 2, baseUrl: 'https://api.openai.com/v1', models: [{ id: 'gpt-4o', name: 'GPT-4o', tags: ['多模态', '128K'], enabled: true }, { id: 'o1', name: 'o1 Reasoning', tags: ['深度推理'], enabled: false }] }),
  }, { locale: 'zh-CN' })
  assertHas(zhHtml, ['凭证与连接设置', 'API 密钥', '已配置（留空保持不变）', '服务端点', '模型清单与路由控制', '已启用 1 / 共 2 个模型', '全部启用', '全部停用', 'GPT-4o (gpt-4o) - 点击停用', '保存', '测试连接', '密钥密文将安全存储于系统保密箱中'])

  seedPluginClientModule('builtin:magpie', 'settings.tsx', {
    MagpieProviderDetailSection: (props: Record<string, unknown>) =>
      e('section', { 'data-probe': 'MagpieProviderDetailSection', 'data-props': JSON.stringify(props) }, `provider=${String(props['providerId'] ?? '')}`),
  })
  const slotStore = { uiContributions: [{ pluginId: 'builtin:magpie', surface: 'plugin.slot' as const, spec: { id: 'magpie-provider-detail', target: MODEL_PROVIDER_DETAIL_SECTION_SLOT, client: { module: 'settings.tsx', export: 'MagpieProviderDetailSection' } } }] }
  const slotHtml = renderDrawerHtml({ provider: makeProvider({ id: 'magpie', name: 'Magpie', type: 'custom', dynamic: true, pluginId: 'builtin:magpie', modelsCount: 2, models: [] }) }, slotStore)
  assertHas(slotHtml, ['data-probe="MagpieProviderDetailSection"', '&quot;providerId&quot;:&quot;magpie&quot;', '&quot;pluginId&quot;:&quot;builtin:magpie&quot;', '&quot;isDynamic&quot;:true', '&quot;isNew&quot;:false'])
  assert.ok(!renderDrawerHtml({ provider: null, isNewCustom: true }, slotStore).includes('data-probe="MagpieProviderDetailSection"') && !renderDrawerHtml({ provider: null }, slotStore).includes('data-probe="MagpieProviderDetailSection"'))
})

// 2. Interactive chips, custom gateway CRUD, keyboard, local feedback, and SSE/switch race protection

test('ModelDetailDialog DOM: filtered bulk toggles, expand/collapse, chip badges, custom CRUD, plugin nav, keyboard & local feedback', async () => {
  const savedPayloads: ProviderModelItem[][] = []
  const provider = makeProvider({
    modelsCount: 4,
    models: [{ id: 'gpt-4o', name: 'GPT-4o', enabled: true }, { id: 'gpt-4o-mini', name: 'GPT-4o Mini', enabled: true }, { id: 'o1', name: 'o1 Reasoning', enabled: true }, { id: 'llama-3.3-70b', name: 'Llama 3.3 70B', enabled: true }],
  })
  await withDrawer({ provider, onSave: async (_id, data) => { savedPayloads.push(data.models ?? []) } }, {}, async ({ container, rerender }) => {
    assert.ok(buttonByText(container, 'Disable all'))
    const filterInput = container.querySelector<HTMLInputElement>('input[aria-label="Filter models"]')!
    assert.ok(filterInput.closest('.model-chips-toolbar > .search-box') !== null)
    await actType(filterInput, 'gpt')
    const disableBtn = buttonByText(container, 'Disable matches')!
    assert.ok(/Disable matches \(2\)/.test(disableBtn.textContent ?? '') && chipCheckedMap(container).size === 2)
    await actClick(disableBtn)
    assert.deepEqual([chipCheckedMap(container).get('gpt-4o'), chipCheckedMap(container).get('gpt-4o-mini')], [false, false])
    assert.match(container.textContent ?? '', /2 enabled \/ 4 models in total/)
    await actClick(buttonByText(container, /^Save$/)!)
    assert.deepEqual(savedPayloads.at(-1)?.map((m) => [m.id, m.enabled]), [['gpt-4o', false], ['gpt-4o-mini', false], ['o1', true], ['llama-3.3-70b', true]])
    await actClick(buttonByText(container, 'Enable matches')!)
    assert.deepEqual([chipCheckedMap(container).get('gpt-4o'), chipCheckedMap(container).get('gpt-4o-mini')], [true, true])

    await rerender(drawerEl({ provider: makeProvider({ id: 'groq', name: 'Groq', modelsCount: 2, models: [{ id: 'llama-a', name: 'Llama A', enabled: true }, { id: 'llama-b', name: 'Llama B', enabled: false }] }), onSave: async (_id, data) => { savedPayloads.push(data.models ?? []) } }))
    await actClick(buttonByText(container, 'Disable all')!)
    await actClick(buttonByText(container, /^Save$/)!)
    assert.equal(savedPayloads.at(-1)?.every((m) => m.enabled === false), true)

    await rerender(drawerEl({ provider: makeBulkProvider(100, ['m-95']) }))
    assert.equal(container.querySelectorAll('button[role="checkbox"]').length, 80)
    await actClick(buttonByText(container, 'Expand all')!)
    assert.ok(container.querySelectorAll('button[role="checkbox"]').length === 100 && /Model 99(?![0-9])/.test(container.textContent ?? '') && !container.textContent?.includes('20 hidden'))
    await actClick(buttonByText(container, 'Collapse list')!)
    assert.ok(container.querySelectorAll('button[role="checkbox"]').length === 80 && container.textContent?.includes('20 hidden'))

    await rerender(drawerEl({ provider: makeTaggedProvider() }))
    const chips = [...container.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
    assert.ok(chips.length === 2 && chips.every((c) => c.classList.contains('helmx-toggle-chip--selected') && c.querySelector('svg') === null))
    const badgesOf = (id: string) => [...(chips.find((c) => (c.getAttribute('title') ?? '').includes(id))?.querySelectorAll('span.badge') ?? [])].map((s) => s.textContent ?? '')
    assert.deepEqual([badgesOf('glm-4.6'), badgesOf('plain-mini')], [['Thinking models', '200k context'], []])
  })

  const openedTargets: unknown[] = []
  const created: unknown[] = []
  const deleted: string[] = []
  const saved: Array<{ id: string; apiKey?: string; baseUrl?: string }> = []
  let closeCount = 0
  await withDrawer(
    { provider: makeProvider({ id: 'magpie', name: 'Magpie', baseUrl: 'http://127.0.0.1:3425/v1', dynamic: true, pluginId: 'builtin:magpie', models: [{ id: 'glm-4.6', name: 'GLM 4.6', enabled: true }] }), onTestConnection: async () => ({ success: true, message: 'OK' }) },
    {},
    async ({ container, store, rerender }) => {
      stubStoreActions(store, { openTarget: (t) => { openedTargets.push(t) } })
      assert.ok(buttonByText(container, 'Test connection'))
      await actClick(buttonByText(container, 'Configure plugin builtin:magpie')!)
      assert.deepEqual(openedTargets, [{ kind: 'plugins', pluginId: 'builtin:magpie' }])

      await rerender(drawerEl({ provider: makeProvider({ configured: false }), availableModels: [] }))
      const locked = [...container.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
      assert.ok(locked.length === 1 && locked[0]?.disabled && buttonByText(container, 'Enable all')?.disabled && buttonByText(container, 'Disable all')?.disabled && container.textContent?.includes('Save credentials or sync the catalog first'))

      await rerender(drawerEl({ provider: makeProvider({ id: 'my-gateway', name: 'My Gateway', baseUrl: 'http://10.0.0.8:8000/v1', custom: true, models: [{ id: 'gw-model', name: 'GW Model', enabled: true }] }), onSave: async (id, data) => { saved.push({ id, baseUrl: data.baseUrl }) } }))
      await actType(container.querySelector<HTMLInputElement>('input#model-drawer-base-url')!, '')
      await actClick(buttonByText(container, /^Save$/)!)
      assert.ok(saved.length === 0 && container.textContent?.includes('custom gateway endpoint cannot be empty'))

      await rerender(drawerEl({ provider: null, isNewCustom: true, existingProviderIds: ['openai'], onCreateCustomGateway: async (d) => { created.push(d) } }))
      await actType(container.querySelector<HTMLInputElement>('#model-drawer-custom-id')!, 'local-vllm')
      await actType(container.querySelector<HTMLInputElement>('#model-drawer-base-url')!, 'http://127.0.0.1:8000/v1')
      await actType(container.querySelector<HTMLTextAreaElement>('#model-drawer-custom-models')!, 'qwen-72b\nllama-3')
      await actClick(buttonByText(container, /^Create$/)!)
      assert.deepEqual(created, [{ id: 'local-vllm', label: undefined, protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', models: ['qwen-72b', 'llama-3'], apiKey: undefined }])

      await rerender(drawerEl({ provider: makeProvider({ id: 'local-vllm', name: 'Local vLLM', custom: true, protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', gatewayModels: ['qwen-72b'], models: [{ id: 'qwen-72b', name: 'qwen-72b', enabled: true }] }), onDeleteCustomGateway: async (id) => { deleted.push(id) } }))
      assert.ok(buttonByText(container, /^Delete credentials$/))
      const delBtn = buttonByText(container, /^Delete gateway$/)
      const saveBtn = buttonByText(container, /^Save$/)!
      assert.ok(delBtn.classList.contains('btn-danger') && delBtn.classList.contains('btn-sm') && !delBtn.classList.contains('text-err') && saveBtn.classList.contains('btn-primary') && saveBtn.classList.contains('btn-sm'))
      await actClick(delBtn)
      assert.equal(deleted.length, 0)
      const confirm = container.querySelector('[role="alertdialog"]')!
      assert.match(confirm.textContent ?? '', /Delete custom gateway Local vLLM\? Models exposed by this gateway will no longer be available/)
      await actClick(buttonByText(confirm, /^Delete$/))
      assert.deepEqual(deleted, ['local-vllm'])

      // Keyboard: Escape clears filter without closing; IME Mod+Enter ignored; Ctrl+Enter saves
      await rerender(drawerEl({ provider: makeProvider({ modelsCount: 2, models: [{ id: 'gpt-4o', name: 'GPT-4o', enabled: true }, { id: 'o1', name: 'o1 Reasoning', enabled: false }] }), onClose: () => { closeCount += 1 }, onSave: async (id, data) => { saved.push({ id, apiKey: data.apiKey }) } }))
      const fInput = container.querySelector<HTMLInputElement>('.model-chips-toolbar .search-box input')!
      fInput.focus()
      await actType(fInput, 'gpt'); await actKey(fInput, 'Escape')
      assert.deepEqual([fInput.value, closeCount], ['', 0])
      const keyInput = container.querySelector<HTMLInputElement>('input#model-drawer-api-key')!
      await actType(keyInput, 'sk-mod-enter')
      const imeModEnter = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })
      Object.defineProperty(imeModEnter, 'isComposing', { value: true })
      await act(async () => { keyInput.dispatchEvent(imeModEnter) })
      assert.equal(saved.length, 0)
      await actKey(keyInput, 'Enter', { ctrlKey: true })
      assert.deepEqual(saved, [{ id: 'openai', apiKey: 'sk-mod-enter' }])
    },
  )

  await withApiStubs(assetsApi, { setCredential: async () => ({ ok: true }) }, async () => {
    await withFetchStub(async (input) => {
      if (String(input) === '/api/actions') return jsonOk([], { headers: ACTION_CATALOG_HEADERS })
      return String(input) === '/api/models' ? jsonOk({ models: [], thinkingLevels: {} }) : jsonOk([])
    }, async () => {
      await withDrawer({ provider: makeProvider() }, {}, async ({ container, store }) => {
        const delCred = buttonByText(container, 'Delete credentials')!
        assert.ok(delCred.classList.contains('btn-danger') && delCred.classList.contains('btn-sm') && !delCred.classList.contains('text-err'))
        await actType(container.querySelector<HTMLInputElement>('input[type="password"]')!, 'sk-test-123456')
        await actClick(buttonByText(container, /^Save$/)!)
        assert.equal(container.querySelector('[role="dialog"] [role="status"]')?.textContent, 'Saved provider configuration for OpenAI')
        assert.deepEqual(store.getNotices(), [])
      })
    })
  })
})

test('ModelDetailDialog: SSE preservation, stale test discard (#160), guided setup, tier steps, and Save & test (#99)', async () => {
  // 1. SSE preservation + stale test discard on switch
  const firstTest = deferred<{ success: boolean; latencyMs?: number; message?: string }>()
  let calls = 0
  const makeCustom = (configured: boolean): ProviderItem => makeProvider({
    id: 'local-vllm', name: 'Local vLLM', custom: true, dynamic: true, configured, protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8000/v1', gatewayModels: ['qwen-72b'], models: [{ id: 'qwen-72b', name: 'qwen-72b', enabled: true }],
  })
  await withDrawer({ provider: makeCustom(false), onTestConnection: () => (++calls === 1 ? firstTest.promise : Promise.resolve({ success: true, latencyMs: 5, message: 'fresh ok' })) }, {}, async ({ container, rerender, store }) => {
    const apiKeyInput = container.querySelector<HTMLInputElement>('input#model-drawer-api-key')!
    const urlInput = container.querySelector<HTMLInputElement>('input#model-drawer-base-url')!
    const chip = container.querySelector<HTMLButtonElement>('button[role="checkbox"]')!
    await actType(apiKeyInput, 'unsaved-secret-123'); await actType(urlInput, 'http://127.0.0.1:9009/v1'); await actClick(chip)
    await actClick(buttonByText(container, 'Test connection')!)
    assert.ok(apiKeyInput.disabled && urlInput.disabled)
    await rerender(drawerEl({ provider: makeCustom(true), onTestConnection: () => firstTest.promise }))
    assert.deepEqual([apiKeyInput.value, urlInput.value, chip.getAttribute('aria-checked')], ['unsaved-secret-123', 'http://127.0.0.1:9009/v1', 'false'])

    await rerender(drawerEl({ provider: makeProvider({ id: 'other-gw', name: 'Other GW', custom: true, dynamic: true, configured: false, modelsCount: 0, baseUrl: 'http://127.0.0.1:8001/v1', models: [] }) }))
    await act(async () => { firstTest.resolve({ success: false, message: 'stale provider failure' }); await Promise.resolve() })
    assert.doesNotMatch(container.textContent ?? '', /stale provider failure/)

    const pendingOpenAi = deferred<{ success: boolean; latencyMs?: number; message?: string }>()
    const onTest = async (id: string) => (id === 'openai' ? pendingOpenAi.promise : { success: true, latencyMs: 5, message: 'Anthropic OK' })
    await rerender(drawerEl({ provider: makeProvider(), onTestConnection: onTest }))
    await actClick(buttonByText(container, 'Test connection')!)
    await rerender(drawerEl({ provider: makeProvider({ id: 'anthropic', name: 'Anthropic', models: [{ id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet', enabled: true }] }), onTestConnection: onTest }))
    await act(async () => { pendingOpenAi.resolve({ success: true, latencyMs: 42, message: 'Stale OpenAI OK' }); await Promise.resolve() })
    assert.doesNotMatch(container.textContent ?? '', /Stale OpenAI OK/)

    const pendingSave = deferred<void>()
    await rerender(drawerEl({ provider: makeProvider(), onSave: () => pendingSave.promise }))
    await actClick(buttonByText(container, 'Disable all')!)
    await actClick(buttonByText(container, /^Save$/)!)
    await rerender(drawerEl({ provider: makeProvider({ id: 'anthropic', name: 'Anthropic' }) }))
    await act(async () => pendingSave.resolve())
    assert.doesNotMatch(container.textContent ?? '', /Saved provider configuration for OpenAI/)
    assert.match(store.getNotices().at(-1)?.title ?? '', /Saved provider configuration for OpenAI/)
  })

  // 2. Guided 4-step checklist, whitespace key block, dynamic test/sync/default
  const defaultCalls: string[] = []
  const testProviderCalls: string[] = []
  const refreshCalls: Array<string[] | undefined> = []
  let saveCalls = 0
  const model = { provider: 'openrouter', modelId: 'anthropic/claude-3.7-sonnet', available: true }
  await withApiStubs(assetsApi,
    {
      setDefaultModel: async (m = '') => { defaultCalls.push(m); return { ok: true, defaultModel: m, defaultThinkingLevel: 'medium', modelThinkingLevels: {} } },
      testProvider: async (p) => { testProviderCalls.push(p); return { provider: p, ok: true, status: 'ok', reachable: true, authenticated: true, modelCount: 1, latencyMs: 14, protocol: 'dynamic', message: 'Connected; 1 dynamic models available.' } },
      refreshModels: async (ps) => { refreshCalls.push(ps); return { providers: ps ?? [], aborted: false, errors: {}, models: [model], providerCatalog: [{ id: 'openrouter', name: 'OpenRouter', dynamic: true, modelCount: 1, authMethods: [] }] } },
    },
    async () => {
      await withDrawer(
        { provider: makeProvider({ id: 'openrouter', name: 'OpenRouter', dynamic: true, configured: false, modelsCount: 2, models: [{ id: 'anthropic/claude-3.7-sonnet', name: 'Claude 3.7 Sonnet', enabled: true }, { id: 'openai/gpt-4o', name: 'GPT-4o', enabled: false }] }), onSave: async () => { saveCalls += 1 } },
        { locale: 'en', modelDefaults: { defaultModel: '' }, models: [{ ...model, id: 'openrouter/anthropic/claude-3.7-sonnet', thinkingLevels: ['off'] }, { id: 'openrouter/openai/gpt-4o', provider: 'openrouter', modelId: 'openai/gpt-4o', available: false, thinkingLevels: ['off'] }] },
        async ({ container }) => {
          assertHas(container.querySelector('.center-guided-steps')?.textContent ?? '', ['1. Provider', '2. Connection', '3. Test & Sync', '4. Set default'])
          const apiKeyInput = container.querySelector<HTMLInputElement>('input#model-drawer-api-key')!
          await actType(apiKeyInput, '   '); await actClick(buttonByText(container, /^Save$/)!)
          assert.ok(saveCalls === 0 && /whitespace/i.test(container.textContent ?? ''))
          await actType(apiKeyInput, 'sk-or-valid'); await actClick(buttonByText(container, 'Test connection')!)
          assert.deepEqual(testProviderCalls, ['openrouter'])
          assertHas(container.textContent ?? '', ['Catalog reachable', 'Auth OK', '1 models listed'])
          await actClick(buttonByText(container, 'Refresh catalog')!)
          assert.deepEqual(refreshCalls, [['openrouter']])
          await actClick(buttonByText(container, 'Set as default')!)
          assert.deepEqual(defaultCalls, ['openrouter/anthropic/claude-3.7-sonnet'])
        },
      )
    },
  )

  // 3. Setup guide default-step status for foreign default, matching tier, and unknown tier
  const anthModel = { id: 'anthropic/claude-3-7-sonnet', provider: 'anthropic', modelId: 'claude-3-7-sonnet', available: true, thinkingLevels: ['off'] }
  for (const [configured, modelDefaults, models, expectedStatus, expectedMatch, unexpectedMatch] of [
    [false, { defaultModel: 'openai/gpt-4o' }, [{ id: 'openai/gpt-4o', provider: 'openai', modelId: 'gpt-4o', available: true, thinkingLevels: ['off'] }], 'pending', null, /Current: openai\/gpt-4o/],
    [true, { defaultModel: 'tier/primary', modelTiers: [{ id: 'primary', model: anthModel.id, available: true }] }, [anthModel], 'done', /Current: tier\/primary/, null],
    [true, { defaultModel: 'tier/retired' }, [anthModel], 'current', null, /Current: tier\/retired/],
  ] as const) {
    await withDrawer({ provider: makeProvider({ id: 'anthropic', name: 'Anthropic', configured, models: [{ id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet', enabled: true }] }) }, { modelDefaults: modelDefaults as never, models: [...models] }, async ({ container }) => {
      assert.equal(container.querySelector('[data-step-id="default"]')?.getAttribute('data-step-status'), expectedStatus)
      if (expectedMatch !== null) assert.match(container.textContent ?? '', expectedMatch)
      if (unexpectedMatch !== null) assert.doesNotMatch(container.textContent ?? '', unexpectedMatch)
    })
  }

  // 4. #99: unconfigured Save & test + unsupported protocol result
  const events: string[] = []
  let failNextSave = true
  await withApiStubs(assetsApi, {
    testProvider: async (p) => { events.push(`test:${p}`); return { provider: p, ok: false, status: 'unsupported', reachable: false, authenticated: true, latencyMs: 0, protocol: 'bedrock-converse-stream', message: `Provider '${p}' uses 'bedrock-converse-stream' without a standardized read-only model catalog endpoint.` } },
  }, async () => {
    const bedrock = makeProvider({ id: 'amazon-bedrock', name: 'Amazon Bedrock', configured: false, models: [{ id: 'claude-3.7', name: 'Claude 3.7', enabled: true }] })
    await withDrawer({ provider: bedrock, onSave: async (id) => { if (failNextSave) throw new Error('Credential store write failed'); events.push(`save:${id}`) } }, { locale: 'en' }, async ({ container }) => {
      assert.ok(container.textContent?.includes('Save credentials or gateway settings first') && ![...container.querySelectorAll('button')].some((b) => b.textContent?.includes('Test connection')))
      const keyInput = container.querySelector<HTMLInputElement>('input#model-drawer-api-key')!
      await actType(keyInput, '   '); await actClick(buttonByText(container, 'Save & test')!)
      assert.ok(events.length === 0 && /whitespace/i.test(container.textContent ?? ''))
      await actType(keyInput, 'aws-key-123'); await actClick(buttonByText(container, 'Save & test')!)
      assert.ok(events.length === 0 && container.textContent?.includes('Credential store write failed'))
      failNextSave = false
      await actClick(buttonByText(container, 'Save & test')!)
      assert.deepEqual(events, ['save:amazon-bedrock', 'test:amazon-bedrock'])
      assertHas(container.textContent ?? '', ['Protocol catalog unsupported', 'Auth OK'])
    })
  })
})


test('provider footer and shortcut share dirty and pending guards, and a saved credential is never resubmitted', async () => {
  const gate = deferred<void>()
  const saves: Array<string | undefined> = []
  let closes = 0
  const opened: unknown[] = []
  await withDrawer({ provider: makeProvider(), onClose: () => { closes++ }, navigate: target => opened.push(target),
    onSave: async (_id, data) => { saves.push(data.apiKey); await gate.promise } }, {}, async ({ container }) => {
    const key = container.querySelector<HTMLInputElement>('#model-drawer-api-key')!
    const save = buttonByText(container, /^Save$/)!
    const chip = container.querySelector<HTMLButtonElement>('button[role="checkbox"]')!
    assert.ok(save.disabled)
    await actKey(key, 'Enter', { ctrlKey: true })
    assert.deepEqual(saves, [])
    await actClick(chip)
    assert.ok(!save.disabled)
    await actClick(chip)
    assert.ok(save.disabled)
    await actType(key, 'replacement')
    await actClick(save)
    assert.ok(key.disabled && save.disabled && chip.disabled && buttonByText(container, 'Cancel')?.disabled)
    await actKey(key, 'Enter', { ctrlKey: true })
    await actKey(key, 'Escape')
    assert.equal(closes, 0)
    assert.deepEqual(saves, ['replacement'])
    await act(async () => gate.resolve())
    assert.ok(!key.disabled && key.value === '' && save.disabled)
    await actClick(chip)
    await actClick(save)
    assert.deepEqual(saves, ['replacement', undefined])
    await actType(key, 'another')
    await actClick(buttonByText(container, 'All defaults')!)
    await actClick(buttonByText(container, 'Keep editing')!)
    assert.deepEqual(opened, [])
    assert.equal(key.value, 'another')
    await actClick(buttonByText(container, 'All defaults')!)
    await actClick(buttonByText(container, 'Discard changes')!)
    assert.deepEqual(opened, [{ kind: 'models', tab: 'defaults' }])
  })
})

test('provider refresh updates untouched fields and follows local model changes by ID across reorder', async () => {
  const provider = makeProvider({ custom: true, baseUrl: 'https://old.example.com', gatewayModels: ['gpt-4o'] })
  await withDrawer({ provider }, {}, async ({ container, rerender }) => {
    const label = container.querySelector<HTMLInputElement>('#model-drawer-custom-label')!
    const endpoint = container.querySelector<HTMLInputElement>('#model-drawer-base-url')!
    await actType(label, 'My name')
    await actClick(buttonByText(container, 'Disable all'))
    await rerender(drawerEl({ provider: { ...provider, name: 'New name', baseUrl: 'https://new.example.com',
      models: [{ id: 'extra', name: 'Extra', enabled: true }, ...provider.models!] } }))
    assert.equal(label.value, 'My name')
    assert.equal(endpoint.value, 'https://new.example.com')
    assert.deepEqual([...chipCheckedMap(container)], [['extra', true], ['gpt-4o', false]])
    await actType(label, 'New name')
    await actClick(buttonByText(container, 'Enable all'))
    assert.ok(buttonByText(container, /^Save$/).disabled)
  })
})

test('provider draft survives cancelled dismissal and closes directly after save', async () => {
  let closes = 0
  await withDrawer({ provider: makeProvider(), onClose: () => { closes++ }, onSave: () => {} }, { locale: 'en' }, async ({ container }) => {
    const key = container.querySelector<HTMLInputElement>('#model-drawer-api-key')!
    await actType(key, 'unsaved')
    await actKey(key, 'Escape')
    await actClick(buttonByText(container, 'Keep editing'))
    assert.equal(closes, 0)
    assert.equal(key.value, 'unsaved')
    await actKey(key, 'Enter', { ctrlKey: true })
    await actKey(key, 'Escape')
    assert.equal(closes, 1)
  })
})
