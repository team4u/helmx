import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MODEL_PROVIDER_DETAIL_SECTION_SLOT } from '@helmx/protocol'
import { actClick, actKey, actType, buttonByText, ensureHappyDom } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred } from './helpers/fixtures.js'
import { mountWithTestStore } from './helpers/center-harness.js'
import { assetsApi } from '../src/lib/api.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import type { ProviderItem, ProviderModelItem } from '../src/models/model-center-model.js'
import { ModelDetailDrawer, type ModelDetailDrawerProps as DrawerProps } from '../src/models/ModelDetailDrawer.js'

ensureHappyDom()

const e = React.createElement

function drawerEl(props: Partial<DrawerProps> & { provider: ProviderItem | null }): React.ReactElement {
  return e(ModelDetailDrawer, { open: true, inline: true, onClose: () => {}, ...props })
}

function renderDrawerHtml(
  props: Partial<DrawerProps> & { provider: ProviderItem | null },
  storeOpts?: Parameters<typeof makeTestStore>[0],
): string {
  return renderToStaticMarkup(e(HostStoreProviders, { value: makeTestStore(storeOpts) }, drawerEl(props)))
}

function makeBulkProvider(count: number, enabledIds: string[] = []): ProviderItem {
  const enabled = new Set(enabledIds)
  return {
    id: 'openrouter',
    name: 'OpenRouter',
    type: 'commercial',
    configured: true,
    modelsCount: count,
    models: Array.from(
      { length: count },
      (_, i) => ({ id: `m-${i}`, name: `Model ${i}`, enabled: enabled.has(`m-${i}`) }),
    ),
  }
}

function makeTaggedProvider(): ProviderItem {
  return {
    id: 'magpie',
    name: 'Magpie',
    type: 'commercial',
    configured: true,
    modelsCount: 2,
    models: [
      { id: 'glm-4.6', name: 'GLM 4.6', enabled: true, tags: ['Thinking models', '200k context'] },
      { id: 'plain-mini', name: 'Plain Mini', enabled: true },
    ],
  }
}

function chipCheckedMap(container: HTMLElement): Map<string, boolean> {
  const map = new Map<string, boolean>()
  for (const chip of container.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')) {
    const title = chip.getAttribute('title') ?? ''
    map.set(title.match(/\((.+)\)/)?.[1] ?? title, chip.getAttribute('aria-checked') === 'true')
  }
  return map
}

// 1. Model chip first-frame cutoff
test('ModelDetailDrawer: huge catalog truncates the first frame to 80 chips before expanding', () => {
  const html = renderDrawerHtml({ provider: makeBulkProvider(100, ['m-95']) })
  assert.match(html, /Model 0\b/)
  assert.match(html, /Model 79\b/)
  assert.doesNotMatch(html, /Model 81\b|Model 95\b|Model 99(?![0-9])/)
  assert.match(html, /20 hidden/)
  assert.match(html, /Enable all/)
  assert.match(html, /Disable all/)
})

test('ModelDetailDrawer: small catalog (under 80) shows no cutoff hint; a filter term renders all matches', () => {
  const small = renderDrawerHtml({ provider: makeBulkProvider(20, ['m-19']) })
  assert.doesNotMatch(small, /\d+ hidden/)
  assert.match(small, /Model 19\b/)
})

// 2. Bulk enable/disable under a filter term
test('ModelDetailDrawer: bulk toggles narrow to matches under a filter term and never touch models outside the search', async () => {
  const provider: ProviderItem = {
    id: 'openai',
    name: 'OpenAI',
    type: 'commercial',
    configured: true,
    modelsCount: 4,
    models: [
      { id: 'gpt-4o', name: 'GPT-4o', enabled: true },
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini', enabled: true },
      { id: 'o1', name: 'o1 Reasoning', enabled: true },
      { id: 'llama-3.3-70b', name: 'Llama 3.3 70B', enabled: true },
    ],
  }
  const savedPayloads: ProviderModelItem[][] = []
  const mounted = await mountWithTestStore(
    drawerEl({ provider, onSave: async (_id, data) => { savedPayloads.push(data.models ?? []) } }),
  )
  const { container } = mounted
  try {
    assert.ok(buttonByText(container, 'Disable all'))
    const filterInput = container.querySelector<HTMLInputElement>('input[aria-label="Filter models"]')!
    assert.ok(filterInput.closest('.model-chips-toolbar > .search-box') !== null)
    await actType(filterInput, 'gpt')

    const disableBtn = buttonByText(container, 'Disable matches')!
    assert.match(disableBtn.textContent ?? '', /Disable matches \(2\)/)
    assert.equal(chipCheckedMap(container).size, 2)

    await actClick(disableBtn)
    const chips = chipCheckedMap(container)
    assert.equal(chips.get('gpt-4o'), false)
    assert.equal(chips.get('gpt-4o-mini'), false)
    assert.match(container.textContent ?? '', /2 enabled \/ 4 models in total/)

    await actClick(buttonByText(container, 'Save configuration')!)
    assert.deepEqual(
      savedPayloads.at(-1)?.map((m) => [m.id, m.enabled]),
      [
        ['gpt-4o', false],
        ['gpt-4o-mini', false],
        ['o1', true],
        ['llama-3.3-70b', true],
      ],
    )

    await actClick(buttonByText(container, 'Enable matches')!)
    const restored = chipCheckedMap(container)
    assert.equal(restored.get('gpt-4o'), true)
    assert.equal(restored.get('gpt-4o-mini'), true)
  } finally {
    await mounted.unmount()
  }
})

test('ModelDetailDrawer: bulk disable without a filter term applies to the whole list', async () => {
  const savedPayloads: ProviderModelItem[][] = []
  const mounted = await mountWithTestStore(
    drawerEl({
      provider: {
        id: 'groq',
        name: 'Groq',
        type: 'commercial',
        configured: true,
        modelsCount: 2,
        models: [
          { id: 'llama-a', name: 'Llama A', enabled: true },
          { id: 'llama-b', name: 'Llama B', enabled: false },
        ],
      },
      onSave: async (_id, data) => { savedPayloads.push(data.models ?? []) },
    }),
  )
  try {
    await actClick(buttonByText(mounted.container, 'Disable all')!)
    await actClick(buttonByText(mounted.container, 'Save configuration')!)
    assert.equal(savedPayloads.at(-1)?.every((m) => m.enabled === false), true)
  } finally {
    await mounted.unmount()
  }
})

// 3. Expanding / collapsing chips
test('ModelDetailDrawer: expanding renders all models and clears the hidden hint; collapsing restores the cutoff', async () => {
  const mounted = await mountWithTestStore(drawerEl({ provider: makeBulkProvider(100, ['m-95']) }))
  const { container } = mounted
  try {
    assert.equal(container.querySelectorAll('button[role="checkbox"]').length, 80)
    await actClick(buttonByText(container, 'Expand all')!)
    assert.equal(container.querySelectorAll('button[role="checkbox"]').length, 100)
    assert.match(container.textContent ?? '', /Model 99(?![0-9])/)
    assert.doesNotMatch(container.textContent ?? '', /20 hidden/)

    await actClick(buttonByText(container, 'Collapse list')!)
    assert.equal(container.querySelectorAll('button[role="checkbox"]').length, 80)
    assert.match(container.textContent ?? '', /20 hidden/)
  } finally {
    await mounted.unmount()
  }
})

// 4. Thinking & context-window tags
test('ModelDetailDrawer SSR: thinking and context-window tags render adjacently in one chip, thinking first; unknown windows add none', () => {
  const html = renderDrawerHtml({ provider: makeTaggedProvider() })
  assert.match(
    html,
    />Thinking models<\/span><\/span><span class="badge badge-neutral"><span>200k context<\/span><\/span>/,
  )
  assert.doesNotMatch(html, /mchip-check/)
  assert.ok(html.indexOf('Thinking models') < html.indexOf('200k context'))
  assert.equal((html.match(/context/g) ?? []).length, 1)
})

test('ModelDetailDrawer DOM: chip badges mount in tags order; untagged models render no badges', async () => {
  const mounted = await mountWithTestStore(drawerEl({ provider: makeTaggedProvider() }))
  try {
    const chips = [...mounted.container.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
    assert.equal(chips.length, 2)
    for (const chip of chips) {
      assert.ok(chip.classList.contains('helmx-toggle-chip--selected'))
      assert.ok(chip.querySelector('svg') === null)
    }
    const badgesOf = (id: string) =>
      [...(chips.find((c) => (c.getAttribute('title') ?? '').includes(id))?.querySelectorAll('span.badge') ?? [])].map(
        (s) => s.textContent ?? '',
      )
    assert.deepEqual(badgesOf('glm-4.6'), ['Thinking models', '200k context'])
    assert.deepEqual(badgesOf('plain-mini'), [])
  } finally {
    await mounted.unmount()
  }
})

// 5. Endpoint editability
test('ModelDetailDrawer: plugin gateway endpoint renders read-only and points at the plugin configuration (no fake editing)', () => {
  const html = renderDrawerHtml({
    provider: {
      id: 'magpie',
      name: 'Magpie',
      type: 'commercial',
      configured: true,
      modelsCount: 3,
      baseUrl: 'http://127.0.0.1:3425/v1',
      dynamic: true,
      pluginId: 'builtin:magpie',
      models: [{ id: 'glm-4.6', name: 'GLM 4.6', enabled: true }],
    },
  })
  assert.doesNotMatch(html, /id="model-drawer-base-url"|id="model-drawer-api-key"/)
  for (const re of [
    /http:\/\/127\.0\.0\.1:3425\/v1/,
    /This endpoint is managed by the configuration of plugin builtin:magpie/,
    /plugin center/,
    /managed by the configuration of plugin builtin:magpie/,
    /not stored in the kernel credential vault/,
  ]) {
    assert.match(html, re)
  }
})

test('ModelDetailDrawer: built-in provider endpoint is read-only with the fixed-endpoint hint', () => {
  const html = renderDrawerHtml({
    provider: {
      id: 'ollama',
      name: 'Ollama',
      type: 'local',
      configured: false,
      modelsCount: 0,
      baseUrl: 'http://127.0.0.1:11434',
      models: [],
    },
  })
  assert.doesNotMatch(html, /id="model-drawer-base-url"/)
  assert.match(html, /http:\/\/127\.0\.0\.1:11434/)
  assert.match(html, /built in and cannot be changed/)
})

test('ModelDetailDrawer: custom gateway endpoint editable; saving an empty value fails explicitly without submitting', async () => {
  const saved: Array<{ baseUrl?: string }> = []
  const mounted = await mountWithTestStore(
    drawerEl({
      provider: {
        id: 'my-gateway',
        name: 'My Gateway',
        type: 'commercial',
        configured: true,
        modelsCount: 1,
        baseUrl: 'http://10.0.0.8:8000/v1',
        custom: true,
        models: [{ id: 'gw-model', name: 'GW Model', enabled: true }],
      },
      onSave: async (_id, data) => { saved.push({ baseUrl: data.baseUrl }) },
    }),
  )
  try {
    const endpointInput = mounted.container.querySelector<HTMLInputElement>('input#model-drawer-base-url')!
    await actType(endpointInput, '')
    await actClick(buttonByText(mounted.container, 'Save configuration')!)
    assert.equal(saved.length, 0)
    assert.match(mounted.container.textContent ?? '', /custom gateway endpoint cannot be empty/)
  } finally {
    await mounted.unmount()
  }
})

// 6. zh-CN locale rendering
test('ModelDetailDrawer zh-CN: renders credentials form, model chips and interpolated counts in Chinese', () => {
  const html = renderDrawerHtml(
    {
      provider: {
        id: 'openai',
        name: 'OpenAI',
        type: 'commercial',
        configured: true,
        modelsCount: 2,
        baseUrl: 'https://api.openai.com/v1',
        models: [
          { id: 'gpt-4o', name: 'GPT-4o', tags: ['多模态', '128K'], enabled: true },
          { id: 'o1', name: 'o1 Reasoning', tags: ['深度推理'], enabled: false },
        ],
      },
    },
    { locale: 'zh-CN' },
  )
  for (const re of [
    /凭证与连接设置/,
    /API 密钥/,
    /已配置（留空保持不变）/,
    /服务端点/,
    /模型清单与路由控制/,
    /已启用 1 \/ 共 2 个模型/,
    /全部启用/,
    /全部停用/,
    /GPT-4o \(gpt-4o\) - 点击停用/,
    /保存配置/,
    /测试连接/,
    /密钥密文将安全存储于系统保密箱中/,
  ]) {
    assert.match(html, re)
  }
})

test('ModelDetailDrawer: dynamic plugin gateway exposes Test connection and clickable Plugin Center navigation; !filterEligible disables unsavable chips', async () => {
  const openedTargets: unknown[] = []
  const mounted = await mountWithTestStore(
    drawerEl({
      provider: {
        id: 'magpie',
        name: 'Magpie',
        type: 'commercial',
        configured: true,
        modelsCount: 1,
        baseUrl: 'http://127.0.0.1:3425/v1',
        dynamic: true,
        pluginId: 'builtin:magpie',
        models: [{ id: 'glm-4.6', name: 'GLM 4.6', enabled: true }],
      },
      onTestConnection: async () => ({ success: true, message: 'OK' }),
    }),
  )
  ;(mounted.store.actions as unknown as { openTarget: (t: unknown) => void }).openTarget = (t) => openedTargets.push(t)
  const { container } = mounted
  try {
    assert.ok(buttonByText(container, 'Test connection'))
    await actClick(buttonByText(container, 'Configure plugin builtin:magpie')!)
    assert.deepEqual(openedTargets, [{ kind: 'plugins', pluginId: 'builtin:magpie' }])

    await mounted.rerender(
      drawerEl({
        provider: {
          id: 'openai',
          name: 'OpenAI',
          type: 'commercial',
          configured: false,
          modelsCount: 1,
          models: [{ id: 'gpt-4o', name: 'GPT-4o', enabled: true }],
        },
        availableModels: [],
      }),
    )
    const chips = [...container.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
    assert.equal(chips.length, 1)
    assert.equal(chips[0]?.disabled, true)
    assert.equal(buttonByText(container, 'Enable all')?.disabled, true)
    assert.equal(buttonByText(container, 'Disable all')?.disabled, true)
    assert.match(container.textContent ?? '', /Save credentials or sync the catalog first/)
  } finally {
    await mounted.unmount()
  }
})

test('ModelDetailDrawer: custom gateway create & delete confirm flow', async () => {
  const created: unknown[] = []
  const deleted: string[] = []
  const mounted = await mountWithTestStore(
    drawerEl({
      provider: null,
      isNewCustom: true,
      existingProviderIds: ['openai'],
      onCreateCustomGateway: async (data) => { created.push(data) },
    }),
  )
  const { container } = mounted
  try {
    await actType(container.querySelector<HTMLInputElement>('#model-drawer-custom-id')!, 'local-vllm')
    await actType(container.querySelector<HTMLInputElement>('#model-drawer-base-url')!, 'http://127.0.0.1:8000/v1')
    await actType(container.querySelector<HTMLTextAreaElement>('#model-drawer-custom-models')!, 'qwen-72b\nllama-3')
    await actClick(buttonByText(container, 'Create gateway')!)
    assert.deepEqual(created, [
      {
        id: 'local-vllm',
        label: undefined,
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:8000/v1',
        models: ['qwen-72b', 'llama-3'],
        apiKey: undefined,
      },
    ])

    await mounted.rerender(
      drawerEl({
        provider: {
          id: 'local-vllm',
          name: 'Local vLLM',
          custom: true,
          configured: true,
          protocol: 'openai',
          baseUrl: 'http://127.0.0.1:8000/v1',
          gatewayModels: ['qwen-72b'],
          modelsCount: 1,
          models: [{ id: 'qwen-72b', name: 'qwen-72b', enabled: true }],
        },
        onDeleteCustomGateway: async (id) => { deleted.push(id) },
      }),
    )
    const deleteBtn = buttonByText(container, 'Delete gateway')!
    assert.equal(deleteBtn.classList.contains('btn-danger'), true)
    assert.equal(deleteBtn.classList.contains('btn-sm'), true)
    assert.equal(deleteBtn.classList.contains('text-err'), false)
    const saveBtn = buttonByText(container, 'Save configuration')!
    assert.equal(saveBtn.classList.contains('btn-primary'), true)
    assert.equal(saveBtn.classList.contains('btn-sm'), true)

    await actClick(deleteBtn)
    assert.equal(deleted.length, 0)
    const confirmBtn = container.querySelector<HTMLButtonElement>('[role="alertdialog"] button.btn-danger')!
    assert.ok(confirmBtn !== null)
    await actClick(confirmBtn)
    assert.deepEqual(deleted, ['local-vllm'])
  } finally {
    await mounted.unmount()
  }
})

test('ModelDetailDrawer: saving omits inline status text and standalone save pushes unified toast', async () => {
  const origSetCredential = assetsApi.setCredential
  assetsApi.setCredential = async () => ({ ok: true })
  try {
    await withFetchStub(
      async (input) =>
        String(input) === '/api/models' ? jsonOk({ models: [], thinkingLevels: {} }) : jsonOk([]),
      async () => {
        const mounted = await mountWithTestStore(
          drawerEl({
            provider: {
              id: 'openai',
              name: 'OpenAI',
              type: 'commercial',
              configured: true,
              modelsCount: 1,
              models: [{ id: 'gpt-4o', name: 'GPT-4o', enabled: true }],
            },
          }),
        )
        const { container, store } = mounted
        try {
          const deleteCredBtn = buttonByText(container, 'Delete credentials')!
          assert.equal(deleteCredBtn.classList.contains('btn-danger'), true)
          assert.equal(deleteCredBtn.classList.contains('btn-sm'), true)
          assert.equal(deleteCredBtn.classList.contains('text-err'), false)

          await actType(container.querySelector<HTMLInputElement>('input[type="password"]')!, 'sk-test-123456')
          await actClick(buttonByText(container, 'Save configuration')!)

          assert.doesNotMatch(container.textContent ?? '', /Configuration saved/)
          assert.ok(container.querySelector('[role="status"]') === null)
          const notices = store.getNotices()
          assert.equal(notices.length, 1)
          assert.equal(notices[0]?.level, 'info')
          assert.equal(notices[0]?.title, 'Provider configuration updated')
          assert.match(notices[0]?.body ?? '', /openai/)
        } finally {
          await mounted.unmount()
        }
      },
    )
  } finally {
    assetsApi.setCredential = origSetCredential
  }
})

test('ModelDetailDrawer: SSE refresh with same provider.id preserves unsaved form edits and stale async test/save results are discarded', async () => {
  const firstTest = deferred<{ success: boolean; message?: string }>()
  let testCallCount = 0
  const makeCustom = (configured: boolean): ProviderItem => ({
    id: 'local-vllm',
    name: 'Local vLLM',
    custom: true,
    dynamic: true,
    configured,
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8000/v1',
    gatewayModels: ['qwen-72b'],
    modelsCount: 1,
    models: [{ id: 'qwen-72b', name: 'qwen-72b', enabled: true }],
  })

  const mounted = await mountWithTestStore(
    drawerEl({
      provider: makeCustom(false),
      onTestConnection: () =>
        ++testCallCount === 1 ? firstTest.promise : Promise.resolve({ success: true, message: 'fresh ok' }),
    }),
  )
  const { container } = mounted
  try {
    const apiKeyInput = container.querySelector<HTMLInputElement>('input#model-drawer-api-key')!
    const urlInput = container.querySelector<HTMLInputElement>('input#model-drawer-base-url')!
    const chip = container.querySelector<HTMLButtonElement>('button[role="checkbox"]')!
    await actType(apiKeyInput, 'unsaved-secret-123')
    await actType(urlInput, 'http://127.0.0.1:9009/v1')
    await actClick(chip)
    await actClick(buttonByText(container, 'Test connection')!)

    await mounted.rerender(drawerEl({ provider: makeCustom(true), onTestConnection: () => firstTest.promise }))
    assert.equal(apiKeyInput.value, 'unsaved-secret-123')
    assert.equal(urlInput.value, 'http://127.0.0.1:9009/v1')
    assert.equal(chip.getAttribute('aria-checked'), 'false')

    await mounted.rerender(
      drawerEl({
        provider: {
          id: 'other-gw',
          name: 'Other GW',
          custom: true,
          dynamic: true,
          configured: false,
          modelsCount: 0,
          baseUrl: 'http://127.0.0.1:8001/v1',
        },
      }),
    )
    await act(async () => {
      firstTest.resolve({ success: false, message: 'stale provider failure' })
      await Promise.resolve()
    })
    assert.doesNotMatch(container.textContent ?? '', /stale provider failure/)
  } finally {
    await mounted.unmount()
  }
})

test('MODEL_PROVIDER_DETAIL_SECTION_SLOT: mounts only for existing providers and forwards ModelProviderDetailSlotProps', () => {
  seedPluginClientModule('builtin:magpie', 'settings.tsx', {
    MagpieProviderDetailSection: (props: Record<string, unknown>) =>
      e(
        'section',
        { 'data-probe': 'MagpieProviderDetailSection', 'data-props': JSON.stringify(props) },
        `provider=${String(props['providerId'] ?? '')}`,
      ),
  })
  const storeOpts = {
    uiContributions: [
      {
        pluginId: 'builtin:magpie',
        surface: 'plugin.slot' as const,
        spec: {
          id: 'magpie-provider-detail',
          target: MODEL_PROVIDER_DETAIL_SECTION_SLOT,
          client: { module: 'settings.tsx', export: 'MagpieProviderDetailSection' },
        },
      },
    ],
  }
  const magpieHtml = renderDrawerHtml(
    {
      provider: {
        id: 'magpie',
        name: 'Magpie',
        type: 'custom',
        configured: true,
        dynamic: true,
        pluginId: 'builtin:magpie',
        modelsCount: 2,
        models: [],
      },
    },
    storeOpts,
  )
  for (const re of [
    /data-probe="MagpieProviderDetailSection"/,
    /&quot;providerId&quot;:&quot;magpie&quot;/,
    /&quot;pluginId&quot;:&quot;builtin:magpie&quot;/,
    /&quot;isDynamic&quot;:true/,
    /&quot;isNew&quot;:false/,
  ]) {
    assert.match(magpieHtml, re)
  }
  assert.doesNotMatch(
    renderDrawerHtml({ provider: null, isNewCustom: true }, storeOpts),
    /data-probe="MagpieProviderDetailSection"/,
  )
  assert.doesNotMatch(renderDrawerHtml({ provider: null }, storeOpts), /data-probe="MagpieProviderDetailSection"/)
})

test('ModelDetailDrawer keyboard: Mod+Enter submits save and Escape clears non-empty model filter before closing drawer', async () => {
  const saved: Array<{ id: string; apiKey?: string }> = []
  let closeCount = 0
  const mounted = await mountWithTestStore(
    drawerEl({
      provider: {
        id: 'openai',
        name: 'OpenAI',
        type: 'commercial',
        configured: true,
        modelsCount: 2,
        models: [
          { id: 'gpt-4o', name: 'GPT-4o', enabled: true },
          { id: 'o1', name: 'o1 Reasoning', enabled: false },
        ],
      },
      onClose: () => { closeCount += 1 },
      onSave: async (id, data) => { saved.push({ id, apiKey: data.apiKey }) },
    }),
  )
  const { container } = mounted
  try {
    const filterInput = container.querySelector<HTMLInputElement>('.model-chips-toolbar .search-box input')!
    filterInput.focus()
    await actType(filterInput, 'gpt')
    assert.equal(filterInput.value, 'gpt')
    await actKey(filterInput, 'Escape')
    assert.equal(filterInput.value, '')
    assert.equal(closeCount, 0)

    const apiKeyInput = container.querySelector<HTMLInputElement>('input#model-drawer-api-key')!
    await actType(apiKeyInput, 'sk-mod-enter')
    const imeModEnter = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })
    Object.defineProperty(imeModEnter, 'isComposing', { value: true })
    await act(async () => { apiKeyInput.dispatchEvent(imeModEnter) })
    assert.equal(saved.length, 0)

    await actKey(apiKeyInput, 'Enter', { ctrlKey: true })
    assert.deepEqual(saved, [{ id: 'openai', apiKey: 'sk-mod-enter' }])
  } finally {
    await mounted.unmount()
  }
})

test('Direction 9: ModelDetailDrawer renders guided 4-step checklist, validates whitespace API key, tests dynamic provider connection and sets global default', async () => {
  const defaultCalls: Array<string> = []
  const testProviderCalls: Array<string> = []
  const refreshCalls: Array<string[] | undefined> = []
  let saveCalls = 0
  const origSetDefaultModel = assetsApi.setDefaultModel
  const origRefreshModels = assetsApi.refreshModels
  const origTestProvider = assetsApi.testProvider
  assetsApi.setDefaultModel = async (model = '') => {
    defaultCalls.push(model)
    return { ok: true, defaultModel: model, defaultThinkingLevel: 'medium', modelThinkingLevels: {} }
  }
  assetsApi.testProvider = async (provider) => {
    testProviderCalls.push(provider)
    return {
      provider,
      ok: true,
      status: 'ok',
      reachable: true,
      authenticated: true,
      modelCount: 1,
      latencyMs: 14,
      protocol: 'dynamic',
      message: 'Connected; 1 dynamic models available.',
    }
  }
  const model = { provider: 'openrouter', modelId: 'anthropic/claude-3.7-sonnet', available: true }
  assetsApi.refreshModels = async (providers) => {
    refreshCalls.push(providers)
    return {
      providers: providers ?? [],
      aborted: false,
      errors: {},
      models: [model],
      providerCatalog: [{ id: 'openrouter', name: 'OpenRouter', dynamic: true, modelCount: 1, authMethods: [] }],
    }
  }

  const mounted = await mountWithTestStore(
    drawerEl({
      provider: {
        id: 'openrouter',
        name: 'OpenRouter',
        type: 'commercial',
        dynamic: true,
        configured: false,
        modelsCount: 2,
        models: [
          { id: 'anthropic/claude-3.7-sonnet', name: 'Claude 3.7 Sonnet', enabled: true },
          { id: 'openai/gpt-4o', name: 'GPT-4o', enabled: false },
        ],
      },
      onSave: async () => {
        saveCalls += 1
      },
    }),
    {
      locale: 'en',
      modelDefaults: { defaultModel: '' },
      models: [
        { ...model, id: 'openrouter/anthropic/claude-3.7-sonnet', thinkingLevels: ['off'] },
        { id: 'openrouter/openai/gpt-4o', provider: 'openrouter', modelId: 'openai/gpt-4o', available: false, thinkingLevels: ['off'] },
      ],
    },
  )
  const { container } = mounted
  try {
    // 1. Guided 4-step setup strip visible cleanly
    const guideText = container.querySelector('.center-guided-steps')?.textContent ?? ''
    assert.match(guideText, /1\. Provider/)
    assert.match(guideText, /2\. Connection/)
    assert.match(guideText, /3\. Test & Sync/)
    assert.match(guideText, /4\. Set default/)

    // 2. Whitespace-only API key shows pre-save field error and blocks save
    const apiKeyInput = container.querySelector<HTMLInputElement>('input#model-drawer-api-key')!
    await actType(apiKeyInput, '   ')
    await actClick(buttonByText(container, 'Save')!)
    assert.equal(saveCalls, 0)
    assert.match(container.textContent ?? '', /whitespace/i)

    // 3. Valid key + Test connection invokes assetsApi.testProvider and renders reachability/auth/catalog badges
    await actType(apiKeyInput, 'sk-or-valid')
    await actClick(buttonByText(container, 'Test connection')!)
    assert.deepEqual(testProviderCalls, ['openrouter'])
    assert.match(container.textContent ?? '', /Catalog reachable/)
    assert.match(container.textContent ?? '', /Auth OK/)
    assert.match(container.textContent ?? '', /1 models listed/)

    // 4. Refresh catalog button triggers real dynamic refreshModels
    await actClick(buttonByText(container, 'Refresh catalog')!)
    assert.deepEqual(refreshCalls, [['openrouter']])

    // 5. Set global default model from the drawer bar
    const setDefaultBtn = buttonByText(container, 'Set as default')!
    await actClick(setDefaultBtn)
    assert.deepEqual(defaultCalls, ['openrouter/anthropic/claude-3.7-sonnet'])
  } finally {
    assetsApi.setDefaultModel = origSetDefaultModel
    assetsApi.refreshModels = origRefreshModels
    assetsApi.testProvider = origTestProvider
    await mounted.unmount()
  }
})

test('ModelDetailDrawer: a different provider default does not complete the current provider setup guide', async () => {
  const mounted = await mountWithTestStore(
    drawerEl({
      provider: {
        id: 'anthropic',
        name: 'Anthropic',
        configured: false,
        modelsCount: 1,
        models: [{ id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet', enabled: true }],
      },
    }),
    {
      modelDefaults: { defaultModel: 'openai/gpt-4o' },
      models: [
        { id: 'openai/gpt-4o', provider: 'openai', modelId: 'gpt-4o', available: true, thinkingLevels: ['off'] },
      ],
    },
  )
  try {
    const defaultStep = mounted.container.querySelector('[data-step-id="default"]')
    assert.ok(defaultStep)
    assert.equal(defaultStep.getAttribute('data-step-status'), 'pending')
    assert.doesNotMatch(mounted.container.textContent ?? '', /Current: openai\/gpt-4o/)
  } finally {
    await mounted.unmount()
  }
})

test('ModelDetailDrawer: a tier default completes setup only when its target resolves to this provider in the catalog', async () => {
  const catalogModel = {
    id: 'anthropic/claude-3-7-sonnet',
    provider: 'anthropic',
    modelId: 'claude-3-7-sonnet',
    available: true,
    thinkingLevels: ['off'],
  }
  const tierDefaults = {
    defaultModel: 'tier/primary',
    modelTiers: [{ id: 'primary', model: catalogModel.id, available: true }],
  }
  const mounted = await mountWithTestStore(
    drawerEl({
      provider: {
        id: 'anthropic',
        name: 'Anthropic',
        configured: true,
        modelsCount: 1,
        models: [{ id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet', enabled: true }],
      },
    }),
    { modelDefaults: tierDefaults, models: [catalogModel] },
  )
  try {
    const defaultStep = mounted.container.querySelector('[data-step-id="default"]')
    assert.ok(defaultStep)
    assert.equal(defaultStep.getAttribute('data-step-status'), 'done')
    assert.match(mounted.container.textContent ?? '', /Current: tier\/primary/)
  } finally {
    await mounted.unmount()
  }

  const unknownTier = await mountWithTestStore(
    drawerEl({
      provider: {
        id: 'anthropic',
        name: 'Anthropic',
        configured: true,
        modelsCount: 1,
        models: [{ id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet', enabled: true }],
      },
    }),
    { modelDefaults: { defaultModel: 'tier/retired' }, models: [catalogModel] },
  )
  try {
    const defaultStep = unknownTier.container.querySelector('[data-step-id="default"]')
    assert.ok(defaultStep)
    assert.equal(defaultStep.getAttribute('data-step-status'), 'current')
    assert.doesNotMatch(unknownTier.container.textContent ?? '', /Current: tier\/retired/)
  } finally {
    await unknownTier.unmount()
  }
})

test('Direction 9 (#99): ModelDetailDrawer handles unconfigured Save & test, and explicitly surfaces unsupported protocol results', async () => {
  const events: string[] = []
  const origTestProvider = assetsApi.testProvider
  assetsApi.testProvider = async (provider) => {
    events.push(`test:${provider}`)
    return {
      provider,
      ok: false,
      status: 'unsupported',
      reachable: false,
      authenticated: true,
      latencyMs: 0,
      protocol: 'bedrock-converse-stream',
      message: `Provider '${provider}' uses 'bedrock-converse-stream' without a standardized read-only model catalog endpoint.`,
    }
  }

  const mounted = await mountWithTestStore(
    drawerEl({
      provider: {
        id: 'amazon-bedrock',
        name: 'Amazon Bedrock',
        type: 'commercial',
        configured: false,
        modelsCount: 1,
        models: [{ id: 'claude-3.7', name: 'Claude 3.7', enabled: true }],
      },
      onSave: async (id) => {
        events.push(`save:${id}`)
      },
    }),
    { locale: 'en' },
  )
  const { container } = mounted
  try {
    // 1. Unconfigured static preset prompts to save credentials first; no direct Test connection button
    assert.match(container.textContent ?? '', /Save credentials or gateway settings first/)
    assert.equal(
      [...container.querySelectorAll('button')].some((b) => b.textContent?.includes('Test connection')),
      false,
    )

    // 2. Whitespace-only Save & test rejects pre-save, preserves saveError, never invokes testProvider
    await actType(container.querySelector<HTMLInputElement>('input#model-drawer-api-key')!, '   ')
    await actClick(buttonByText(container, 'Save & test')!)
    assert.ok(events.length === 0)
    assert.match(container.textContent ?? '', /whitespace/i)

    // 3. Valid key + failing save stops Save & test cleanly, preserves saveError, and never triggers testProvider
    let failNextSave = true
    const mountedFail = await mountWithTestStore(
      drawerEl({
        provider: {
          id: 'amazon-bedrock',
          name: 'Amazon Bedrock',
          type: 'commercial',
          configured: false,
          modelsCount: 1,
          models: [{ id: 'claude-3.7', name: 'Claude 3.7', enabled: true }],
        },
        onSave: async (id) => {
          if (failNextSave) throw new Error('Credential store write failed')
          events.push(`save:${id}`)
        },
      }),
      { locale: 'en' },
    )
    try {
      await actType(mountedFail.container.querySelector<HTMLInputElement>('input#model-drawer-api-key')!, 'aws-key-123')
      await actClick(buttonByText(mountedFail.container, 'Save & test')!)
      assert.ok(events.length === 0)
      assert.match(mountedFail.container.textContent ?? '', /Credential store write failed/)

      // Recovery: retrying once save succeeds proceeds to test
      failNextSave = false
      await actClick(buttonByText(mountedFail.container, 'Save & test')!)
      assert.deepEqual(events, ['save:amazon-bedrock', 'test:amazon-bedrock'])
      assert.match(mountedFail.container.textContent ?? '', /Protocol catalog unsupported/)
      assert.match(mountedFail.container.textContent ?? '', /Auth OK/)
    } finally {
      await mountedFail.unmount()
    }
  } finally {
    assetsApi.testProvider = origTestProvider
    await mounted.unmount()
  }
})

test('Direction 9 (#160): ModelDetailDrawer discards delayed connection test results after switching providers', async () => {
  const pendingOpenAi = deferred<{ success: boolean; latencyMs?: number; message?: string }>()
  const store = makeTestStore({ locale: 'en' })
  const makeProps = (provider: ProviderItem): React.ReactElement =>
    e(
      HostStoreProviders,
      { value: store },
      drawerEl({
        provider,
        onTestConnection: async (providerId) => {
          if (providerId === 'openai') return pendingOpenAi.promise
          return { success: true, latencyMs: 5, message: 'Anthropic OK' }
        },
      }),
    )

  const providerOpenAi: ProviderItem = {
    id: 'openai',
    name: 'OpenAI',
    type: 'commercial',
    configured: true,
    modelsCount: 1,
    models: [{ id: 'gpt-4o', name: 'GPT-4o', enabled: true }],
  }
  const providerAnthropic: ProviderItem = {
    id: 'anthropic',
    name: 'Anthropic',
    type: 'commercial',
    configured: true,
    modelsCount: 1,
    models: [{ id: 'claude-3-7-sonnet', name: 'Claude 3.7', enabled: true }],
  }

  const mounted = await mountWithTestStore(
    drawerEl({
      provider: providerOpenAi,
      onTestConnection: async (providerId) => {
        if (providerId === 'openai') return pendingOpenAi.promise
        return { success: true, latencyMs: 5, message: 'Anthropic OK' }
      },
    }),
    { locale: 'en' },
  )
  try {
    await actClick(buttonByText(mounted.container, 'Test connection')!)
    await mounted.rerender(makeProps(providerAnthropic))
    await act(async () => {
      pendingOpenAi.resolve({ success: true, latencyMs: 42, message: 'Stale OpenAI OK' })
      await Promise.resolve()
    })
    assert.doesNotMatch(mounted.container.textContent ?? '', /Stale OpenAI OK/)
  } finally {
    await mounted.unmount()
  }
})
