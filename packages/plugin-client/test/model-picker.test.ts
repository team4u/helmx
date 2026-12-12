import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import {
  PLUGIN_CLIENT_SHARED_EXPORTS,
  formatModelShortName as protocolFormatModelShortName,
  type HostModelsSlice,
} from '@helmx/protocol'
import * as SDK from '../src/index.js'
import { ModelPickerControl, type ModelPickerControlProps } from '../src/ui/ModelPicker.js'
import {
  DEFAULT_MODEL_PICKER_COPY,
  formatModelPickerCopy,
  formatModelRowDisplay,
  formatModelShortName,
  initialModelActiveIndex,
  resolveDefaultChainThinkingLevel,
  resolveEffectiveThinkingLevel,
  stepActiveIndex,
} from '../src/ui/model-picker-model.js'
import { PluginClientHostContext, type PluginClientHostPort } from '../src/host-port.js'
import { useHostModels } from '../src/conversation-hooks.js'
import {
  actClick,
  actKey,
  actRender,
  actType,
  mountDomRoot,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

const CATALOG_MODELS = [
  {
    id: 'anthropic/claude-3-7-sonnet',
    provider: 'anthropic',
    modelId: 'claude-3-7-sonnet',
    available: true,
    thinkingLevels: ['off', 'low', 'high'],
  },
  {
    id: 'openai/gpt-4o-mini',
    provider: 'openai',
    modelId: 'gpt-4o-mini',
    available: true,
    thinkingLevels: ['off', 'low', 'medium'],
  },
  {
    id: 'magpie/auto/glm-5.3',
    provider: 'magpie',
    modelId: 'auto/glm-5.3',
    available: true,
    thinkingLevels: ['off', 'high'],
  },
  {
    id: 'faux/disabled-model',
    provider: 'faux',
    modelId: 'disabled-model',
    available: true,
    disabled: true,
    thinkingLevels: ['off'],
  },
  {
    id: 'faux/credential-gone',
    provider: 'faux',
    modelId: 'credential-gone',
    available: false,
    thinkingLevels: ['off'],
  },
]

const TIER_CATALOG: HostModelsSlice = {
  models: [
    ...CATALOG_MODELS,
    { id: 'faux/sol', provider: 'faux', modelId: 'sol', available: true, thinkingLevels: ['high', 'xhigh'] },
    {
      id: 'faux/omni',
      provider: 'faux',
      modelId: 'omni',
      available: true,
      thinkingLevels: ['off', 'high', 'xhigh', 'max'],
    },
  ],
  modelTiers: [
    { id: 'reviewer', model: 'faux/sol', thinkingLevel: 'max', available: true, thinkingLevels: ['high', 'xhigh'] },
    {
      id: 'scout',
      model: 'faux/omni',
      thinkingLevel: 'max',
      available: true,
      thinkingLevels: ['off', 'high', 'xhigh', 'max'],
    },
    { id: 'plain', model: 'faux/sol', available: true, thinkingLevels: ['high', 'xhigh'] },
  ],
  modelThinkingLevels: { 'faux/sol': 'xhigh', 'faux/omni': 'high' },
}

interface CatalogHandle {
  slice: HostModelsSlice | undefined
  listeners: Set<() => void>
}

const makePort = (handle: CatalogHandle, extra?: Partial<PluginClientHostPort>): PluginClientHostPort =>
  ({
    subscribeModels: (l: () => void) => {
      handle.listeners.add(l)
      return () => handle.listeners.delete(l)
    },
    getModels: () => handle.slice,
    ...extra,
  }) as unknown as PluginClientHostPort

const pickerDefaults: Pick<
  ModelPickerControlProps,
  'resetLabel' | 'resetTitle' | 'buttonTitle' | 'onApply' | 'onResetDefault'
> = {
  resetLabel: 'Reset',
  resetTitle: 'Reset',
  buttonTitle: 'Current model',
  onApply: () => {},
  onResetDefault: () => {},
}

const pickerTree = (
  port: PluginClientHostPort,
  props: Partial<ModelPickerControlProps>,
) =>
  e(PluginClientHostContext.Provider, { value: port }, e(ModelPickerControl, { ...pickerDefaults, ...props }))

const withPicker = <T>(
  slice: HostModelsSlice | undefined,
  props: Partial<ModelPickerControlProps>,
  fn: (ctx: {
    host: HTMLElement
    trigger: HTMLButtonElement
    openPopover: () => Promise<HTMLElement>
  }) => Promise<T> | T,
  portExtra?: Partial<PluginClientHostPort>,
) => {
  const port = makePort({ slice, listeners: new Set() }, portExtra)
  return withMountedRoot(pickerTree(port, props), async ({ host }) => {
    const trigger = host.querySelector<HTMLButtonElement>('button.composer-model-button')!
    assert.ok(trigger !== null, 'trigger button missing')
    return fn({
      host,
      trigger,
      openPopover: async () => {
        await actClick(trigger)
        const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
        assert.ok(popover !== null, 'model picker popover missing')
        return popover
      },
    })
  })
}

// ---------------------------------------------------------------------------
// 1. Manifest lock + pure helpers
// ---------------------------------------------------------------------------

test('model picker symbols are in the protocol manifest and really exported', () => {
  const exportsToCheck = [
    'useHostModels',
    'ModelPickerControl',
    'formatModelShortName',
    'resolveEffectiveThinkingLevel',
    'usePanelShortcut',
  ]
  for (const name of exportsToCheck) {
    assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name))
    assert.equal(typeof (SDK as Record<string, unknown>)[name], 'function')
  }
})

test('formatModelShortName / formatModelRowDisplay: nested route prefixes move to source line', () => {
  assert.equal(formatModelShortName, protocolFormatModelShortName)
  assert.equal(formatModelShortName('anthropic/claude-3-7-sonnet'), 'claude-3-7-sonnet')
  assert.equal(formatModelShortName('magpie/auto/glm-5.3'), 'glm-5.3')
  assert.equal(formatModelShortName('tier/architect'), 'tier/architect')
  assert.equal(formatModelShortName('plain-model'), 'plain-model')
  assert.equal(formatModelShortName(undefined), '')
  assert.equal(formatModelShortName('  '), '')
  assert.deepEqual(formatModelRowDisplay({ provider: 'magpie', modelId: 'auto/glm-5.3' }), {
    name: 'glm-5.3',
    source: 'magpie/auto',
  })
  assert.deepEqual(formatModelRowDisplay({ provider: 'anthropic', modelId: 'claude-3-7-sonnet' }), {
    name: 'claude-3-7-sonnet',
    source: 'anthropic',
  })
})

test('resolveEffectiveThinkingLevel / index stepping / copy interpolation semantics', () => {
  assert.equal(resolveEffectiveThinkingLevel(['off', 'low', 'high'], 'high'), 'high')
  assert.equal(resolveEffectiveThinkingLevel(['off', 'low', 'high'], 'max'), 'high')
  assert.equal(resolveEffectiveThinkingLevel(['off', 'high', 'xhigh'], 'max'), 'xhigh')
  assert.equal(resolveEffectiveThinkingLevel(['off', 'low'], 'xhigh'), 'low')
  assert.equal(resolveEffectiveThinkingLevel(['low', 'high'], 'off'), 'off')
  assert.equal(resolveEffectiveThinkingLevel(['high', 'xhigh'], ''), '')
  assert.equal(resolveEffectiveThinkingLevel(['off', 'high'], ''), '')
  assert.equal(resolveEffectiveThinkingLevel(['off', 'low'], 'ultra'), '')
  assert.equal(resolveEffectiveThinkingLevel([], 'high'), '')
  assert.equal(initialModelActiveIndex(CATALOG_MODELS, ''), -1)
  assert.equal(initialModelActiveIndex(CATALOG_MODELS, 'gpt'), 0)
  assert.equal(stepActiveIndex(-1, 3, 1), 0)
  assert.equal(stepActiveIndex(0, 3, -1), 2)
  assert.equal(stepActiveIndex(2, 3, 1), 0)
  assert.equal(stepActiveIndex(0, 0, 1), -1)
  assert.equal(
    formatModelPickerCopy('Use {model} · thinking {level}', { model: 'a/b', level: 'high' }),
    'Use a/b · thinking high',
  )
  assert.equal(DEFAULT_MODEL_PICKER_COPY.defaultLabel, 'Default model')
})

test('resolveDefaultChainThinkingLevel: conversation, compaction, and tier chains (kernel-clamped)', () => {
  const noDefaults = { ...TIER_CATALOG, modelThinkingLevels: {} }
  const ghostCatalog: HostModelsSlice = {
    models: [],
    modelTiers: [{ id: 'ghost', model: 'faux/gone', thinkingLevel: 'max', available: false }],
  }
  type Scope = 'conversation' | 'compaction' | 'tier' | undefined
  const cases: Array<[HostModelsSlice | undefined, string | undefined, string, Scope, string]> = [
    // conversation chain
    [TIER_CATALOG, 'tier/scout', 'high', undefined, 'max'],
    [TIER_CATALOG, 'tier/reviewer', 'high', undefined, 'xhigh'],
    [TIER_CATALOG, 'tier/plain', 'high', undefined, 'xhigh'],
    [TIER_CATALOG, 'faux/sol', 'high', undefined, 'xhigh'],
    [TIER_CATALOG, 'faux/omni', '', undefined, 'high'],
    [noDefaults, 'faux/sol', 'max', undefined, 'xhigh'],
    [noDefaults, 'faux/sol', '', undefined, ''],
    [TIER_CATALOG, '', 'high', undefined, ''],
    [TIER_CATALOG, undefined, 'high', undefined, ''],
    [TIER_CATALOG, 'faux/missing', 'high', undefined, 'high'],
    [undefined, 'faux/sol', 'max', undefined, 'max'],
    [undefined, 'tier/scout', 'high', undefined, ''],
    [TIER_CATALOG, 'tier/missing', 'high', undefined, ''],
    [ghostCatalog, 'tier/ghost', 'high', undefined, ''],
    // compaction chain
    [TIER_CATALOG, 'tier/scout', 'high', 'compaction', 'high'],
    [TIER_CATALOG, 'faux/sol', 'high', 'compaction', 'high'],
    [TIER_CATALOG, 'tier/scout', '', 'compaction', 'max'],
    [TIER_CATALOG, 'tier/plain', '', 'compaction', 'xhigh'],
    [TIER_CATALOG, 'faux/sol', '', 'compaction', 'xhigh'],
    [noDefaults, 'faux/sol', '', 'compaction', ''],
    // tier chain
    [TIER_CATALOG, 'faux/sol', 'high', 'tier', 'high'],
    [TIER_CATALOG, 'faux/omni', 'off', 'tier', 'off'],
    [TIER_CATALOG, 'faux/sol', '', 'tier', 'xhigh'],
    [{ ...TIER_CATALOG, modelThinkingLevels: { 'faux/sol': 'max' } }, 'faux/sol', '', 'tier', 'xhigh'],
    [noDefaults, 'faux/sol', '', 'tier', ''],
    [TIER_CATALOG, '', 'high', 'tier', ''],
    [undefined, 'faux/sol', 'high', 'tier', 'high'],
    [undefined, 'faux/sol', '', 'tier', ''],
  ]
  for (const [catalog, model, level, chain, expected] of cases) {
    assert.equal(resolveDefaultChainThinkingLevel(catalog, model, level, chain), expected)
  }
})

test('tier-aware trigger: shows caller-resolved level and falls back to clamped tier preset when empty', async () => {
  await withPicker(TIER_CATALOG, { effectiveModel: 'tier/scout', activeThinkingLevel: 'xhigh' }, ({ trigger }) => {
    assert.match(trigger.textContent ?? '', /tier\/scout/)
    assert.match(trigger.textContent ?? '', /· xhigh/)
  })
  await withPicker(TIER_CATALOG, { effectiveModel: 'tier/scout', activeThinkingLevel: '' }, ({ trigger }) => {
    assert.match(trigger.textContent ?? '', /· max/)
  })
  await withPicker(TIER_CATALOG, { effectiveModel: 'tier/reviewer', activeThinkingLevel: '' }, ({ trigger }) => {
    assert.match(trigger.textContent ?? '', /· xhigh/)
    assert.doesNotMatch(trigger.textContent ?? '', /· high/)
  })
  await withPicker(TIER_CATALOG, { effectiveModel: 'faux/sol', activeThinkingLevel: 'high' }, ({ trigger }) => {
    assert.match(trigger.textContent ?? '', /· high/)
  })
  await withPicker(TIER_CATALOG, { effectiveModel: 'faux/sol', activeThinkingLevel: '' }, ({ trigger }) => {
    assert.doesNotMatch(trigger.textContent ?? '', /·/)
  })
})

test('tier rows badge the kernel-clamped preset level', async () => {
  const slice: HostModelsSlice = {
    ...TIER_CATALOG,
    models: [
      ...TIER_CATALOG.models,
      { id: 'faux/nothink', provider: 'faux', modelId: 'nothink', available: true, thinkingLevels: ['off'] },
    ],
    modelTiers: [
      ...(TIER_CATALOG.modelTiers ?? []),
      { id: 'bare', model: 'faux/fast', available: true, thinkingLevels: ['off', 'low', 'high'] },
      { id: 'staleoff', model: 'faux/nothink', available: true, thinkingLevels: ['off'] },
    ],
    modelThinkingLevels: { ...TIER_CATALOG.modelThinkingLevels, 'faux/nothink': 'high' },
  }
  await withPicker(slice, { effectiveModel: 'faux/omni', activeThinkingLevel: 'high' }, async ({ openPopover }) => {
    await openPopover()
    const rows = [...document.body.querySelectorAll<HTMLElement>('.composer-model-row')]
    const rowOf = (key: string) => rows.find((r) => r.textContent?.includes(key))
    assert.equal(rowOf('tier/reviewer')?.querySelector('.badge-neutral')?.textContent, 'xhigh')
    assert.equal(rowOf('tier/scout')?.querySelector('.badge-neutral')?.textContent, 'max')
    assert.equal(rowOf('tier/plain')?.querySelector('.badge-neutral')?.textContent, 'xhigh')
    assert.ok(rowOf('tier/bare')?.querySelector('.badge-neutral') === null)
    assert.ok(rowOf('tier/staleoff')?.querySelector('.badge-neutral') === null)
  })
})

test('effectiveTierRef highlights the tier row while trigger shows resolved concrete model', async () => {
  const slice: HostModelsSlice = {
    ...TIER_CATALOG,
    modelTiers: [
      ...(TIER_CATALOG.modelTiers ?? []),
      {
        id: 'claude-auto',
        model: 'anthropic/claude-3-7-sonnet',
        thinkingLevel: 'high',
        available: true,
        thinkingLevels: ['off', 'low', 'high'],
      },
    ],
  }
  await withPicker(
    slice,
    {
      effectiveModel: 'anthropic/claude-3-7-sonnet',
      effectiveTierRef: 'tier/claude-auto',
      activeThinkingLevel: 'high',
    },
    async ({ trigger, openPopover }) => {
      assert.match(trigger.textContent ?? '', /claude-3-7-sonnet/)
      assert.doesNotMatch(trigger.textContent ?? '', /tier\/claude-auto/)
      await openPopover()
      const rows = [...document.body.querySelectorAll<HTMLElement>('.composer-model-row')]
      const tierRow = rows.find((r) => r.textContent?.includes('tier/claude-auto'))!
      const modelRow = rows.find(
        (r) => r.textContent?.includes('claude-3-7-sonnet') && !r.textContent?.includes('tier/'),
      )!
      assert.ok(tierRow && modelRow)
      assert.equal(tierRow.getAttribute('data-current'), 'true')
      assert.equal(tierRow.querySelector('button.composer-model-row-main')?.getAttribute('aria-current'), 'true')
      assert.equal(modelRow.getAttribute('data-current'), null)
      assert.equal(modelRow.querySelector('button.composer-model-row-main')?.getAttribute('aria-current'), null)
    },
  )
})

// ---------------------------------------------------------------------------
// 2. SSR, churn isolation, empty/populated states & refresh unmount guard
// ---------------------------------------------------------------------------

test('SSR: trigger renders effective short name, handles undefined slice, and honors prop-driven copy', () => {
  const port = makePort({ slice: { models: CATALOG_MODELS }, listeners: new Set() })
  const html = renderToString(
    pickerTree(port, { effectiveModel: 'anthropic/claude-3-7-sonnet', activeThinkingLevel: 'high' }),
  )
  assert.match(html, /claude-3-7-sonnet/)
  assert.match(html, /composer-model-button/)
  assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u)

  const unavailHtml = renderToString(
    pickerTree(makePort({ slice: undefined, listeners: new Set() }), {
      effectiveModel: undefined,
      activeThinkingLevel: 'off',
    }),
  )
  assert.ok(unavailHtml.length > 0)
  assert.match(DEFAULT_MODEL_PICKER_COPY.catalogUnavailable, /unavailable/i)

  const zhHtml = renderToString(
    pickerTree(port, {
      effectiveModel: undefined,
      activeThinkingLevel: 'off',
      resetLabel: '重置',
      resetTitle: '重置',
      buttonTitle: '标题',
      copy: { defaultLabel: '跟随默认模型', searchAria: '搜索模型' },
    }),
  )
  assert.match(zhHtml, /跟随默认模型/)
})

test('churn isolation: stable host port re-renders useHostModels only on real catalog revisions', async () => {
  const handle: CatalogHandle = { slice: undefined, listeners: new Set() }
  const port = makePort(handle)
  let probeRenders = 0
  const Probe = React.memo(() => {
    probeRenders += 1
    const catalog = useHostModels()
    return e('span', { 'data-testid': 'probe' }, catalog === undefined ? 'unknown' : `ready:${catalog.models.length}`)
  })
  const ControlProbe = React.memo(() =>
    e(ModelPickerControl, {
      ...pickerDefaults,
      effectiveModel: 'anthropic/claude-3-7-sonnet',
      activeThinkingLevel: 'high',
    }),
  )
  const tree = () =>
    e(PluginClientHostContext.Provider, { value: port }, e(React.Fragment, null, e(Probe), e(ControlProbe)))

  await withMountedRoot(tree(), async ({ host, rerender }) => {
    assert.match(host.textContent ?? '', /unknown/)
    const baseline = probeRenders
    for (let i = 0; i < 5; i++) await rerender(tree())
    assert.equal(probeRenders, baseline)
    assert.doesNotMatch(host.innerHTML, /· high/)

    await actRender(() => {
      handle.slice = { models: CATALOG_MODELS }
      for (const l of handle.listeners) l()
    })
    assert.ok(probeRenders > baseline)
    assert.match(host.textContent ?? '', /ready:5/)
    assert.match(host.innerHTML, /· high/)

    const afterRevision = probeRenders
    await actRender(() => { for (const l of handle.listeners) l() })
    assert.equal(probeRenders, afterRevision)
  })
})

test('empty and populated catalog popover chrome, CTA, current-row state, and refresh unmount guard', async () => {
  let openedModels = 0
  await withPicker(
    { models: [] },
    { effectiveModel: undefined, activeThinkingLevel: 'off', onOpenModelsCenter: () => { openedModels += 1 } },
    async ({ openPopover }) => {
      const popover = await openPopover()
      assert.equal(popover.getAttribute('data-mode'), 'default')
      assert.ok(popover.querySelector('.composer-model-header .composer-model-search-bar'))
      assert.ok(popover.querySelector('.composer-model-footer .composer-model-reset'))
      assert.ok(popover.querySelector('.composer-model-footer .popover-kbd-hint') === null)
      assert.match(popover.textContent ?? '', /No models available/)
      assert.doesNotMatch(popover.textContent ?? '', /No matching models/)
      const cta = popover.querySelector<HTMLButtonElement>('.composer-model-empty button')!
      assert.match(cta.textContent ?? '', /Configure models/)
      await actClick(cta)
      assert.equal(openedModels, 1)
    },
  )

  await withPicker(
    { models: CATALOG_MODELS },
    { effectiveModel: 'openai/gpt-4o-mini', activeThinkingLevel: 'medium' },
    async ({ openPopover }) => {
      const popover = await openPopover()
      assert.ok(popover.querySelector('.composer-model-header .composer-model-search-bar'))
      assert.ok(
        popover.querySelector('.composer-model-header .composer-model-header-actions .composer-model-refresh-btn'),
      )
      assert.ok(popover.querySelector('.composer-model-scroll .popover-header .popover-kbd-hint') === null)
      assert.ok(popover.querySelector('.composer-model-footer .composer-model-reset'))
      assert.ok(popover.querySelector('.composer-model-footer .popover-kbd-hint'))
      const currentRow = popover.querySelector<HTMLElement>('.composer-model-row[data-current="true"]')!
      assert.match(currentRow.textContent ?? '', /gpt-4o-mini/)
      assert.equal(currentRow.classList.contains('popover-item-active'), false)
    },
    { refreshModels: async () => ({ errors: {} }) },
  )

  let resolveRefresh: ((v: { errors: Record<string, string> }) => void) | undefined
  const notices: Array<{ message: string; tone: string }> = []
  let refreshedCallbacks = 0
  const port = makePort(
    { slice: { models: CATALOG_MODELS }, listeners: new Set() },
    { refreshModels: () => new Promise((r) => { resolveRefresh = r }) },
  )
  const mounted = await mountDomRoot(
    pickerTree(port, {
      effectiveModel: 'openai/gpt-4o-mini',
      activeThinkingLevel: 'medium',
      onCatalogRefreshed: () => { refreshedCallbacks += 1 },
      onNotice: (message, tone) => { notices.push({ message, tone }) },
    }),
  )
  await actClick(mounted.host.querySelector('button.composer-model-button'))
  await actClick(document.body.querySelector('.composer-model-refresh-btn'))
  assert.ok(resolveRefresh !== undefined)
  await mounted.unmount()
  await actRender(async () => {
    resolveRefresh?.({ errors: {} })
    await Promise.resolve()
  })
  assert.equal(refreshedCallbacks, 0)
  assert.equal(notices.length, 0)
})

test('ModelPickerControl nextTurnMode: one-turn tab, badge, clear, busy, initialMode, override, field', async () => {
  const slice: HostModelsSlice = {
    models: CATALOG_MODELS,
    modelTiers: [{ id: 'coder', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', available: true }],
  }
  const applied: Array<{ model: string; thinkingLevel: string | null }> = []
  const nextTurnChanges: Array<{ model?: string; thinkingLevel?: string } | null> = []
  const initialChanges: Array<string | null> = []
  const baseProps: Partial<ModelPickerControlProps> = {
    effectiveModel: 'openai/gpt-4o-mini',
    activeThinkingLevel: 'medium',
    buttonTitle: 'Model',
    onApply: (model, thinkingLevel) => { applied.push({ model, thinkingLevel }) },
  }

  // 1. Next turn only tab
  await withPicker(
    slice,
    { ...baseProps, nextTurnMode: { onChange: (o) => nextTurnChanges.push(o) } },
    async ({ openPopover }) => {
    const popover = await openPopover()
    assert.match(popover.textContent ?? '', /tier\/coder/)
    const tabs = [...popover.querySelectorAll<HTMLButtonElement>('.composer-model-mode-bar [role="tab"]')]
    assert.deepEqual(tabs.map((b) => (b.textContent ?? '').trim()), ['Session', 'Temp'])
    await actClick(tabs[1])
    assert.equal(popover.getAttribute('data-mode'), 'next-turn')
    assert.match(
      popover.querySelector('.composer-model-mode-hint')?.textContent ?? '',
      /Applies to the next message only/,
    )
    assert.ok(popover.querySelector('.composer-model-mode-hint svg') === null)
    const tierRow = [...popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) =>
      (b.textContent ?? '').includes('tier/coder'),
    )
    await actClick(tierRow)
    assert.deepEqual(nextTurnChanges, [{ model: 'tier/coder' }])
    assert.equal(applied.length, 0)
  })

  // 2. Staged override + quick clear
  await withPicker(
    slice,
    {
      ...baseProps,
      nextTurnMode: {
        model: 'anthropic/claude-3-7-sonnet',
        thinkingLevel: 'high',
        onChange: (o) => nextTurnChanges.push(o),
      },
    },
    async ({ host, trigger }) => {
      assert.equal(host.querySelector('.composer-picker-root')?.getAttribute('data-next-turn'), 'true')
      assert.match(trigger.textContent ?? '', /claude-3-7-sonnet/)
      assert.match(trigger.textContent ?? '', /high/)
      assert.match(trigger.textContent ?? '', /Temp/)
      const badge = trigger.querySelector<HTMLElement>('.composer-model-temp-badge')!
      assert.equal(badge.textContent?.trim(), 'Temp')
      assert.equal(badge.classList.contains('badge-neutral'), true)
      assert.equal(badge.classList.contains('badge-accent'), false)
      await actClick(host.querySelector('button.composer-model-next-turn-clear'))
      assert.deepEqual(nextTurnChanges.at(-1), null)
    },
  )

  // 3. Busy disables Temp tab + initialMode
  await withPicker(
    slice,
    {
      ...baseProps,
      effectiveModel: undefined,
      initialMode: { enabled: true, defaultModel: 'openai/gpt-4o-mini', onChange: (m) => initialChanges.push(m) },
      nextTurnMode: { busy: true, onChange: (o) => nextTurnChanges.push(o) },
    },
    async ({ trigger, openPopover }) => {
      assert.match(trigger.textContent ?? '', /gpt-4o-mini/)
      const popover = await openPopover()
      const tempTab = [...popover.querySelectorAll<HTMLButtonElement>('.composer-model-mode-bar [role="tab"]')].find(
        (b) => (b.textContent ?? '').trim() === 'Temp',
      )!
      assert.equal(tempTab.disabled, true)
      const modelRow = [...popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find(
        (b) => !(b.textContent ?? '').includes('tier/') && (b.textContent ?? '').includes('claude-3-7-sonnet'),
      )
      await actClick(modelRow)
      assert.deepEqual(initialChanges, ['anthropic/claude-3-7-sonnet'])
    },
  )

  // 4. runtimeOverride inline badge without staged fill/clear
  await withPicker(
    slice,
    { ...baseProps, runtimeOverride: true, effectiveModel: 'anthropic/claude-3-7-sonnet', activeThinkingLevel: 'high' },
    ({ host, trigger }) => {
      const rootEl = host.querySelector<HTMLElement>('.composer-picker-root')!
      assert.equal(rootEl.getAttribute('data-runtime-override'), 'true')
      assert.equal(rootEl.getAttribute('data-next-turn'), null)
      assert.equal(rootEl.classList.contains('composer-model-has-next-turn'), false)
      const badge = trigger.querySelector<HTMLElement>('.composer-model-temp-badge')!
      assert.equal(badge.textContent?.trim(), 'Temp')
      assert.equal(badge.classList.contains('badge-neutral'), true)
      assert.equal(badge.classList.contains('badge-accent'), false)
      assert.ok(host.querySelector('button.composer-model-next-turn-clear') === null)
    },
  )

  // 5. variant="field" ignores runtimeOverride
  await withPicker(
    slice,
    {
      ...baseProps,
      variant: 'field',
      runtimeOverride: true,
      effectiveModel: 'anthropic/claude-3-7-sonnet',
      activeThinkingLevel: 'high',
    },
    ({ host }) => {
      assert.equal(host.querySelector('.composer-picker-root')?.getAttribute('data-runtime-override'), null)
      assert.ok(host.querySelector('.composer-model-temp-badge') === null)
    },
  )
})

test('ModelPickerControl SSR: variant="field" wires FieldContext; composer keeps ghost classes', async () => {
  const { Field } = await import('@helmx/ui')
  const port = makePort({ slice: { models: CATALOG_MODELS }, listeners: new Set() })
  const fieldHtml = renderToString(
    e(PluginClientHostContext.Provider, { value: port },
      e(Field, { label: 'Planner model', error: 'Model is required' },
        e(ModelPickerControl, {
          variant: 'field',
          size: 'sm',
          effectiveModel: undefined,
          activeThinkingLevel: '',
          placeholderLabel: 'Pick a model',
          onApply: () => {},
        }))),
  )
  for (const pat of [
    /composer-picker-root helmx-model-picker-field helmx-model-picker-sm/,
    /class="helmx-model-picker-trigger composer-model-button"/,
    /helmx-model-picker-placeholder">Pick a model<\/span>/,
    /helmx-model-picker-chevron/,
    /role="combobox"/,
    /aria-invalid="true"/,
    /data-invalid="true"/,
    /aria-describedby="[^"]*-error"/,
  ]) {
    assert.match(fieldHtml, pat)
  }
  assert.doesNotMatch(fieldHtml, /btn-ghost/)

  const composerHtml = renderToString(
    e(PluginClientHostContext.Provider, { value: port },
      e(ModelPickerControl, {
        effectiveModel: 'openai/gpt-4o-mini',
        activeThinkingLevel: 'medium',
        onApply: () => {},
      }),
    ),
  )
  assert.match(composerHtml, /class="btn btn-ghost btn-sm composer-model-button"/)
  assert.doesNotMatch(composerHtml, /helmx-model-picker-field/)
})

test('ModelPickerControl keyboard & ARIA: combobox, Home/End, level cycling, modifier/IME, Esc', async () => {
  const applied: Array<{ model: string; level: string | null }> = []
  await withPicker(
    { models: CATALOG_MODELS },
    {
      effectiveModel: 'openai/gpt-4o-mini',
      activeThinkingLevel: 'medium',
      onApply: (model, level) => { applied.push({ model, level }) },
    },
    async ({ trigger, openPopover }) => {
      const popover = await openPopover()
      const searchInput = popover.querySelector<HTMLInputElement>('.composer-model-search-input input')!
      const listbox = popover.querySelector<HTMLElement>('[role="listbox"]')!
      const options = [...popover.querySelectorAll<HTMLElement>('[role="option"]')]

      assert.equal(searchInput.getAttribute('role'), 'combobox')
      assert.equal(searchInput.getAttribute('aria-expanded'), 'true')
      assert.equal(searchInput.getAttribute('aria-controls'), listbox.id)
      assert.equal(searchInput.getAttribute('aria-activedescendant'), null)
      assert.equal(options.length, 3)
      assert.equal(options[1]!.getAttribute('aria-selected'), 'true')
      assert.equal(options[0]!.getAttribute('aria-selected'), 'false')
      for (const btn of popover.querySelectorAll<HTMLButtonElement>(
        '.composer-model-row-main, .composer-model-level-chip',
      )) {
        assert.equal(btn.tabIndex, -1)
      }

      await actRender(() => {
        searchInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', ctrlKey: true, bubbles: true, cancelable: true }),
        )
        searchInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'End', shiftKey: true, bubbles: true, cancelable: true }),
        )
        searchInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', isComposing: true, bubbles: true, cancelable: true }),
        )
        searchInput.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', keyCode: 229, bubbles: true, cancelable: true }),
        )
      })
      assert.equal(searchInput.getAttribute('aria-activedescendant'), null)

      await actKey(popover, 'End')
      assert.equal(searchInput.getAttribute('aria-activedescendant'), options[2]!.id)
      assert.equal(options[2]!.classList.contains('popover-item-active'), true)

      await actKey(popover, 'Home')
      assert.equal(searchInput.getAttribute('aria-activedescendant'), options[0]!.id)

      await actKey(searchInput, 'ArrowRight')
      assert.equal(options[0]!.querySelector('[data-kbd-active="true"]')?.textContent, 'off')
      await actKey(searchInput, 'ArrowRight')
      assert.equal(options[0]!.querySelector('[data-kbd-active="true"]')?.textContent, 'low')
      await actKey(searchInput, 'ArrowLeft')
      assert.equal(options[0]!.querySelector('[data-kbd-active="true"]')?.textContent, 'off')
      await actKey(searchInput, 'ArrowLeft')
      assert.equal(options[0]!.querySelector('[data-kbd-active="true"]')?.textContent, 'high')

      await actKey(searchInput, 'Enter')
      assert.deepEqual(applied, [{ model: 'anthropic/claude-3-7-sonnet', level: 'high' }])
      assert.ok(document.body.querySelector('.composer-model-popover') === null)

      await actClick(trigger)
      const searchInput2 = document.body.querySelector<HTMLInputElement>(
        '.composer-model-popover .composer-model-search-input input',
      )!
      searchInput2.focus()
      await actType(searchInput2, 'sonnet')
      assert.equal(searchInput2.value, 'sonnet')

      await actKey(searchInput2, 'Escape')
      assert.equal(searchInput2.value, '')
      assert.ok(document.body.querySelector('.composer-model-popover') !== null)

      await actKey(searchInput2, 'Escape')
      assert.ok(document.body.querySelector('.composer-model-popover') === null)
    },
  )
})

test('ModelPickerControl (T13): unified list without ACP separation/badges, excludeAgentTurnModels', async () => {
  const mixedCatalog: HostModelsSlice = {
    models: [
      {
        id: 'openai/gpt-4o-mini',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        available: true,
        thinkingLevels: ['off', 'low'],
      },
      {
        id: 'acp/codex/o3',
        provider: 'acp',
        modelId: 'codex/o3',
        available: true,
        executionMode: 'agent_turn',
        thinkingLevels: ['off', 'high'],
      },
    ],
    modelTiers: [
      {
        id: 'fast',
        model: 'openai/gpt-4o-mini',
        description: 'Fast LLM',
        available: true,
        thinkingLevels: ['off', 'low'],
      },
      {
        id: 'coding',
        model: 'acp/codex/o3',
        description: 'External coding agent',
        available: true,
        executionMode: 'agent_turn',
        thinkingLevels: ['off', 'high'],
      },
    ],
  }
  const port = makePort({ slice: mixedCatalog, listeners: new Set() })
  const render = (effectiveModel: string, extra?: Partial<ModelPickerControlProps>) =>
    e(PluginClientHostContext.Provider, { value: port },
      e(ModelPickerControl, { effectiveModel, activeThinkingLevel: '', onApply: () => {}, ...extra }))

  await withMountedRoot(render('acp/codex/o3'), async ({ host, rerender }) => {
    const assertTrigger = (expectedMode: string | null) => {
      const btn = host.querySelector<HTMLButtonElement>('button.composer-model-button')!
      assert.equal(btn.getAttribute('data-execution-mode'), expectedMode)
      assert.ok(btn.querySelector('.composer-model-agent-icon') === null)
      assert.ok(btn.querySelector('svg.lucide-cpu') === null)
      assert.equal(btn.querySelectorAll('svg').length, 1)
      return btn
    }
    assertTrigger('agent_turn')
    await rerender(render('tier/coding'))
    assertTrigger('agent_turn')
    await rerender(render('openai/gpt-4o-mini'))
    const trigger = assertTrigger(null)

    await actClick(trigger)
    const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
    const headers = [...popover.querySelectorAll('.popover-header')].map((h) => (h.textContent ?? '').trim())
    assert.deepEqual(headers, ['Model tiers', 'Model list'])
    assert.ok(!headers.includes('External agents') && !headers.includes('外部代理'))
    assert.equal('agentTurnHeader' in DEFAULT_MODEL_PICKER_COPY, false)

    const options = [...popover.querySelectorAll<HTMLElement>('[role="option"]')]
    assert.equal(options.length, 4)
    const codingTierRow = options.find((o) => (o.textContent ?? '').includes('tier/coding'))!
    assert.equal(codingTierRow.getAttribute('data-execution-mode'), 'agent_turn')
    assert.equal(codingTierRow.querySelector('.composer-model-row-source')?.textContent, 'External coding agent')
    assert.equal(
      (codingTierRow.querySelector('.composer-model-row-source')?.textContent ?? '').includes('· ACP'),
      false,
    )
    assert.ok(codingTierRow.querySelector('.composer-model-agent-badge') === null)

    const acpModelRow = options.find((o) => (o.textContent ?? '').includes('acp/codex'))!
    assert.equal(acpModelRow.getAttribute('data-execution-mode'), 'agent_turn')
    assert.ok(acpModelRow.querySelector('.composer-model-agent-badge') === null)
    assert.ok(acpModelRow.querySelector('.composer-model-agent-icon') === null)
    assert.ok(acpModelRow.querySelector('svg.lucide-cpu') === null)
    assert.equal((acpModelRow.textContent ?? '').includes('· ACP'), false)

    await rerender(render('openai/gpt-4o-mini', { excludeAgentTurnModels: true }))
    const filteredPopover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
    assert.deepEqual(
      [...filteredPopover.querySelectorAll('.popover-header')].map((h) => (h.textContent ?? '').trim()),
      ['Model tiers', 'Model list'],
    )
    const filteredOptions = [...filteredPopover.querySelectorAll<HTMLElement>('[role="option"]')]
    assert.equal(filteredOptions.length, 2)
    assert.ok(!filteredOptions.some((o) => (o.textContent ?? '').includes('tier/coding')))
    assert.ok(!filteredOptions.some((o) => (o.textContent ?? '').includes('acp/codex')))
  })
})
