import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS, formatModelShortName as protocolFormatModelShortName, type HostModelEntry, type HostModelsSlice } from '@helmx/protocol'
import { createReactivePort } from '@helmx/test-kit'
import { Field } from '@helmx/ui'
import * as SDK from '../src/index.js'
import { resolveDefaultChainThinkingLevel, resolveEffectiveThinkingLevel } from '../src/pure.js'
import { ModelPickerControl, type ModelPickerControlProps } from '../src/ui/ModelPicker.js'
import {
  DEFAULT_MODEL_PICKER_COPY, formatModelPickerCopy, formatModelRowDisplay, formatModelShortName,
  initialModelActiveIndex, stepActiveIndex,
} from '../src/ui/model-picker-model.js'
import type { PluginClientHostPort, PluginClientModelsPort } from '../src/host-port.js'
import { useHostModels } from '../src/conversation-hooks.js'
import {
  actClick, actKey, actRender, actType, e, makeStubHostPort, mountDomRoot, mustQuery,
  resetHappyDom, withHost, withMountedRoot,
} from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

const mkModel = (id: string, thinkingLevels: string[], extra: Partial<HostModelEntry> = {}): HostModelEntry => {
  const slash = id.indexOf('/')
  return { id, provider: id.slice(0, slash), modelId: id.slice(slash + 1), available: true, thinkingLevels, ...extra }
}
const CATALOG_MODELS: HostModelEntry[] = [
  mkModel('anthropic/claude-3-7-sonnet', ['off', 'low', 'high']),
  mkModel('openai/gpt-4o-mini', ['off', 'low', 'medium']),
  mkModel('magpie/auto/glm-5.3', ['off', 'high']),
  mkModel('faux/disabled-model', ['off'], { disabled: true }),
  mkModel('faux/credential-gone', ['off'], { available: false }),
]
const TIER_CATALOG: HostModelsSlice = {
  models: [...CATALOG_MODELS, mkModel('faux/sol', ['high', 'xhigh']), mkModel('faux/omni', ['off', 'high', 'xhigh', 'max'])],
  modelTiers: [
    { id: 'reviewer', model: 'faux/sol', thinkingLevel: 'max', available: true, thinkingLevels: ['high', 'xhigh'] },
    { id: 'scout', model: 'faux/omni', thinkingLevel: 'max', available: true, thinkingLevels: ['off', 'high', 'xhigh', 'max'] },
    { id: 'plain', model: 'faux/sol', available: true, thinkingLevels: ['high', 'xhigh'] },
  ],
  modelThinkingLevels: { 'faux/sol': 'xhigh', 'faux/omni': 'high' },
}
const makeModelsPort = (slice: HostModelsSlice | undefined, extra: Record<string, unknown> = {}) => {
  const cell = createReactivePort<HostModelsSlice | undefined>(slice)
  return { cell, port: makeStubHostPort({ getModels: () => cell.get(), subscribeModels: (l: () => void) => cell.subscribe(l), ...extra }) }
}
const pickerDefaults: Pick<ModelPickerControlProps, 'resetLabel' | 'resetTitle' | 'buttonTitle' | 'onApply' | 'onResetDefault'> = {
  resetLabel: 'Reset', resetTitle: 'Reset', buttonTitle: 'Current model', onApply: () => {}, onResetDefault: () => {},
}
type PickerProps = Omit<ModelPickerControlProps, 'onApply'> & Pick<Partial<ModelPickerControlProps>, 'onApply'>
const pickerTree = (port: PluginClientHostPort, props: PickerProps) =>
  withHost(port, e(ModelPickerControl, { ...pickerDefaults, ...props }))
const withPicker = <T>(
  slice: HostModelsSlice | undefined, props: PickerProps,
  fn: (ctx: { host: HTMLElement; trigger: HTMLButtonElement; openPopover: () => Promise<HTMLElement> }) => Promise<T> | T,
  portExtra?: Record<string, unknown>,
) => withMountedRoot(pickerTree(makeModelsPort(slice, portExtra).port, props), async ({ host }) => {
  const trigger = mustQuery<HTMLButtonElement>(host, 'button.composer-model-button', 'trigger button missing')
  return fn({ host, trigger, openPopover: async () => { await actClick(trigger); return mustQuery<HTMLElement>(document.body, '.composer-model-popover', 'model picker popover missing') } })
})

test('model picker manifest, pure helpers, and resolveDefaultChainThinkingLevel chains', () => {
  for (const name of ['useHostModels', 'ModelPickerControl', 'formatModelShortName', 'resolveEffectiveThinkingLevel', 'usePanelShortcut']) {
    assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name) && typeof (SDK as Record<string, unknown>)[name] === 'function')
  }
  assert.equal(resolveEffectiveThinkingLevel, SDK.resolveEffectiveThinkingLevel)
  assert.equal(formatModelShortName, protocolFormatModelShortName)
  for (const [inp, exp] of [
    ['anthropic/claude-3-7-sonnet', 'claude-3-7-sonnet'], ['magpie/auto/glm-5.3', 'glm-5.3'],
    ['tier/architect', 'tier/architect'], ['plain-model', 'plain-model'], [undefined, ''], ['  ', ''],
  ] as const) assert.equal(formatModelShortName(inp), exp)
  assert.deepEqual(formatModelRowDisplay({ provider: 'magpie', modelId: 'auto/glm-5.3' }), { name: 'glm-5.3', source: 'magpie/auto' })
  assert.deepEqual(formatModelRowDisplay({ provider: 'anthropic', modelId: 'claude-3-7-sonnet' }), { name: 'claude-3-7-sonnet', source: 'anthropic' })
  for (const [levels, req, exp] of [
    [['off', 'low', 'high'], 'high', 'high'], [['off', 'low', 'high'], 'max', 'high'], [['off', 'high', 'xhigh'], 'max', 'xhigh'],
    [['off', 'low'], 'xhigh', 'low'], [['low', 'high'], 'off', 'off'], [['high', 'xhigh'], '', ''],
    [['off', 'high'], '', ''], [['off', 'low'], 'ultra', ''], [[], 'high', ''],
  ] as const) assert.equal(resolveEffectiveThinkingLevel(levels, req), exp)
  assert.deepEqual([initialModelActiveIndex(CATALOG_MODELS, ''), initialModelActiveIndex(CATALOG_MODELS, 'gpt')], [-1, 0])
  assert.deepEqual([stepActiveIndex(-1, 3, 1), stepActiveIndex(0, 3, -1), stepActiveIndex(2, 3, 1), stepActiveIndex(0, 0, 1)], [0, 2, 0, -1])
  assert.equal(formatModelPickerCopy('Use {model} · thinking {level}', { model: 'a/b', level: 'high' }), 'Use a/b · thinking high')
  assert.equal(DEFAULT_MODEL_PICKER_COPY.defaultLabel, 'Default model')

  const noDefaults = { ...TIER_CATALOG, modelThinkingLevels: {} }
  const ghostCatalog: HostModelsSlice = { models: [], modelTiers: [{ id: 'ghost', model: 'faux/gone', thinkingLevel: 'max', available: false }] }
  type Scope = 'conversation' | 'compaction' | 'tier' | undefined
  const cases: Array<[HostModelsSlice | undefined, string | undefined, string, Scope, string]> = [
    [TIER_CATALOG, 'tier/scout', 'high', undefined, 'max'], [TIER_CATALOG, 'tier/reviewer', 'high', undefined, 'xhigh'],
    [TIER_CATALOG, 'tier/plain', 'high', undefined, 'xhigh'], [TIER_CATALOG, 'faux/sol', 'high', undefined, 'xhigh'],
    [TIER_CATALOG, 'faux/omni', '', undefined, 'high'], [noDefaults, 'faux/sol', 'max', undefined, 'xhigh'],
    [noDefaults, 'faux/sol', '', undefined, ''], [TIER_CATALOG, '', 'high', undefined, ''],
    [TIER_CATALOG, undefined, 'high', undefined, ''], [TIER_CATALOG, 'faux/missing', 'high', undefined, 'high'],
    [undefined, 'faux/sol', 'max', undefined, 'max'], [undefined, 'tier/scout', 'high', undefined, ''],
    [TIER_CATALOG, 'tier/missing', 'high', undefined, ''], [ghostCatalog, 'tier/ghost', 'high', undefined, ''],
    [TIER_CATALOG, 'tier/scout', 'high', 'compaction', 'high'], [TIER_CATALOG, 'faux/sol', 'high', 'compaction', 'high'],
    [TIER_CATALOG, 'tier/scout', '', 'compaction', 'max'], [TIER_CATALOG, 'tier/plain', '', 'compaction', 'xhigh'],
    [TIER_CATALOG, 'faux/sol', '', 'compaction', 'xhigh'], [noDefaults, 'faux/sol', '', 'compaction', ''],
    [TIER_CATALOG, 'faux/sol', 'high', 'tier', 'high'], [TIER_CATALOG, 'faux/omni', 'off', 'tier', 'off'],
    [TIER_CATALOG, 'faux/sol', '', 'tier', 'xhigh'], [{ ...TIER_CATALOG, modelThinkingLevels: { 'faux/sol': 'max' } }, 'faux/sol', '', 'tier', 'xhigh'],
    [noDefaults, 'faux/sol', '', 'tier', ''], [TIER_CATALOG, '', 'high', 'tier', ''],
    [undefined, 'faux/sol', 'high', 'tier', 'high'], [undefined, 'faux/sol', '', 'tier', ''],
  ]
  for (const [catalog, model, level, chain, expected] of cases) assert.equal(resolveDefaultChainThinkingLevel(catalog, model, level, chain), expected)
})

test('tier-aware trigger, tier row badges, and effectiveTierRef highlight contract', async () => {
  for (const [effectiveModel, activeThinkingLevel, pos, neg] of [
    ['tier/scout', 'xhigh', [/tier\/scout/, /· xhigh/], []], ['tier/scout', '', [/· max/], []],
    ['tier/reviewer', '', [/· xhigh/], [/· high/]], ['faux/sol', 'high', [/· high/], []], ['faux/sol', '', [], [/·/]],
  ] as Array<[string, string, RegExp[], RegExp[]]>) {
    await withPicker(TIER_CATALOG, { effectiveModel, activeThinkingLevel }, ({ trigger }) => {
      for (const re of pos) assert.match(trigger.textContent ?? '', re)
      for (const re of neg) assert.doesNotMatch(trigger.textContent ?? '', re)
    })
  }

  const badgeSlice: HostModelsSlice = {
    ...TIER_CATALOG,
    models: [...TIER_CATALOG.models, mkModel('faux/nothink', ['off'])],
    modelTiers: [
      ...(TIER_CATALOG.modelTiers ?? []),
      { id: 'bare', model: 'faux/fast', available: true, thinkingLevels: ['off', 'low', 'high'] },
      { id: 'staleoff', model: 'faux/nothink', available: true, thinkingLevels: ['off'] },
    ],
    modelThinkingLevels: { ...TIER_CATALOG.modelThinkingLevels, 'faux/nothink': 'high' },
  }
  await withPicker(badgeSlice, { effectiveModel: 'faux/omni', activeThinkingLevel: 'high' }, async ({ openPopover }) => {
    await openPopover()
    const rows = [...document.body.querySelectorAll<HTMLElement>('.composer-model-row')]
    const badgeOf = (k: string) => rows.find((r) => r.textContent?.includes(k))?.querySelector('.badge-neutral')?.textContent ?? null
    assert.deepEqual(['tier/reviewer', 'tier/scout', 'tier/plain', 'tier/bare', 'tier/staleoff'].map(badgeOf), ['xhigh', 'max', 'xhigh', null, null])
  })

  const refSlice: HostModelsSlice = {
    ...TIER_CATALOG,
    modelTiers: [...(TIER_CATALOG.modelTiers ?? []), { id: 'claude-auto', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', available: true, thinkingLevels: ['off', 'low', 'high'] }],
  }
  await withPicker(refSlice, { effectiveModel: 'anthropic/claude-3-7-sonnet', effectiveTierRef: 'tier/claude-auto', activeThinkingLevel: 'high' }, async ({ trigger, openPopover }) => {
    assert.ok(/claude-3-7-sonnet/.test(trigger.textContent ?? '') && !/tier\/claude-auto/.test(trigger.textContent ?? ''))
    await openPopover()
    const rows = [...document.body.querySelectorAll<HTMLElement>('.composer-model-row')]
    const tierRow = rows.find((r) => r.textContent?.includes('tier/claude-auto'))!
    const modelRow = rows.find((r) => r.textContent?.includes('claude-3-7-sonnet') && !r.textContent?.includes('tier/'))!
    assert.deepEqual([
      tierRow.getAttribute('data-current'), tierRow.querySelector('button.composer-model-row-main')?.getAttribute('aria-current'),
      modelRow.getAttribute('data-current'), modelRow.querySelector('button.composer-model-row-main')?.getAttribute('aria-current'),
    ], ['true', 'true', null, null])
  })
})

test('SSR: trigger renders short name, undefined slice, zh-CN copy, variant="field" FieldContext, and composer ghost classes', () => {
  const { port } = makeModelsPort({ models: CATALOG_MODELS })
  const html = renderToString(pickerTree(port, { effectiveModel: 'anthropic/claude-3-7-sonnet', activeThinkingLevel: 'high' }))
  assert.ok(/claude-3-7-sonnet/.test(html) && /composer-model-button/.test(html) && !/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(html))
  assert.ok(renderToString(pickerTree(makeModelsPort(undefined).port, { effectiveModel: undefined, activeThinkingLevel: 'off' })).length > 0)
  assert.match(DEFAULT_MODEL_PICKER_COPY.catalogUnavailable, /unavailable/i)
  assert.match(renderToString(pickerTree(port, {
    effectiveModel: undefined, activeThinkingLevel: 'off', resetLabel: '重置', resetTitle: '重置', buttonTitle: '标题',
    copy: { defaultLabel: '跟随默认模型', searchAria: '搜索模型' },
  })), /跟随默认模型/)

  const fieldHtml = renderToString(withHost(port, e(Field, { label: 'Planner model', error: 'Model is required' },
    e(ModelPickerControl, { variant: 'field', size: 'sm', effectiveModel: undefined, activeThinkingLevel: '', placeholderLabel: 'Pick a model', onApply: () => {} }))))
  for (const pat of [
    /composer-picker-root helmx-model-picker-field helmx-model-picker-sm/, /class="helmx-model-picker-trigger composer-model-button"/,
    /helmx-model-picker-placeholder">Pick a model<\/span>/, /helmx-model-picker-chevron/,
    /role="combobox"/, /aria-invalid="true"/, /data-invalid="true"/, /aria-describedby="[^"]*-error"/,
  ]) assert.match(fieldHtml, pat)
  assert.doesNotMatch(fieldHtml, /btn-ghost/)

  const composerHtml = renderToString(withHost(port, e(ModelPickerControl, { effectiveModel: 'openai/gpt-4o-mini', activeThinkingLevel: 'medium', onApply: () => {} })))
  assert.ok(/class="btn btn-ghost btn-sm composer-model-button"/.test(composerHtml) && !/helmx-model-picker-field/.test(composerHtml))
})

test('churn isolation, empty/populated popover chrome, CTA, current-row state, and refresh unmount guard', async () => {
  const { port, cell } = makeModelsPort(undefined)
  let probeRenders = 0
  const Probe = React.memo(() => {
    probeRenders += 1
    const catalog = useHostModels()
    return e('span', { 'data-testid': 'probe' }, catalog === undefined ? 'unknown' : `ready:${catalog.models.length}`)
  })
  const ControlProbe = React.memo(() => e(ModelPickerControl, { ...pickerDefaults, effectiveModel: 'anthropic/claude-3-7-sonnet', activeThinkingLevel: 'high' }))
  const tree = () => withHost(port, e(React.Fragment, null, e(Probe), e(ControlProbe)))
  await withMountedRoot(tree(), async ({ host, rerender }) => {
    assert.match(host.textContent ?? '', /unknown/)
    const baseline = probeRenders
    for (let i = 0; i < 5; i++) await rerender(tree())
    assert.ok(probeRenders === baseline && !/· high/.test(host.innerHTML))
    const nextSlice: HostModelsSlice = { models: CATALOG_MODELS }
    await actRender(() => { cell.set(nextSlice) })
    assert.ok(probeRenders > baseline && /ready:5/.test(host.textContent ?? '') && /· high/.test(host.innerHTML))
    const afterRevision = probeRenders
    await actRender(() => { cell.set(nextSlice) })
    assert.equal(probeRenders, afterRevision)
  })

  let openedModels = 0
  await withPicker({ models: [] }, { effectiveModel: undefined, activeThinkingLevel: 'off', onOpenModelsCenter: () => { openedModels += 1 } }, async ({ openPopover }) => {
    const popover = await openPopover()
    assert.ok(popover.getAttribute('data-mode') === 'default' && popover.querySelector('.composer-model-header .composer-model-search-bar') && popover.querySelector('.composer-model-footer .composer-model-reset') && popover.querySelector('.composer-model-footer .popover-kbd-hint') === null)
    assert.ok(/No models available/.test(popover.textContent ?? '') && !/No matching models/.test(popover.textContent ?? ''))
    const cta = mustQuery<HTMLButtonElement>(popover, '.composer-model-empty button')
    assert.match(cta.textContent ?? '', /Configure models/)
    await actClick(cta)
    assert.equal(openedModels, 1)
  })

  await withPicker({ models: CATALOG_MODELS }, { effectiveModel: 'openai/gpt-4o-mini', activeThinkingLevel: 'medium' }, async ({ openPopover }) => {
    const popover = await openPopover()
    assert.ok(popover.querySelector('.composer-model-header .composer-model-search-bar') && popover.querySelector('.composer-model-header .composer-model-header-actions .composer-model-refresh-btn') && popover.querySelector('.composer-model-scroll .popover-header .popover-kbd-hint') === null && popover.querySelector('.composer-model-footer .composer-model-reset') && popover.querySelector('.composer-model-footer .popover-kbd-hint'))
    const currentRow = mustQuery<HTMLElement>(popover, '.composer-model-row[data-current="true"]')
    assert.ok(/gpt-4o-mini/.test(currentRow.textContent ?? '') && !currentRow.classList.contains('popover-item-active'))
  }, { refreshModels: async () => ({ errors: {}, aborted: false, providers: [], providerCatalog: [] }) })

  let resolveRefresh: ((v: Awaited<ReturnType<NonNullable<PluginClientModelsPort['refreshModels']>>>) => void) | undefined, refreshedCallbacks = 0
  const notices: Array<{ message: string; tone: string }> = []
  const mounted = await mountDomRoot(pickerTree(makeModelsPort({ models: CATALOG_MODELS }, { refreshModels: () => new Promise((r) => { resolveRefresh = r }) }).port, {
    effectiveModel: 'openai/gpt-4o-mini', activeThinkingLevel: 'medium',
    onCatalogRefreshed: () => { refreshedCallbacks += 1 }, onNotice: (message, tone) => { notices.push({ message, tone }) },
  }))
  await actClick(mounted.host.querySelector('button.composer-model-button'))
  await actClick(document.body.querySelector('.composer-model-refresh-btn'))
  assert.ok(resolveRefresh !== undefined)
  await mounted.unmount()
  await actRender(async () => { resolveRefresh?.({ errors: {}, aborted: false, providers: [], providerCatalog: [] }); await Promise.resolve() })
  assert.deepEqual([refreshedCallbacks, notices.length], [0, 0])
})

test('ModelPickerControl reports cancelled, failed, partial and completed catalogue refreshes', async () => {
  const notices: Array<[string, string, string?]> = []
  const providerCatalog = [{ id: 'dynamic', name: 'Dynamic', modelCount: 2, dynamic: true, authMethods: [] }]
  let result: Awaited<ReturnType<NonNullable<PluginClientModelsPort['refreshModels']>>> = {
    providers: [], providerCatalog, aborted: true, errors: {},
  }
  await withPicker({ models: CATALOG_MODELS }, {
    effectiveModel: 'openai/gpt-4o-mini', activeThinkingLevel: 'medium',
    onNotice: (message, level, body) => { notices.push([message, level, body]) },
  }, async ({ openPopover }) => {
    const popover = await openPopover()
    const refresh = mustQuery<HTMLButtonElement>(popover, '.composer-model-refresh-btn')
    await actClick(refresh)
    result = { ...result, aborted: false, errors: { dynamic: 'Unavailable' } }
    await actClick(refresh)
    result = { ...result, providerCatalog: [...providerCatalog, { ...providerCatalog[0]!, id: 'other' }] }
    await actClick(refresh)
    result = { ...result, errors: {} }
    await actClick(refresh)
    assert.deepEqual(notices, [
      ['Model catalog refresh was cancelled; retry.', 'error', undefined],
      ['Failed to refresh model catalog', 'error', 'dynamic: Unavailable'],
      ['Some provider catalog refreshes failed', 'warning', 'dynamic: Unavailable'],
      ['Model catalog refreshed', 'success', undefined],
    ])
  }, { refreshModels: async () => result })
})

test('display labels preserve source paths, tier identity, search by ID and selection of same-name models', async () => {
  const one = mkModel('magpie/m/auto/gpt-6.2-sol', ['off'], { label: 'GPT-6.2 Sol' })
  const two = mkModel('external/opaque', ['off'], { label: one.label })
  const applied: string[] = []
  await withPicker({ models: [one, two], modelTiers: [{ id: 'coder', model: one.id, available: true }] }, {
    effectiveModel: one.id, activeThinkingLevel: 'off', buttonTitle: undefined, variant: 'field', onApply: (ref) => { applied.push(ref) },
  }, async ({ trigger, openPopover }) => {
    assert.equal(trigger.textContent?.trim(), one.label)
    assert.equal(trigger.title, `GPT-6.2 Sol (${one.id})`)
    const pop = await openPopover()
    const search = mustQuery<HTMLInputElement>(pop, '.composer-model-search-input input')
    await actType(search, 'gpt-6.2 sol')
    const rows = Array.from(pop.querySelectorAll<HTMLButtonElement>('.composer-model-row-main'))
    assert.deepEqual(rows.map((r) => r.querySelector('.composer-model-row-name')?.textContent), ['tier/coder', one.label, two.label])
    assert.ok(rows[0]?.textContent?.includes('GPT-6.2 Sol'))
    assert.equal(rows[1]?.querySelector('.composer-model-row-source')?.textContent, 'magpie/m/auto')
    assert.ok(rows[1]?.title.includes(`GPT-6.2 Sol (${one.id})`))
    await actType(search, 'EXTERNAL/opaque')
    assert.equal(pop.querySelectorAll('.composer-model-row-main').length, 1)
    await actClick(mustQuery<HTMLButtonElement>(pop, '.composer-model-row-main'))
    assert.deepEqual(applied, [two.id])
  })
})

test('ModelPickerControl nextTurnMode: one-turn tab, badge, clear, busy, initialMode, override, field', async () => {
  const slice: HostModelsSlice = { models: CATALOG_MODELS, modelTiers: [{ id: 'coder', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', available: true }] }
  const applied: Array<{ model: string; thinkingLevel: string | null }> = []
  const nextTurnChanges: Array<{ model?: string; thinkingLevel?: string } | null> = [], initialChanges: Array<string | null> = []
  const base: PickerProps = { effectiveModel: 'openai/gpt-4o-mini', activeThinkingLevel: 'medium', buttonTitle: 'Model', onApply: (model, thinkingLevel) => { applied.push({ model, thinkingLevel }) } }

  await withPicker(slice, { ...base, nextTurnMode: { onChange: (o) => nextTurnChanges.push(o) } }, async ({ openPopover }) => {
    const popover = await openPopover()
    assert.match(popover.textContent ?? '', /tier\/coder/)
    const hint = () => popover.querySelector('.composer-model-footer kbd')?.textContent
    assert.equal(hint(), '↑↓ model · ←→ effort · Enter confirm · Shift temp')
    const search = mustQuery<HTMLInputElement>(popover, '.composer-model-search-input input')
    await actType(search, 'tier/coder')
    assert.equal(hint(), '↑↓ select · Enter confirm · Shift temp')
    await actType(search, '')
    const tabs = [...popover.querySelectorAll<HTMLButtonElement>('.composer-model-mode-bar [role="tab"]')]
    assert.deepEqual(tabs.map((b) => (b.textContent ?? '').trim()), ['Session', 'Temp'])
    await actClick(tabs[1])
    assert.equal(hint(), '↑↓ select · Enter confirm')
    assert.ok(popover.getAttribute('data-mode') === 'next-turn' && /Applies to the next message only/.test(popover.querySelector('.composer-model-mode-hint')?.textContent ?? '') && popover.querySelector('.composer-model-mode-hint svg') === null)
    await actClick([...popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) => (b.textContent ?? '').includes('tier/coder')))
    assert.deepEqual([nextTurnChanges, applied.length], [[{ model: 'tier/coder' }], 0])
  })

  await withPicker(slice, { ...base, nextTurnMode: { model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', onChange: (o) => nextTurnChanges.push(o) } }, async ({ host, trigger }) => {
    assert.equal(host.querySelector('.composer-picker-root')?.getAttribute('data-next-turn'), 'true')
    for (const pat of [/claude-3-7-sonnet/, /high/, /Temp/]) assert.match(trigger.textContent ?? '', pat)
    const badge = mustQuery<HTMLElement>(trigger, '.composer-model-temp-badge')
    assert.deepEqual([badge.textContent?.trim(), badge.classList.contains('badge-neutral'), badge.classList.contains('badge-accent')], ['Temp', true, false])
    await actClick(host.querySelector('button.composer-model-next-turn-clear'))
    assert.equal(nextTurnChanges.at(-1), null)
  })

  await withPicker(slice, {
    ...base, effectiveModel: undefined,
    initialMode: { enabled: true, defaultModel: 'openai/gpt-4o-mini', onChange: (m) => initialChanges.push(m) },
    nextTurnMode: { busy: true, onChange: (o) => nextTurnChanges.push(o) },
  }, async ({ trigger, openPopover }) => {
    assert.match(trigger.textContent ?? '', /gpt-4o-mini/)
    const popover = await openPopover()
    assert.equal(popover.querySelector('.composer-model-footer kbd')?.textContent, '↑↓ model · ←→ effort · Enter confirm')
    assert.equal([...popover.querySelectorAll<HTMLButtonElement>('.composer-model-mode-bar [role="tab"]')].find((b) => (b.textContent ?? '').trim() === 'Temp')!.disabled, true)
    await actClick([...popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) => !(b.textContent ?? '').includes('tier/') && (b.textContent ?? '').includes('claude-3-7-sonnet')))
    assert.deepEqual(initialChanges, ['anthropic/claude-3-7-sonnet'])
  })

  await withPicker(slice, { ...base, runtimeOverride: true, effectiveModel: 'anthropic/claude-3-7-sonnet', activeThinkingLevel: 'high' }, ({ host, trigger }) => {
    const rootEl = mustQuery<HTMLElement>(host, '.composer-picker-root')
    const badge = mustQuery<HTMLElement>(trigger, '.composer-model-temp-badge')
    assert.deepEqual([rootEl.getAttribute('data-runtime-override'), rootEl.getAttribute('data-next-turn'), rootEl.classList.contains('composer-model-has-next-turn'), badge.textContent?.trim(), badge.classList.contains('badge-neutral'), badge.classList.contains('badge-accent'), host.querySelector('button.composer-model-next-turn-clear')], ['true', null, false, 'Temp', true, false, null])
  })

  await withPicker(slice, { ...base, variant: 'field', runtimeOverride: true, effectiveModel: 'anthropic/claude-3-7-sonnet', activeThinkingLevel: 'high' }, ({ host }) => {
    assert.deepEqual([host.querySelector('.composer-picker-root')?.getAttribute('data-runtime-override'), host.querySelector('.composer-model-temp-badge')], [null, null])
  })
})

test('ModelPickerControl keyboard & ARIA: combobox, Home/End, level cycling, modifier/IME, Esc', async () => {
  const applied: Array<{ model: string; level: string | null }> = []
  await withPicker({ models: CATALOG_MODELS }, { effectiveModel: 'openai/gpt-4o-mini', activeThinkingLevel: 'medium', onApply: (model, level) => { applied.push({ model, level }) } }, async ({ trigger, openPopover }) => {
    const popover = await openPopover()
    const searchInput = mustQuery<HTMLInputElement>(popover, '.composer-model-search-input input')
    const listbox = mustQuery<HTMLElement>(popover, '[role="listbox"]')
    const options = [...popover.querySelectorAll<HTMLElement>('[role="option"]')]
    assert.deepEqual(
      [searchInput.getAttribute('role'), searchInput.getAttribute('aria-expanded'), searchInput.getAttribute('aria-controls'), searchInput.getAttribute('aria-activedescendant'), options.length, options[1]!.getAttribute('aria-selected'), options[0]!.getAttribute('aria-selected')],
      ['combobox', 'true', listbox.id, null, 3, 'true', 'false'],
    )
    for (const btn of popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main, .composer-model-level-chip')) assert.equal(btn.tabIndex, -1)

    await actRender(() => {
      for (const init of [{ key: 'ArrowDown', ctrlKey: true }, { key: 'End', shiftKey: true }, { key: 'ArrowDown', isComposing: true }, { key: 'ArrowDown', keyCode: 229 }]) {
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }))
      }
    })
    assert.equal(searchInput.getAttribute('aria-activedescendant'), null)
    await actKey(popover, 'End')
    assert.ok(searchInput.getAttribute('aria-activedescendant') === options[2]!.id && options[2]!.classList.contains('popover-item-active'))
    await actKey(popover, 'Home')
    assert.equal(searchInput.getAttribute('aria-activedescendant'), options[0]!.id)

    // Keyboard navigation can move the list underneath a stationary pointer.
    const pointer = (index: number, type: string, x: number) => actRender(() => {
      options[index]!.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 12 }))
    })
    await actKey(searchInput, 'ArrowRight')
    await pointer(1, 'mouseover', 20)
    await pointer(1, 'mousemove', 20)
    assert.equal(searchInput.getAttribute('aria-activedescendant'), options[0]!.id)
    assert.equal(options[0]!.querySelector('[data-kbd-active="true"]')?.textContent, 'off')
    await pointer(0, 'mousemove', 21)
    assert.ok(options[0]!.querySelector('[data-kbd-active="true"]') === null)
    await pointer(1, 'mouseover', 22)
    assert.equal(searchInput.getAttribute('aria-activedescendant'), options[1]!.id)
    await actKey(popover, 'Home')

    for (const [k, exp] of [['ArrowRight', 'off'], ['ArrowRight', 'low'], ['ArrowLeft', 'off'], ['ArrowLeft', 'high']] as const) {
      await actKey(searchInput, k)
      assert.equal(options[0]!.querySelector('[data-kbd-active="true"]')?.textContent, exp)
    }
    await actKey(searchInput, 'Enter')
    assert.deepEqual(applied, [{ model: 'anthropic/claude-3-7-sonnet', level: 'high' }])
    assert.ok(document.body.querySelector('.composer-model-popover') === null)

    await actClick(trigger)
    const searchInput2 = mustQuery<HTMLInputElement>(document.body, '.composer-model-popover .composer-model-search-input input')
    searchInput2.focus()
    await actType(searchInput2, 'sonnet')
    assert.equal(searchInput2.value, 'sonnet')
    await actKey(searchInput2, 'Escape')
    assert.equal(searchInput2.value, '')
    assert.ok(document.body.querySelector('.composer-model-popover') !== null)
    await actKey(searchInput2, 'Escape')
    assert.ok(document.body.querySelector('.composer-model-popover') === null)
  })
})

test('ModelPickerControl (T13): unified list without ACP separation/badges, excludeAgentTurnModels', async () => {
  const mixedCatalog: HostModelsSlice = {
    models: [mkModel('openai/gpt-4o-mini', ['off', 'low']), mkModel('acp/codex/o3', ['off', 'high'], { executionMode: 'agent_turn' })],
    modelTiers: [
      { id: 'fast', model: 'openai/gpt-4o-mini', description: 'Fast LLM', available: true, thinkingLevels: ['off', 'low'] },
      { id: 'coding', model: 'acp/codex/o3', description: 'External coding agent', available: true, executionMode: 'agent_turn', thinkingLevels: ['off', 'high'] },
    ],
  }
  const { port } = makeModelsPort(mixedCatalog)
  const render = (effectiveModel: string, extra?: Partial<ModelPickerControlProps>) =>
    withHost(port, e(ModelPickerControl, { effectiveModel, activeThinkingLevel: '', onApply: () => {}, ...extra }))

  await withMountedRoot(render('acp/codex/o3'), async ({ host, rerender }) => {
    const assertTrigger = (expectedMode: string | null) => {
      const btn = mustQuery<HTMLButtonElement>(host, 'button.composer-model-button')
      assert.ok(btn.getAttribute('data-execution-mode') === expectedMode && btn.querySelector('.composer-model-agent-icon') === null && btn.querySelector('svg.lucide-cpu') === null && btn.querySelectorAll('svg').length === 1)
      return btn
    }
    assertTrigger('agent_turn')
    await rerender(render('tier/coding')); assertTrigger('agent_turn')
    await rerender(render('openai/gpt-4o-mini')); await actClick(assertTrigger(null))

    const popover = mustQuery<HTMLElement>(document.body, '.composer-model-popover')
    const headers = [...popover.querySelectorAll('.popover-header')].map((h) => (h.textContent ?? '').trim())
    assert.deepEqual(headers, ['Model tiers', 'Model list'])
    assert.ok(!headers.includes('External agents') && !headers.includes('外部代理') && !('agentTurnHeader' in DEFAULT_MODEL_PICKER_COPY))

    const options = [...popover.querySelectorAll<HTMLElement>('[role="option"]')]
    assert.equal(options.length, 4)
    const codingTierRow = options.find((o) => (o.textContent ?? '').includes('tier/coding'))!
    assert.ok(codingTierRow.getAttribute('data-execution-mode') === 'agent_turn' && codingTierRow.querySelector('.composer-model-row-source')?.textContent === 'External coding agent' && codingTierRow.querySelector('.composer-model-agent-badge') === null && !(codingTierRow.textContent ?? '').includes('· ACP'))
    const acpModelRow = options.find((o) => (o.textContent ?? '').includes('acp/codex'))!
    assert.ok(acpModelRow.getAttribute('data-execution-mode') === 'agent_turn' && acpModelRow.querySelector('.composer-model-agent-badge') === null && acpModelRow.querySelector('.composer-model-agent-icon') === null && acpModelRow.querySelector('svg.lucide-cpu') === null && !(acpModelRow.textContent ?? '').includes('· ACP'))

    await rerender(render('openai/gpt-4o-mini', { excludeAgentTurnModels: true }))
    const fp = mustQuery<HTMLElement>(document.body, '.composer-model-popover')
    assert.deepEqual([...fp.querySelectorAll('.popover-header')].map((h) => (h.textContent ?? '').trim()), ['Model tiers', 'Model list'])
    const fo = [...fp.querySelectorAll<HTMLElement>('[role="option"]')]
    assert.ok(fo.length === 2 && !fo.some((o) => /tier\/coding|acp\/codex/.test(o.textContent ?? '')))
  })
})
