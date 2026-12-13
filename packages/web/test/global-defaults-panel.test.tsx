/**
 * GlobalDefaultsPanel per-model thinking defaults (Settings -> Models -> Global default tab):
 * - pure row/validate helpers of `global-defaults-model.ts` (map <-> rows, partial/duplicate
 *   rejection and complete-map conversion for atomic save);
 * - panel behavior with a real happy-dom mount: saved per-model defaults render as ModelPickerControl
 *   rows, remove + save submits one empty map, and a partially filled row blocks saving with a
 *   locale error before any request.
 *
 * Import convention: `ensureHappyDom()` must run before dynamically loading the Radix dependency
 * graph (same as agent-standby / composer tests), otherwise interactive popovers cannot expand.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import * as React from 'react'
import { act } from 'react'
import { actClick, actType, buttonByText, ensureHappyDom, mountDomRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
const { ModelCenter } = await import('../src/models/ModelCenter.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const {
  modelThinkingLevelsFromRows,
  reviewModelThinkingRows,
  rowsFromModelThinkingLevels,
} = await import('../src/models/global-defaults-model.js')

const e = React.createElement

const CATALOG_MODELS = [
  { id: 'anthropic/claude-3-7-sonnet', provider: 'anthropic', modelId: 'claude-3-7-sonnet', available: true,
    thinkingLevels: ['off', 'low', 'high'] },
  { id: 'openai/gpt-4o-mini', provider: 'openai', modelId: 'gpt-4o-mini', available: true,
    thinkingLevels: ['off', 'low', 'medium'] },
]

const defaultSavePayload = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  defaultModel: 'anthropic/claude-3-7-sonnet',
  defaultThinkingLevel: 'low',
  modelThinkingLevels: {},
  defaultCompactionModel: '',
  defaultCompactionThinkingLevel: '',
  ...overrides,
})

test('global-defaults-model: rows map conversion and validation', () => {
  assert.deepEqual(
    rowsFromModelThinkingLevels({ 'openai/gpt-4o': 'high', 'openrouter/vendor/nested': 'max' }),
    [
      { model: 'openai/gpt-4o', level: 'high' },
      { model: 'openrouter/vendor/nested', level: 'max' },
    ],
  )
  assert.deepEqual(rowsFromModelThinkingLevels(undefined), [])

  assert.equal(reviewModelThinkingRows([]), null)
  assert.equal(reviewModelThinkingRows([{ model: '', level: '' }]), null)
  assert.deepEqual(reviewModelThinkingRows([{ model: 'p/m1', level: '' }]), { kind: 'missingLevel', model: 'p/m1' })
  assert.deepEqual(
    reviewModelThinkingRows([{ model: 'p/m1', level: 'high' }, { model: 'p/m1', level: 'low' }]),
    { kind: 'duplicate', model: 'p/m1' },
  )
  assert.deepEqual(
    modelThinkingLevelsFromRows([{ model: 'p/m1', level: 'max' }, { model: 'p/m3', level: 'off' }]),
    { 'p/m1': 'max', 'p/m3': 'off' },
  )
  assert.deepEqual(modelThinkingLevelsFromRows([{ model: '', level: '' }]), {})
})

interface PanelMount {
  container: HTMLElement
  putBodies: Array<Record<string, unknown>>
  requestedPaths: string[]
  store: ReturnType<typeof makeTestStore>
  unmount: () => void
}

interface MountDefaultsOptions {
  models?: Array<(typeof CATALOG_MODELS)[number] & { executionMode?: 'llm' | 'agent_turn' }>
  modelDefaults?: {
    defaultModel?: string
    defaultThinkingLevel?: string
    modelThinkingLevels?: Record<string, string>
    defaultCompactionModel?: string
    defaultCompactionThinkingLevel?: string
    modelTiers?: Array<{
      id: string
      model: string
      thinkingLevel?: string
      description?: string
      available: boolean
      executionMode?: 'llm' | 'agent_turn'
      thinkingLevels?: string[]
    }>
  }
  onRequest?: (path: string, init?: RequestInit) => Promise<Response | undefined> | Response | undefined
}

async function mountDefaultsPanel(savedMap: Record<string, string>,
  options: MountDefaultsOptions = {}): Promise<PanelMount> {
  const models = options.models ?? CATALOG_MODELS
  const savedDefaults = {
    defaultModel: '',
    defaultThinkingLevel: '',
    modelThinkingLevels: { ...savedMap },
    defaultCompactionModel: '',
    defaultCompactionThinkingLevel: '',
    ...options.modelDefaults,
  }
  const store = makeTestStore({
    primaryTarget: { kind: 'models', tab: 'defaults' },
    models,
    modelDefaults: savedDefaults,
  })
  const levels: Record<string, string> = { ...savedDefaults.modelThinkingLevels }
  const putBodies: Array<Record<string, unknown>> = []
  const requestedPaths: string[] = []
  const ARRAY_ENDPOINTS = new Set([
    '/api/models/providers',
    '/api/credentials',
    '/api/skills',
    '/api/profiles',
    '/api/providers',
    '/api/actions',
  ])

  const restoreFetch = stubFetch(async (input, init) => {
    const path = typeof input === 'string' ? input : input.toString()
    requestedPaths.push(path)
    if (options.onRequest) {
      const custom = await options.onRequest(path, init)
      if (custom !== undefined) return custom
    }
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
      savedDefaults.defaultModel = typeof body.model === 'string' ? body.model : ''
      savedDefaults.defaultThinkingLevel = typeof body.thinkingLevel === 'string' ? body.thinkingLevel : ''
      return jsonOk(
        defaultSavePayload({
          defaultModel: savedDefaults.defaultModel,
          defaultThinkingLevel: savedDefaults.defaultThinkingLevel,
          modelThinkingLevels: { ...levels },
        }),
      )
    }
    if (path === '/api/models') {
      return jsonOk({
        models: models.map((m) => ({ provider: m.provider, modelId: m.modelId, available: m.available })),
        thinkingLevels: Object.fromEntries(models.map((m) => [m.id, m.thinkingLevels])),
        defaultModel: savedDefaults.defaultModel,
        defaultThinkingLevel: savedDefaults.defaultThinkingLevel,
        modelThinkingLevels: { ...levels },
        defaultCompactionModel: savedDefaults.defaultCompactionModel,
        defaultCompactionThinkingLevel: savedDefaults.defaultCompactionThinkingLevel,
        ...(savedDefaults.modelTiers !== undefined ? { modelTiers: savedDefaults.modelTiers } : {}),
      })
    }
    if (ARRAY_ENDPOINTS.has(path)) return jsonOk([])
    return jsonOk({ ok: true })
  })

  const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(ModelCenter, { inlineDrawer: true })))
  return {
    container: mounted.container,
    putBodies,
    requestedPaths,
    store,
    unmount: () => {
      restoreFetch()
      mounted.unmount()
    },
  }
}

async function withDefaultsPanel(
  savedMap: Record<string, string>,
  options: MountDefaultsOptions,
  fn: (panel: PanelMount) => Promise<void> | void,
): Promise<void> {
  const panel = await mountDefaultsPanel(savedMap, options)
  try {
    await fn(panel)
  } finally {
    panel.unmount()
  }
}

const findSaveBtn = (container: HTMLElement) =>
  buttonByText(container, /Save global defaults|Saving/)!

async function pickModelOption(triggerBtn: HTMLButtonElement, needle: string): Promise<void> {
  await actClick(triggerBtn)
  const popover = document.body.querySelector('.composer-model-popover')
  assert.ok(popover !== null, 'model picker popover opens')
  const row = [...popover.querySelectorAll<HTMLButtonElement>('button.composer-model-row-main')].find((b) =>
    b.textContent?.includes(needle),
  )
  assert.ok(row !== undefined, `option containing "${needle}" exists`)
  await actClick(row)
}

test('GlobalDefaultsPanel: per-model rows render from saved defaults; remove + save submits an empty map', async () => {
  await withDefaultsPanel({ 'anthropic/claude-3-7-sonnet': 'high' }, {}, async (panel) => {
    const rowBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-permodel-0')!
    assert.ok(rowBtn !== null)
    assert.match(rowBtn.textContent ?? '', /claude-3-7-sonnet/)
    assert.match(rowBtn.textContent ?? '', /high/)
    assert.match(panel.container.textContent ?? '', /Per-model thinking defaults/)

    const removeBtn = panel.container.querySelector<HTMLButtonElement>(
      '.model-defaults-row button[aria-label="Remove this entry"]',
    )!
    assert.ok(removeBtn !== null)
    await actClick(removeBtn)
    assert.ok(panel.container.querySelector('#model-defaults-permodel-0') === null)

    await actClick(findSaveBtn(panel.container))
    assert.deepEqual(panel.putBodies, [
      { model: '', thinkingLevel: '', compactionModel: '', compactionThinkingLevel: '', modelThinkingLevels: {} },
    ])
  })
})

test('GlobalDefaultsPanel: partially filled per-model rows block saving with a locale error and no request', async () => {
  await withDefaultsPanel({}, {}, async (panel) => {
    await actClick(buttonByText(panel.container, /Add model default/)!)
    const rowBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-permodel-0')!
    assert.ok(rowBtn !== null)
    await pickModelOption(rowBtn, 'claude-3-7-sonnet')
    assert.match(rowBtn.textContent ?? '', /claude-3-7-sonnet/)

    const saveBtn = findSaveBtn(panel.container)
    await actClick(saveBtn)
    assert.equal(panel.putBodies.length, 0)
    assert.equal(saveBtn.disabled, false)
    assert.notEqual(saveBtn.getAttribute('aria-busy'), 'true')
    assert.match(panel.container.textContent ?? '', /Set a thinking level for anthropic\/claude-3-7-sonnet/)
  })
})

test('GlobalDefaultsPanel: configured per-model default outranks the global level on the default model trigger and status row', async () => {
  await withDefaultsPanel(
    {},
    {
      models: CATALOG_MODELS,
      modelDefaults: {
        defaultModel: 'anthropic/claude-3-7-sonnet',
        defaultThinkingLevel: 'low',
        modelThinkingLevels: { 'anthropic/claude-3-7-sonnet': 'high', 'openai/gpt-4o-mini': 'medium' },
      },
    },
    async (panel) => {
      const defaultBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!
      assert.match(defaultBtn.textContent ?? '', /claude-3-7-sonnet/)
      assert.match(defaultBtn.textContent ?? '', /· high/)
      assert.doesNotMatch(defaultBtn.textContent ?? '', /· low/)
      const statusText = () => panel.container.querySelector('.model-defaults-status')?.textContent ?? ''
      assert.match(statusText(), /thinking level: high/)
      assert.doesNotMatch(statusText(), /thinking level: low\)/)

      await actClick(defaultBtn)
      const lowChip = [
        ...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-popover .composer-model-level-chip'),
      ].find((b) => b.textContent === 'low')!
      assert.ok(lowChip !== undefined)
      await actClick(lowChip)
      assert.match(defaultBtn.textContent ?? '', /· high/)

      await pickModelOption(defaultBtn, 'gpt-4o-mini')
      assert.match(defaultBtn.textContent ?? '', /gpt-4o-mini/)
      assert.match(defaultBtn.textContent ?? '', /· medium/)
      assert.doesNotMatch(defaultBtn.textContent ?? '', /· low/)
    },
  )
})

test('GlobalDefaultsPanel: a selected model tier shows its own preset (kernel-clamped) on the trigger and in the status row', async () => {
  await withDefaultsPanel(
    {},
    {
      models: [
        { id: 'faux/sol', provider: 'faux', modelId: 'sol', available: true, thinkingLevels: ['high', 'xhigh'] },
        { id: 'faux/omni', provider: 'faux', modelId: 'omni', available: true,
          thinkingLevels: ['off', 'high', 'xhigh', 'max'] },
      ],
      modelDefaults: {
        defaultModel: 'tier/reviewer',
        defaultThinkingLevel: 'high',
        modelThinkingLevels: {},
        modelTiers: [
          { id: 'reviewer', model: 'faux/sol', thinkingLevel: 'max', available: true,
            thinkingLevels: ['high', 'xhigh'] },
          { id: 'scout', model: 'faux/omni', thinkingLevel: 'max', available: true,
            thinkingLevels: ['off', 'high', 'xhigh', 'max'] },
        ],
      },
    },
    async (panel) => {
      const defaultBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!
      const statusText = () => panel.container.querySelector('.model-defaults-status')?.textContent ?? ''
      assert.match(defaultBtn.textContent ?? '', /tier\/reviewer/)
      assert.match(defaultBtn.textContent ?? '', /· xhigh/)
      assert.doesNotMatch(defaultBtn.textContent ?? '', /· high/)
      assert.match(statusText(), /thinking level: xhigh/)
      assert.doesNotMatch(statusText(), /thinking level: high\)/)

      await pickModelOption(defaultBtn, 'tier/scout')
      assert.match(defaultBtn.textContent ?? '', /tier\/scout/)
      assert.match(defaultBtn.textContent ?? '', /· max/)

      await actClick(findSaveBtn(panel.container))
      assert.equal(panel.putBodies.length, 1)
      assert.equal(panel.putBodies[0]?.model, 'tier/scout')
      assert.equal(panel.putBodies[0]?.thinkingLevel, '')
      assert.match(statusText(), /thinking level: max/)
    },
  )
})

test('GlobalDefaultsPanel: save recovers clickable state after refreshAssets updates defaultModelInfo mid-save and supports a second save', async () => {
  const firstProfilesGate = deferred<Response>()
  let profilesCalls = 0
  try {
    await withDefaultsPanel(
      {},
      {
        modelDefaults: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'low' },
        onRequest: (path) =>
          (path === '/api/profiles' && ++profilesCalls === 1 ? firstProfilesGate.promise : undefined),
      },
      async (panel) => {
        const defaultBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!
        await pickModelOption(defaultBtn, 'gpt-4o-mini')

        const saveBtn = findSaveBtn(panel.container)
        assert.equal(saveBtn.disabled, false)
        await actClick(saveBtn)
        assert.equal(panel.putBodies.length, 1)
        assert.equal(panel.putBodies[0]?.model, 'openai/gpt-4o-mini')
        assert.equal(saveBtn.disabled, true)
        assert.equal(saveBtn.getAttribute('aria-busy'), 'true')

        await act(async () => {
          firstProfilesGate.resolve(jsonOk([]))
        })

        const recoveredBtn = findSaveBtn(panel.container)
        assert.equal(recoveredBtn.disabled, false)
        assert.notEqual(recoveredBtn.getAttribute('aria-busy'), 'true')
        assert.match(recoveredBtn.textContent ?? '', /Save global defaults/)
        assert.ok(panel.container.querySelector('[role="status"]') === null)
        assert.doesNotMatch(panel.container.textContent ?? '', /Configuration saved/)
        assert.equal(
          panel.store.getSnapshot().notices.some((n) => n.level === 'info' &&
            n.title === 'Global default model updated'),
          true,
        )

        await pickModelOption(defaultBtn, 'claude-3-7-sonnet')
        await actClick(recoveredBtn)
        assert.equal(panel.putBodies.length, 2)
        assert.equal(panel.putBodies[1]?.model, 'anthropic/claude-3-7-sonnet')
        assert.equal(findSaveBtn(panel.container).disabled, false)
      },
    )
  } finally {
    firstProfilesGate.resolve(jsonOk([]))
  }
})

test('GlobalDefaultsPanel: external defaultModelInfo sync during in-flight PUT skips stale onSaved/notice but clears saving for retry', async () => {
  const firstPutGate = deferred<Response>()
  let putCalls = 0
  let externalDefaultModel = 'anthropic/claude-3-7-sonnet'
  try {
    await withDefaultsPanel(
      {},
      {
        modelDefaults: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'low' },
        onRequest: (path, init) => {
          if (path === '/api/models/default' && init?.method === 'PUT' && ++putCalls === 1) {
            return firstPutGate.promise
          }
          if (path === '/api/models' && putCalls === 1) {
            return jsonOk({
              models: CATALOG_MODELS.map((m) => ({ provider: m.provider, modelId: m.modelId, available: m.available })),
              thinkingLevels: Object.fromEntries(CATALOG_MODELS.map((m) => [m.id, m.thinkingLevels])),
              defaultModel: externalDefaultModel,
              defaultThinkingLevel: 'high',
              modelThinkingLevels: {},
              defaultCompactionModel: '',
              defaultCompactionThinkingLevel: '',
            })
          }
          return undefined
        },
      },
      async (panel) => {
        await actClick(findSaveBtn(panel.container))
        assert.equal(findSaveBtn(panel.container).disabled, true)

        externalDefaultModel = 'openai/gpt-4o-mini'
        await act(async () => {
          await panel.store.actions.refreshAssets()
        })
        assert.equal(findSaveBtn(panel.container).disabled, true)
        assert.match(panel.container.querySelector('.model-defaults-status')?.textContent ?? '', /openai\/gpt-4o-mini/)
        const pathsBeforeStaleResolve = panel.requestedPaths.length

        await act(async () => {
          firstPutGate.resolve(jsonOk(defaultSavePayload()))
        })

        assert.equal(panel.requestedPaths.length, pathsBeforeStaleResolve)
        assert.match(panel.container.querySelector('.model-defaults-status')?.textContent ?? '', /openai\/gpt-4o-mini/)
        assert.ok(panel.container.querySelector('[role="status"]') === null)
        assert.equal(panel.store.getSnapshot().notices.length, 0)

        const recoveredBtn = findSaveBtn(panel.container)
        assert.equal(recoveredBtn.disabled, false)
        assert.notEqual(recoveredBtn.getAttribute('aria-busy'), 'true')

        await actClick(recoveredBtn)
        assert.equal(putCalls, 2)
        assert.equal(findSaveBtn(panel.container).disabled, false)
        assert.ok(panel.container.querySelector('[role="status"]') === null)
        assert.equal(panel.store.getSnapshot().notices.length, 1)
        assert.equal(panel.store.getSnapshot().notices[0]?.level, 'info')
        assert.equal(panel.store.getSnapshot().notices[0]?.title, 'Global default model updated')
      },
    )
  } finally {
    firstPutGate.resolve(jsonOk(defaultSavePayload()))
  }
})

test('GlobalDefaultsPanel: save failure clears saving state and allows retrying', async () => {
  let shouldFail = true
  await withDefaultsPanel(
    {},
    {
      modelDefaults: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'high' },
      onRequest: (path, init) =>
        path === '/api/models/default' && init?.method === 'PUT' && shouldFail
          ? jsonOk({ error: 'Save failed on server' }, 500)
          : undefined,
    },
    async (panel) => {
      await actClick(findSaveBtn(panel.container))
      assert.equal(findSaveBtn(panel.container).disabled, false)
      assert.notEqual(findSaveBtn(panel.container).getAttribute('aria-busy'), 'true')
      assert.ok(panel.container.querySelector('[role="alert"]') !== null)

      shouldFail = false
      await actClick(findSaveBtn(panel.container))
      assert.equal(panel.putBodies.length, 1)
      assert.equal(findSaveBtn(panel.container).disabled, false)
      assert.ok(panel.container.querySelector('[role="alert"]') === null)
      assert.ok(panel.container.querySelector('[role="status"]') === null)
      assert.doesNotMatch(panel.container.textContent ?? '', /Configuration saved/)
      assert.equal(
        panel.store.getSnapshot().notices.some((n) => n.level === 'info' && n.title === 'Global default model updated'),
        true,
      )
    },
  )
})

test('GlobalDefaultsPanel: unmounting while save is in flight suppresses post-unmount refresh and state updates', async () => {
  const putGate = deferred<Response>()
  const panel = await mountDefaultsPanel(
    {},
    {
      modelDefaults: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'high' },
      onRequest: (path, init) =>
        (path === '/api/models/default' && init?.method === 'PUT' ? putGate.promise : undefined),
    },
  )
  const mockedFetch = globalThis.fetch
  const saveBtn = findSaveBtn(panel.container)
  await actClick(saveBtn)
  assert.equal(saveBtn.disabled, true)
  const pathsBeforeUnmount = panel.requestedPaths.length

  panel.unmount()
  const restoreAgain = stubFetch(mockedFetch)
  try {
    await act(async () => {
      putGate.resolve(jsonOk(defaultSavePayload({ defaultThinkingLevel: 'high' })))
      await Promise.resolve()
    })
    assert.equal(panel.requestedPaths.length, pathsBeforeUnmount)
  } finally {
    restoreAgain()
  }
})

test('GlobalDefaultsPanel (T13): compaction model picker excludes agent_turn models and tiers resolving to them', async () => {
  await withDefaultsPanel(
    {},
    {
      models: [
        { id: 'openai/gpt-4o-mini', provider: 'openai', modelId: 'gpt-4o-mini', available: true,
          thinkingLevels: ['off', 'low'] },
        {
          id: 'acp/codex/o3',
          provider: 'acp',
          modelId: 'codex/o3',
          available: true,
          executionMode: 'agent_turn',
          thinkingLevels: ['off', 'high'],
        },
      ],
      modelDefaults: {
        modelTiers: [
          { id: 'fast', model: 'openai/gpt-4o-mini', available: true, thinkingLevels: ['off', 'low'] },
          { id: 'coding', model: 'acp/codex/o3', available: true, executionMode: 'agent_turn',
            thinkingLevels: ['off', 'high'] },
        ],
      },
    },
    async (panel) => {
      const compactionBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-compaction-model')!
      await actClick(compactionBtn)
      const compactionText = document.body.querySelector<HTMLElement>('.composer-model-popover')!.textContent ?? ''
      assert.ok(compactionText.includes('gpt-4o-mini') && compactionText.includes('tier/fast'))
      assert.ok(!compactionText.includes('acp/codex') && !compactionText.includes('tier/coding'))
      await actClick(compactionBtn)

      const defaultBtn = panel.container.querySelector<HTMLButtonElement>('#model-defaults-model')!
      await actClick(defaultBtn)
      const defaultText = document.body.querySelector<HTMLElement>('.composer-model-popover')!.textContent ?? ''
      assert.ok(defaultText.includes('acp/codex') && defaultText.includes('tier/coding'))
    },
  )
})

test('Direction 9: GlobalDefaultsPanel visualizes 4-layer override chain, supports profile preview, collapsible advanced group, and setting search', async () => {
  localStorage.clear()
  const store = makeTestStore({
    locale: 'en',
    models: CATALOG_MODELS,
    modelDefaults: {
      defaultModel: 'openai/gpt-4o-mini',
      defaultThinkingLevel: 'medium',
      defaultCompactionModel: '',
      modelThinkingLevels: {},
    },
    profiles: [
      { id: 'assistant', name: 'Assistant' },
      { id: 'coder', name: 'Coder', model: 'anthropic/claude-3-7-sonnet', defaultModel: 'anthropic/claude-3-7-sonnet' },
    ],
    conversations: [
      {
        id: 1,
        profileId: 'assistant',
        title: 'Sess',
        createdAt: 1,
        updatedAt: 1,
        modelOverride: 'openai/gpt-4o-mini',
        runtimeModelOverride: true,
      } as never,
    ],
  })
  const mounted = await mountDomRoot(
    e(HostStoreProviders, { value: store }, e(ModelCenter)),
  )
  const { container } = mounted
  try {
    // Switch to Global default tab
    const defaultsTab = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      (b.textContent ?? '').includes('Global default'),
    )!
    await actClick(defaultsTab)

    const text = container.textContent ?? ''
    // 4-layer chain visible cleanly
    for (const label of ['Global', 'Profile', 'Session', 'Temporary']) {
      assert.ok(text.includes(label), `Missing override layer label: ${label}`)
    }
    assert.ok(text.includes('openai/gpt-4o-mini'))
    assert.ok(text.includes('1 of 2 profiles pinned'))
    assert.ok(text.includes('1 conversations'))

    // Advanced group starts collapsed (since no compaction/per-model rules set), keeping controls mounted via keepMounted
    const collapseBtn = container.querySelector<HTMLButtonElement>('.center-collapsible-toggle')!
    assert.equal(collapseBtn.getAttribute('aria-expanded'), 'false')
    await actClick(collapseBtn)
    assert.equal(collapseBtn.getAttribute('aria-expanded'), 'true')

    // Search filters to compaction section
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search global defaults"]')!
    await actType(searchInput, 'compaction')
    assert.ok(container.querySelector('[data-search-anchor="models:defaults.compaction"]') !== null)
    assert.ok(container.querySelector('[data-search-anchor="models:defaults.defaultModel"]') === null)

    // Unmatched search shows empty state
    await actType(searchInput, 'nonexistent-setting-xyz')
    assert.ok((container.textContent ?? '').includes('No matching settings'))
  } finally {
    localStorage.clear()
    await mounted.unmount()
  }
})

test('Direction 9 (#154): GlobalDefaultsPanel preserves unsaved drafts across SSE reference reloads and expands thinkingLevel + tier targets in preview', async () => {
  localStorage.clear()
  const modelTiers = [
    { id: 'coding', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', available: true, thinkingLevels: ['off', 'low', 'high'] },
  ]
  const store = makeTestStore({
    locale: 'en',
    models: CATALOG_MODELS,
    modelDefaults: {
      modelTiers,
      defaultModel: 'openai/gpt-4o-mini',
      defaultThinkingLevel: 'medium',
      defaultCompactionModel: '',
      modelThinkingLevels: {},
    },
    profiles: [
      { id: 'coder', name: 'Coder', model: 'tier/coding', defaultModel: 'tier/coding' },
    ],
  })
  const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(ModelCenter)))
  const { container } = mounted
  try {
    const defaultsTab = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      (b.textContent ?? '').includes('Global default'),
    )!
    await actClick(defaultsTab)

    // 1. Baseline displays thinkingLevel on global result
    assert.ok((container.textContent ?? '').includes('openai/gpt-4o-mini (medium)'))

    // 2. Select tier-bound profile in preview -> shows expanded target and thinkingLevel
    const { buildGlobalDefaultsOverrideOverview } = await import('../src/models/global-defaults-model.js')
    const tierOverview = buildGlobalDefaultsOverrideOverview(
      {
        globalModel: 'openai/gpt-4o-mini',
        globalThinkingLevel: 'medium',
        profiles: [{ id: 'coder', name: 'Coder', model: 'tier/coding', defaultModel: 'tier/coding' }],
        conversations: [],
        previewProfileId: 'coder',
        catalog: { models: CATALOG_MODELS, modelTiers, modelThinkingLevels: {} },
      },
      (k) => k,
    )
    assert.equal(tierOverview.effectiveModelLabel, 'tier/coding (high) -> anthropic/claude-3-7-sonnet')

    // 3. Edit Global default draft locally (make dirty) -> simulate SSE fresh object reference with updated server compaction -> dirty draft is NOT wiped
    await actClick(container.querySelector<HTMLButtonElement>('#model-defaults-model')!)
    const popover = document.body.querySelector('.composer-model-popover')!
    const sonetOpt = [...popover.querySelectorAll<HTMLButtonElement>('button.composer-model-row-main')].find((b) =>
      b.querySelector('.composer-model-row-name')?.textContent === 'claude-3-7-sonnet',
    )!
    await actClick(sonetOpt)
    assert.ok((container.querySelector('#model-defaults-model')?.textContent ?? '').includes('claude-3-7-sonnet'))

    await act(async () => {
      ;(store as unknown as { patchCatalog(p: unknown): void }).patchCatalog({
        modelDefaults: {
          defaultModel: 'openai/gpt-4o-mini',
          defaultThinkingLevel: 'medium',
          defaultCompactionModel: 'openai/gpt-4o-mini',
          modelThinkingLevels: {},
        },
      })
    })
    assert.ok((container.querySelector('#model-defaults-model')?.textContent ?? '').includes('claude-3-7-sonnet'))
  } finally {
    localStorage.clear()
    await mounted.unmount()
  }
})
