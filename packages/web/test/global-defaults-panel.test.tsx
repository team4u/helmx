import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ACTION_CATALOG_HEADERS } from '@helmx/protocol/browser'
import { deferred } from '@helmx/test-kit'
import * as React from 'react'
import { act } from 'react'
import { actClick, actType, buttonByText, ensureHappyDom, mountDomRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
const { ModelCenter } = await import('../src/models/ModelCenter.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { buildGlobalDefaultsOverrideOverview, modelThinkingLevelsFromRows, reviewModelThinkingRows, rowsFromModelThinkingLevels } = await import('../src/models/global-defaults-model.js')

const e = React.createElement
const CATALOG_MODELS = [
  { id: 'anthropic/claude-3-7-sonnet', provider: 'anthropic', modelId: 'claude-3-7-sonnet', available: true, thinkingLevels: ['off', 'low', 'high'] },
  { id: 'openai/gpt-4o-mini', provider: 'openai', modelId: 'gpt-4o-mini', available: true, thinkingLevels: ['off', 'low', 'medium'] },
]
const ARRAY_ENDPOINTS = new Set(['/api/models/providers', '/api/credentials', '/api/skills', '/api/profiles', '/api/providers'])
const defaultSavePayload = (overrides: Record<string, unknown> = {}) => ({
  ok: true, defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'low',
  modelThinkingLevels: {}, defaultCompactionModel: '', defaultCompactionThinkingLevel: '', ...overrides,
})

interface MountDefaultsOptions {
  models?: Array<(typeof CATALOG_MODELS)[number] & { executionMode?: 'llm' | 'agent_turn' }>
  modelDefaults?: {
    defaultModel?: string; defaultThinkingLevel?: string; modelThinkingLevels?: Record<string, string>
    defaultCompactionModel?: string; defaultCompactionThinkingLevel?: string
    modelTiers?: Array<{ id: string; model: string; thinkingLevel?: string; description?: string; available: boolean; executionMode?: 'llm' | 'agent_turn'; thinkingLevels?: string[] }>
  }
  onRequest?: (path: string, init?: RequestInit) => Promise<Response | undefined> | Response | undefined
}

async function mountDefaultsPanel(savedMap: Record<string, string>, options: MountDefaultsOptions = {}) {
  const models = options.models ?? CATALOG_MODELS
  const savedDefaults = { defaultModel: '', defaultThinkingLevel: '', modelThinkingLevels: { ...savedMap }, defaultCompactionModel: '', defaultCompactionThinkingLevel: '', ...options.modelDefaults }
  const store = makeTestStore({ primaryTarget: { kind: 'models', tab: 'defaults' }, models, modelDefaults: savedDefaults })
  const levels: Record<string, string> = { ...savedDefaults.modelThinkingLevels }
  const putBodies: Array<Record<string, unknown>> = []
  const requestedPaths: string[] = []

  const restoreFetch = stubFetch(async (input, init) => {
    const path = String(input)
    requestedPaths.push(path)
    const custom = options.onRequest ? await options.onRequest(path, init) : undefined
    if (custom !== undefined) return custom
    if (path === '/api/models/default' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      putBodies.push(body)
      if (body.modelThinkingLevels !== undefined) {
        for (const key of Object.keys(levels)) delete levels[key]
        Object.assign(levels, body.modelThinkingLevels)
      }
      if (body.modelThinking !== undefined) {
        if (body.modelThinkingLevel === '') delete levels[String(body.modelThinking)]
        else levels[String(body.modelThinking)] = String(body.modelThinkingLevel)
      }
      if (typeof body.model === 'string') savedDefaults.defaultModel = body.model
      if (typeof body.thinkingLevel === 'string') savedDefaults.defaultThinkingLevel = body.thinkingLevel
      return jsonOk(defaultSavePayload({ defaultModel: savedDefaults.defaultModel, defaultThinkingLevel: savedDefaults.defaultThinkingLevel, modelThinkingLevels: { ...levels } }))
    }
    if (path === '/api/models/override-counts') return jsonOk({ sessionOverrideCount: 7, tempOverrideCount: 2 })
    if (path === '/api/models') {
      return jsonOk({
        models: models.map((m) => ({ provider: m.provider, modelId: m.modelId, available: m.available })),
        thinkingLevels: Object.fromEntries(models.map((m) => [m.id, m.thinkingLevels])),
        defaultModel: savedDefaults.defaultModel, defaultThinkingLevel: savedDefaults.defaultThinkingLevel,
        modelThinkingLevels: { ...levels }, defaultCompactionModel: savedDefaults.defaultCompactionModel,
        defaultCompactionThinkingLevel: savedDefaults.defaultCompactionThinkingLevel,
        ...(savedDefaults.modelTiers !== undefined ? { modelTiers: savedDefaults.modelTiers } : {}),
      })
    }
    if (path === '/api/actions') return jsonOk([], { headers: ACTION_CATALOG_HEADERS })
    return jsonOk(ARRAY_ENDPOINTS.has(path) ? [] : { ok: true })
  })

  const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(ModelCenter, { inlineDialog: true })))
  return { container: mounted.container, putBodies, requestedPaths, store, unmount: () => { restoreFetch(); mounted.unmount() } }
}

async function withDefaultsPanel(savedMap: Record<string, string>, options: MountDefaultsOptions, fn: (panel: Awaited<ReturnType<typeof mountDefaultsPanel>>) => Promise<void> | void) {
  const panel = await mountDefaultsPanel(savedMap, options)
  try { await fn(panel) } finally { panel.unmount() }
}

const findSaveBtn = (container: HTMLElement) => buttonByText(container, /^(Save|Saving…)$/)!
async function pickModelOption(triggerBtn: HTMLButtonElement, needle: string): Promise<void> {
  await actClick(triggerBtn)
  const row = [...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-popover button.composer-model-row-main')].find((b) => b.textContent?.includes(needle))!
  assert.ok(row !== undefined, `option "${needle}"`)
  await actClick(row)
}

test('global-defaults-model: row conversion, validation, and tier override preview', () => {
  assert.deepEqual(rowsFromModelThinkingLevels({ 'openai/gpt-4o': 'high', 'openrouter/vendor/nested': 'max' }), [{ model: 'openai/gpt-4o', level: 'high' }, { model: 'openrouter/vendor/nested', level: 'max' }])
  assert.deepEqual([rowsFromModelThinkingLevels(undefined), reviewModelThinkingRows([]), reviewModelThinkingRows([{ model: '', level: '' }])], [[], null, null])
  assert.deepEqual(reviewModelThinkingRows([{ model: 'p/m1', level: '' }]), { kind: 'missingLevel', model: 'p/m1' })
  assert.deepEqual(reviewModelThinkingRows([{ model: 'p/m1', level: 'high' }, { model: 'p/m1', level: 'low' }]), { kind: 'duplicate', model: 'p/m1' })
  assert.deepEqual(modelThinkingLevelsFromRows([{ model: 'p/m1', level: 'max' }, { model: 'p/m3', level: 'off' }]), { 'p/m1': 'max', 'p/m3': 'off' })
  assert.deepEqual(modelThinkingLevelsFromRows([{ model: '', level: '' }]), {})

  const modelTiers = [{ id: 'coding', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', available: true, thinkingLevels: ['off', 'low', 'high'] }]
  const overview = buildGlobalDefaultsOverrideOverview({
    globalModel: 'openai/gpt-4o-mini', globalThinkingLevel: 'medium',
    profiles: [{ id: 'coder', name: 'Coder', model: 'tier/coding', defaultModel: 'tier/coding' }],
    overrideCounts: { sessionOverrideCount: 7, tempOverrideCount: 2 }, previewProfileId: 'coder', catalog: { models: CATALOG_MODELS, modelTiers, modelThinkingLevels: {} },
  }, (k) => k)
  assert.equal(overview.effectiveModelLabel, 'tier/coding (high) -> anthropic/claude-3-7-sonnet')
})

test('GlobalDefaultsPanel: per-model rows, validation block, precedence, tier clamping, and T13 compaction exclusion', async () => {
  await withDefaultsPanel({ 'anthropic/claude-3-7-sonnet': 'high' }, {}, async (panel) => {
    assert.ok(panel.requestedPaths.includes('/api/models/override-counts'))
    const overview = panel.container.querySelector('[data-search-anchor="models:defaults.override"]')?.textContent ?? ''
    assert.match(overview, /7 conversations/)
    assert.match(overview, /2 conversations/)
    const rowBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-permodel-0')!
    assert.ok(rowBtn.textContent?.includes('claude-3-7-sonnet') && rowBtn.textContent?.includes('high') && panel.container.textContent?.includes('Per-model thinking defaults'))
    await actClick(panel.container.querySelector<HTMLButtonElement>('.model-defaults-row button[aria-label="Remove this entry"]')!)
    assert.ok(panel.container.querySelector('#model-defaults-permodel-0') === null)
    await actClick(findSaveBtn(panel.container))
    assert.deepEqual(panel.putBodies, [{ modelThinkingLevels: {} }])
  })

  await withDefaultsPanel({}, {}, async (panel) => {
    await actClick(buttonByText(panel.container, /^Add$/)!)
    await pickModelOption(panel.container.querySelector<HTMLButtonElement>('#model-defaults-permodel-0')!, 'claude-3-7-sonnet')
    const saveBtn = findSaveBtn(panel.container)
    await actClick(saveBtn)
    assert.ok(panel.putBodies.length === 0 && !saveBtn.disabled && saveBtn.getAttribute('aria-busy') !== 'true' && panel.container.textContent?.includes('Set a thinking level for anthropic/claude-3-7-sonnet'))
  })

  await withDefaultsPanel({}, {
    models: CATALOG_MODELS,
    modelDefaults: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'low', modelThinkingLevels: { 'anthropic/claude-3-7-sonnet': 'high', 'openai/gpt-4o-mini': 'medium' } },
  }, async (panel) => {
    const defBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!
    const status = () => panel.container.querySelector('.model-defaults-status')?.textContent ?? ''
    assert.ok(defBtn.textContent?.includes('claude-3-7-sonnet') && defBtn.textContent?.includes('· high') && !defBtn.textContent?.includes('· low') && status().includes('thinking level: high') && !status().includes('thinking level: low)'))
    await actClick(defBtn)
    await actClick([...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-popover .composer-model-level-chip')].find((b) => b.textContent === 'low')!)
    assert.match(defBtn.textContent ?? '', /· high/)
    await pickModelOption(defBtn, 'gpt-4o-mini')
    assert.ok(defBtn.textContent?.includes('gpt-4o-mini') && defBtn.textContent?.includes('· medium') && !defBtn.textContent?.includes('· low'))
  })

  await withDefaultsPanel({}, {
    models: [{ id: 'faux/sol', provider: 'faux', modelId: 'sol', available: true, thinkingLevels: ['high', 'xhigh'] }, { id: 'faux/omni', provider: 'faux', modelId: 'omni', available: true, thinkingLevels: ['off', 'high', 'xhigh', 'max'] }],
    modelDefaults: { defaultModel: 'tier/reviewer', defaultThinkingLevel: 'high', modelThinkingLevels: {}, modelTiers: [{ id: 'reviewer', model: 'faux/sol', thinkingLevel: 'max', available: true, thinkingLevels: ['high', 'xhigh'] }, { id: 'scout', model: 'faux/omni', thinkingLevel: 'max', available: true, thinkingLevels: ['off', 'high', 'xhigh', 'max'] }] },
  }, async (panel) => {
    const defBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!
    const status = () => panel.container.querySelector('.model-defaults-status')?.textContent ?? ''
    assert.ok(defBtn.textContent?.includes('tier/reviewer') && defBtn.textContent?.includes('· xhigh') && !defBtn.textContent?.includes('· high') && status().includes('thinking level: xhigh') && !status().includes('thinking level: high)'))
    await pickModelOption(defBtn, 'tier/scout')
    assert.ok(defBtn.textContent?.includes('tier/scout') && defBtn.textContent?.includes('· max'))
    await actClick(findSaveBtn(panel.container))
    assert.deepEqual(panel.putBodies, [{ model: 'tier/scout', thinkingLevel: '' }])
    assert.match(status(), /thinking level: max/)
  })

  await withDefaultsPanel({}, {
    models: [{ id: 'openai/gpt-4o-mini', provider: 'openai', modelId: 'gpt-4o-mini', available: true, thinkingLevels: ['off', 'low'] }, { id: 'acp/codex/o3', provider: 'acp', modelId: 'codex/o3', available: true, executionMode: 'agent_turn', thinkingLevels: ['off', 'high'] }],
    modelDefaults: { modelTiers: [{ id: 'fast', model: 'openai/gpt-4o-mini', available: true, thinkingLevels: ['off', 'low'] }, { id: 'coding', model: 'acp/codex/o3', available: true, executionMode: 'agent_turn', thinkingLevels: ['off', 'high'] }] },
  }, async (panel) => {
    const compBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-compaction-model')!
    await actClick(compBtn)
    const compText = document.body.querySelector<HTMLElement>('.composer-model-popover')!.textContent ?? ''
    assert.ok(compText.includes('gpt-4o-mini') && compText.includes('tier/fast') && !compText.includes('acp/codex') && !compText.includes('tier/coding'))
    await actClick(compBtn)
    await actClick(panel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!)
    const defText = document.body.querySelector<HTMLElement>('.composer-model-popover')!.textContent ?? ''
    assert.ok(defText.includes('acp/codex') && defText.includes('tier/coding'))
  })
})

test('GlobalDefaultsPanel: mid-save refresh recovery, external sync race, 500 retry and unmount suppression', async () => {
  const profilesGate = deferred<Response>()
  let profilesCalls = 0
  try {
    await withDefaultsPanel({}, { modelDefaults: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'low' }, onRequest: (p) => (p === '/api/profiles' && ++profilesCalls === 1 ? profilesGate.promise : undefined) }, async (panel) => {
      const defBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!
      await pickModelOption(defBtn, 'gpt-4o-mini')
      const saveBtn = findSaveBtn(panel.container)
      await actClick(saveBtn)
      assert.deepEqual([panel.putBodies[0]?.model, saveBtn.disabled, saveBtn.getAttribute('aria-busy')], ['openai/gpt-4o-mini', true, 'true'])
      await act(async () => { profilesGate.resolve(jsonOk([])) })
      const recovered = findSaveBtn(panel.container)
      assert.ok(recovered.disabled && recovered.getAttribute('aria-busy') !== 'true' && panel.container.querySelector('[role="status"]') === null && !panel.container.textContent?.includes('Configuration saved') && panel.store.getSnapshot().notices.some((n) => n.level === 'success' && n.title === 'Saved global model defaults' && n.body === undefined))
      await pickModelOption(defBtn, 'claude-3-7-sonnet')
      await actClick(recovered)
      assert.deepEqual([panel.putBodies.length, panel.putBodies[1]?.model, findSaveBtn(panel.container).disabled], [2, 'anthropic/claude-3-7-sonnet', true])
    })
  } finally { profilesGate.resolve(jsonOk([])) }

  const putGate = deferred<Response>()
  let putCalls = 0
  let externalModel = 'anthropic/claude-3-7-sonnet'
  try {
    await withDefaultsPanel({}, {
      modelDefaults: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'low' },
      onRequest: (path, init) => {
        if (path === '/api/models/default' && init?.method === 'PUT' && ++putCalls === 1) return putGate.promise
        if (path === '/api/models' && putCalls === 1) return jsonOk({ models: CATALOG_MODELS.map((m) => ({ provider: m.provider, modelId: m.modelId, available: m.available })), thinkingLevels: Object.fromEntries(CATALOG_MODELS.map((m) => [m.id, m.thinkingLevels])), defaultModel: externalModel, defaultThinkingLevel: 'high', modelThinkingLevels: {}, defaultCompactionModel: '', defaultCompactionThinkingLevel: '' })
        return undefined
      },
    }, async (panel) => {
      await pickModelOption(panel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!, 'gpt-4o-mini')
      await actClick(findSaveBtn(panel.container))
      assert.equal(findSaveBtn(panel.container).disabled, true)
      externalModel = 'openai/gpt-4o-mini'
      await act(async () => { await panel.store.actions.refreshAssets() })
      assert.ok(findSaveBtn(panel.container).disabled && panel.container.querySelector('.model-defaults-status')?.textContent?.includes('openai/gpt-4o-mini'))
      const before = panel.requestedPaths.length
      await act(async () => { putGate.resolve(jsonOk(defaultSavePayload())) })
      assert.ok(panel.requestedPaths.length === before && panel.store.getSnapshot().notices.length === 0 && !findSaveBtn(panel.container).disabled && panel.container.querySelector('[role="alert"]')?.textContent?.includes('Defaults changed'))
      await actClick(findSaveBtn(panel.container))
      assert.deepEqual([putCalls, findSaveBtn(panel.container).disabled, panel.store.getSnapshot().notices[0]?.title], [2, true, 'Saved global model defaults'])
    })
  } finally { putGate.resolve(jsonOk(defaultSavePayload())) }

  let shouldFail = true
  await withDefaultsPanel({}, { modelDefaults: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'high' }, onRequest: (p, i) => (p === '/api/models/default' && i?.method === 'PUT' && shouldFail ? jsonOk({ error: 'Save failed on server' }, 500) : undefined) }, async (panel) => {
    await pickModelOption(panel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!, 'gpt-4o-mini')
    await actClick(findSaveBtn(panel.container))
    assert.ok(!findSaveBtn(panel.container).disabled && panel.container.querySelector('[role="alert"]') !== null)
    shouldFail = false
    await actClick(findSaveBtn(panel.container))
    assert.ok(panel.putBodies.length === 1 && findSaveBtn(panel.container).disabled && panel.container.querySelector('[role="alert"]') === null && panel.container.querySelector('[role="status"]') === null && panel.store.getSnapshot().notices.some((n) => n.level === 'success' && n.title === 'Saved global model defaults' && n.body === undefined))
  })

  const unmountGate = deferred<Response>()
  const uPanel = await mountDefaultsPanel({}, { modelDefaults: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'high' }, onRequest: (p, i) => (p === '/api/models/default' && i?.method === 'PUT' ? unmountGate.promise : undefined) })
  const mockedFetch = globalThis.fetch
  await pickModelOption(uPanel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!, 'gpt-4o-mini')
  await actClick(findSaveBtn(uPanel.container))
  assert.equal(findSaveBtn(uPanel.container).disabled, true)
  const pathsBefore = uPanel.requestedPaths.length
  uPanel.unmount()
  const restoreAgain = stubFetch(mockedFetch)
  try {
    await act(async () => { unmountGate.resolve(jsonOk(defaultSavePayload({ defaultThinkingLevel: 'high' }))); await Promise.resolve() })
    assert.equal(uPanel.requestedPaths.length, pathsBefore)
  } finally { restoreAgain() }

})

test('GlobalDefaultsPanel: sticky actions survive filtering, drafts survive navigation and cancel uses the latest defaults', async () => {
  const defaults = { defaultModel: 'openai/gpt-4o-mini', defaultThinkingLevel: 'medium', defaultCompactionModel: '', modelThinkingLevels: {} }
  const store = makeTestStore({
    locale: 'en', models: CATALOG_MODELS, modelDefaults: defaults,
    profiles: [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder', model: 'anthropic/claude-3-7-sonnet', defaultModel: 'anthropic/claude-3-7-sonnet' }],
    conversations: [],
  })
  const restoreCounts = stubFetch(async input => String(input) === '/api/models/override-counts'
    ? jsonOk({ sessionOverrideCount: 1, tempOverrideCount: 1 }) : jsonOk([]))
  const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(ModelCenter)))
  const { container } = mounted
  try {
    await actClick([...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').includes('Global default'))!)
    for (const label of ['Global', 'Profile', 'Session', 'Temporary', 'openai/gpt-4o-mini (medium)', '1 of 2 profiles pinned', '1 conversations']) {
      assert.ok((container.textContent ?? '').includes(label), label)
    }
    const body = container.querySelector('.screen-host-body > .screen-container')!
    assert.ok(body.lastElementChild?.matches('.helmx-editor-actions[data-sticky]'))
    assert.equal(body.querySelectorAll('.model-defaults-panel > .helmx-card-subtle').length, 3)
    assert.ok(findSaveBtn(container).disabled)
    await actClick(buttonByText(container, /^Add$/)!)
    assert.ok(findSaveBtn(container).disabled)
    const catalog = store as unknown as { patchCatalog(p: unknown): void }
    await act(() => catalog.patchCatalog({ modelDefaults: { ...defaults, modelThinkingLevels: { 'openai/gpt-4o-mini': 'low' } } }))
    assert.equal(container.querySelectorAll('.model-defaults-row').length, 2)
    assert.ok(findSaveBtn(container).disabled)
    await act(() => catalog.patchCatalog({ modelDefaults: defaults }))
    await actClick(buttonByText(container, 'Cancel')!)
    assert.ok(!container.querySelector('.model-defaults-row'))
    await pickModelOption(container.querySelector<HTMLButtonElement>('#model-defaults-model')!, 'claude-3-7-sonnet')
    assert.ok(!findSaveBtn(container).disabled)
    await actClick(buttonByText(container, /^Providers$/)!)
    assert.ok(container.querySelector('#model-defaults-model') === null)
    await actClick(buttonByText(container, /^Global default$/)!)
    await act(async () => {
      ;(store as unknown as { patchCatalog(p: unknown): void }).patchCatalog({ modelDefaults: { defaultModel: 'openai/gpt-4o-mini', defaultThinkingLevel: 'medium', defaultCompactionModel: 'openai/gpt-4o-mini', modelThinkingLevels: {} } })
    })
    assert.ok((container.querySelector('#model-defaults-model')?.textContent ?? '').includes('claude-3-7-sonnet'))

    assert.match(container.querySelector('#model-defaults-compaction-model')?.textContent ?? '', /gpt-4o-mini/)

    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search global defaults"]')!
    await actType(searchInput, 'compaction')
    assert.ok(container.querySelector('[data-search-anchor="models:defaults.compaction"]') !== null && container.querySelector('[data-search-anchor="models:defaults.model"]') === null)
    await actType(searchInput, 'nonexistent-setting-xyz')
    assert.ok((container.textContent ?? '').includes('No matching settings'))
    assert.ok(!findSaveBtn(container).disabled)
    await actClick(buttonByText(container, 'Cancel')!)
    assert.ok(findSaveBtn(container).disabled)
    await actType(searchInput, '')
    assert.match(container.querySelector('#model-defaults-model')?.textContent ?? '', /gpt-4o-mini/)
    assert.match(container.querySelector('#model-defaults-compaction-model')?.textContent ?? '', /gpt-4o-mini/)
  } finally {
    restoreCounts()
    mounted.unmount()
  }
})
