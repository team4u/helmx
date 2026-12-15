/**
 * builtin:tiers client module (compiled TSX) and ModelPickerControl tier-group interactive DOM tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { TIERS_COPY } from '../../plugins/src/tiers/client/copy.ts'
import { TIERS_PLUGIN_ID, TIERS_SCREEN_ID, TIERS_STATE_DOC, filterTierItems, parseTiersStateDoc, synthesizeTierItems, validateTierDraft } from '../../plugins/src/tiers/client/models.ts'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, mockMatchMedia, mustQuery } from './helpers/dom-harness.js'
import { makeSpyHost } from './helpers/fixtures.js'
import { mountWithTestStore } from './helpers/center-harness.js'

ensureHappyDom()
const { ModelPickerControl, PluginClientContext } = await import('@helmx/plugin-client')
const { importBuiltinClientModule, mountSharedPluginNamespaces, setBuiltinClientStub } = await import('./helpers/builtin-clients.js')

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let rawTiersModule: Record<string, unknown>
let TiersManagerScreen: (props: Record<string, unknown>) => React.ReactElement
let TiersSettingsPanel: () => React.ReactElement

const TEST_MODELS = [
  { id: 'faux/fast', provider: 'faux', modelId: 'fast', available: true, thinkingLevels: ['off', 'low', 'high'] },
  { id: 'faux/workhorse', provider: 'faux', modelId: 'workhorse', available: true, thinkingLevels: ['off', 'medium', 'high'] },
  { id: 'faux/flagship', provider: 'faux', modelId: 'flagship', available: true, thinkingLevels: ['off', 'high', 'xhigh'] },
]
const TEST_TIERS = [
  { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily coding workhorse', available: true, thinkingLevels: ['off', 'medium', 'high'] },
  { id: 'architect', model: 'faux/flagship', thinkingLevel: 'xhigh', description: 'Architecture and reviews', available: true, thinkingLevels: ['off', 'high', 'xhigh'] },
  { id: 'broken', model: 'faux/missing', description: 'Should be filtered out of picker', available: false },
  { id: 'muted', model: 'faux/fast', description: 'Disabled target should be filtered out', available: true, disabled: true },
]

const makeSpyCtx = (locale: 'en' | 'zh-CN' = 'en') => makeSpyHost({ pluginId: 'builtin:tiers', theme: 'dark', locale })

async function withHost<T>(
  node: React.ReactElement,
  fn: (host: HTMLElement, rerender: (next: React.ReactElement) => Promise<void>) => Promise<T> | T,
  storeOverrides: Parameters<typeof mountWithTestStore>[1] = {},
): Promise<T> {
  const mounted = await mountWithTestStore(node, { models: TEST_MODELS, modelDefaults: { modelTiers: TEST_TIERS }, ...storeOverrides })
  try { return await fn(mounted.container, mounted.rerender) } finally { await mounted.unmount() }
}

const modelRowInPopover = (modelId: string) => {
  const row = [...document.body.querySelectorAll<HTMLElement>('.composer-model-row')].find((r) => r.querySelector<HTMLButtonElement>('.composer-model-row-main')?.title.includes(modelId))
  assert.ok(row, `expected popover row for ${modelId}`)
  return row
}
const levelChipInPopover = (modelId: string, level: string) => {
  const btn = [...modelRowInPopover(modelId).querySelectorAll<HTMLButtonElement>('.composer-model-level-chip')].find((b) => b.textContent?.trim() === level)
  assert.ok(btn, `expected ${level} chip on ${modelId}`)
  return btn
}

describe('tiers-client-interactions', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    rawTiersModule = await importBuiltinClientModule('builtin:tiers')
    TiersManagerScreen = rawTiersModule['TiersManagerScreen'] as typeof TiersManagerScreen
    TiersSettingsPanel = rawTiersModule['TiersSettingsPanel'] as typeof TiersSettingsPanel
  })

  test('TiersManagerScreen: loading, starter cards, drawer validation/create/edit/delete, search, and template tabs/dialog', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {} })
    await withHost(e(PluginClientContext.Provider, { value: ctx }, e(TiersManagerScreen, { screenId: 'main' })), (host) =>
      assert.match(host.textContent ?? '', /Loading model tiers/i),
    )

    setBuiltinClientStub({ docs: { state: { tiers: {}, templates: {} } } })
    await withHost(e(PluginClientContext.Provider, { value: ctx }, e(TiersManagerScreen, { screenId: 'main' })), async (host) => {
      assert.ok(/No model tiers yet/i.test(host.textContent ?? '') && /Starter tiers/i.test(host.textContent ?? ''))
      assert.deepEqual([...host.querySelectorAll<HTMLElement>('.helmx-list-row[data-starter-tier]')].map((r) => r.getAttribute('data-starter-tier')), ['scout', 'coder', 'senior', 'architect', 'reviewer'])
      await actClick(mustQuery(host, '.helmx-list-row[data-starter-tier="coder"] .helmx-list-row-trigger'))
      const drawer = mustQuery(document.body, '.tiers-drawer')
      const idInput = mustQuery<HTMLInputElement>(drawer, '.helmx-input-wrap input')
      assert.ok(idInput.value === 'coder' && !idInput.disabled && drawer.querySelectorAll('.helmx-select-trigger, select').length === 0)
      assert.match(drawer.querySelector('button.helmx-model-picker-trigger')?.textContent ?? '', /suggested: high/)
      await actClick(buttonByText(document.body, 'Create'))
      assert.ok(/concrete target model/i.test(drawer.textContent ?? '') && ctx.actionCalls.length === 0)
    })

    setBuiltinClientStub({
      docs: {
        state: {
          tiers: { coder: { model: 'faux/workhorse', thinkingLevel: 'high', description: 'Mainline' }, stale: { model: 'faux/removed', description: 'Missing model' } },
          activeTemplate: 'daily',
          templates: {
            daily: { id: 'daily', name: 'Daily Dev', tiers: { coder: { model: 'faux/workhorse', thinkingLevel: 'high' } }, updatedAt: 1_700_000_000_000 },
            budget: { id: 'budget', name: 'Budget Mode', tiers: { coder: { model: 'faux/fast', thinkingLevel: 'low' } }, updatedAt: 1_700_000_000_100 },
          },
        },
      },
    })
    await withHost(e(PluginClientContext.Provider, { value: ctx }, e(TiersManagerScreen, { screenId: 'main' })), async (host) => {
      const text = host.textContent ?? ''
      for (const re of [/Available/, /Unavailable/, /tier\/coder/, /tier\/stale/]) assert.match(text, re)
      assert.ok(!EMOJI_RE.test(text) && host.querySelectorAll('.helmx-list-row[data-tier-id]').length === 2)

      const searchInput = mustQuery<HTMLInputElement>(host, 'input[aria-label*="Search tiers"]')
      await actType(searchInput, 'stale')
      assert.ok(host.querySelectorAll('.helmx-list-row[data-tier-id]').length === 1 && host.querySelector('[data-tier-id="stale"]'))
      await actType(searchInput, '')
      assert.equal(host.querySelectorAll('.helmx-list-row[data-tier-id]').length, 2)

      await actClick(mustQuery(host, '[data-tier-id="coder"] .helmx-list-row-trigger'))
      const drawerShell = mustQuery(document.body, '.tiers-drawer-shell')
      const drawer = mustQuery(drawerShell, '.tiers-drawer')
      assert.ok(/^tier\/coder$/.test(drawerShell.querySelector('.primary-drawer-title')?.textContent ?? '') && !drawer.querySelector('.helmx-input-wrap input'))
      const saveBtn = buttonByText(drawerShell, 'Save')
      assert.equal(saveBtn.disabled, true)

      const pickerBtn = mustQuery<HTMLButtonElement>(drawer, 'button.helmx-model-picker-trigger')
      assert.ok(/workhorse/.test(pickerBtn.textContent ?? '') && /high/.test(pickerBtn.textContent ?? ''))
      await actClick(pickerBtn)
      assert.doesNotMatch(document.body.textContent ?? '', /Model tiers/)
      await actClick(levelChipInPopover('faux/flagship', 'xhigh'))
      assert.ok(/flagship/.test(pickerBtn.textContent ?? '') && /xhigh/.test(pickerBtn.textContent ?? '') && !saveBtn.disabled)
      await actClick(saveBtn)
      assert.deepEqual(ctx.actionCalls[0], { actionId: 'set', input: { id: 'coder', model: 'faux/flagship', thinkingLevel: 'xhigh', description: 'Mainline' } })
      assert.ok(!document.body.querySelector('.tiers-drawer') && !host.querySelector('.callout-ok'))
      assert.deepEqual(ctx.notifyCalls[0], { message: 'Saved tier "tier/coder" and synced to kernel.' })

      const staleDel = mustQuery<HTMLButtonElement>(host, '[data-tier-id="stale"] .tiers-row-delete-btn')
      await actClick(staleDel)
      await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Cancel'))
      assert.equal(ctx.actionCalls.length, 1)
      await actClick(staleDel)
      await actClick(mustQuery(document.body, '[role="alertdialog"] button.btn-danger'))
      assert.deepEqual(ctx.actionCalls[1], { actionId: 'remove', input: { id: 'stale' } })
      assert.deepEqual(ctx.notifyCalls[1], { message: 'Deleted tier "tier/stale".' })

      await actClick([...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) => (t.textContent ?? '').includes('Templates')))
      assert.ok(/Daily Dev/.test(host.textContent ?? '') && /Budget Mode/.test(host.textContent ?? ''))

      await actClick(buttonByText(host, 'Apply'))
      assert.deepEqual(ctx.actionCalls[2], { actionId: 'apply_template', input: { id: 'budget' } })
      assert.deepEqual(ctx.notifyCalls[2], { message: 'Applied template "Budget Mode".' })

      await actClick(buttonByText(host, 'Delete'))
      await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Cancel'))
      assert.equal(ctx.actionCalls.length, 3)
      await actClick(buttonByText(host, 'Delete'))
      await actClick(mustQuery(document.body, '[role="alertdialog"] button.btn-danger'))
      assert.deepEqual(ctx.actionCalls[3], { actionId: 'delete_template', input: { id: 'budget' } })
      assert.deepEqual(ctx.notifyCalls[3], { message: 'Deleted template "Budget Mode".' })

      await actClick(buttonByText(host, 'Save template'))
      const tplDialog = mustQuery(document.body, '[role="dialog"]')
      assert.ok(tplDialog.closest('.helmx-modal-backdrop') !== null)
      await actClick(buttonByText(tplDialog, 'Save template'))
      assert.ok(/both required/i.test(tplDialog.textContent ?? '') && ctx.actionCalls.length === 4)
      const [tplId, tplName] = [...tplDialog.querySelectorAll<HTMLInputElement>('input')]
      await actType(tplId!, 'custom-1')
      await actType(tplName!, 'Custom Roster')
      await actClick(buttonByText(tplDialog, 'Save template'))
      assert.deepEqual(ctx.actionCalls[4], { actionId: 'save_template', input: { id: 'custom-1', name: 'Custom Roster' } })
      assert.ok(!document.body.querySelector('[role="dialog"]'))
      assert.deepEqual(ctx.notifyCalls[4], { message: 'Saved template "Custom Roster".' })
    })
  })

  test('TiersSettingsPanel, Fast Refresh exports, purified CSS, pure parsers, and zero Emoji copy', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({
      docs: { state: { tiers: { scout: { model: 'faux/fast' }, coder: { model: 'faux/workhorse' } }, activeTemplate: 'daily', templates: { daily: { id: 'daily', name: 'Daily Dev', tiers: {}, updatedAt: 1 } } } },
    })
    await withHost(e(PluginClientContext.Provider, { value: ctx }, e(TiersSettingsPanel)), async (host) => {
      assert.ok(/Daily Dev/.test(host.textContent ?? '') && /2/.test(host.textContent ?? ''))
      await actClick(buttonByText(host, 'Open Model Tiers'))
      assert.deepEqual(ctx.openScreenCalls.map((c) => c.target), ['screen:builtin:tiers/main'])
    })

    assert.deepEqual([TIERS_PLUGIN_ID, TIERS_STATE_DOC, TIERS_SCREEN_ID], ['builtin:tiers', 'state', 'main'])
    const exportNames = Object.keys(rawTiersModule).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual(exportNames, ['TiersManagerScreen', 'TiersSettingsPanel'])
    for (const name of exportNames) assert.ok(/^[A-Z]/.test(name) && typeof rawTiersModule[name] === 'function')
    const css = rawTiersModule['__helmxClientCss'] as string
    assert.ok(/\.tiers-drawer/.test(css) && !/\.tiers-borrow-pill|\.tiers-orch-/.test(css))
    for (const [k, entry] of Object.entries(TIERS_COPY)) assert.equal(EMOJI_RE.test(entry.en) || EMOJI_RE.test(entry['zh-CN']), false, k)

    const parsed = parseTiersStateDoc({
      tiers: { coder: { model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily' }, invalid: { model: 42 } },
      activeTemplate: 'daily',
      templates: { daily: { id: 'daily', name: 'Daily', tiers: { coder: { model: 'faux/workhorse' } }, updatedAt: 10 } },
    })
    assert.deepEqual(parsed.tiers, { coder: { model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily' } })
    assert.deepEqual([parsed.activeTemplate, parsed.templates.length], ['daily', 1])
    const items = synthesizeTierItems(parsed.tiers, TEST_MODELS)
    assert.deepEqual([items.length, items[0]?.status, filterTierItems(items, { query: 'workhorse' }).length, filterTierItems(items, { query: 'nonexistent' }).length], [1, 'available', 1, 0])

    assert.deepEqual(validateTierDraft({ id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', suggestedThinkingLevel: '', description: 'Daily' }, { mode: 'create', existingIds: new Set() }), { ok: true, payload: { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily' } })
    assert.deepEqual(validateTierDraft({ id: 'coder', model: 'faux/workhorse', thinkingLevel: '', suggestedThinkingLevel: '', description: '' }, { mode: 'create', existingIds: new Set(['coder']) }), { ok: false, code: 'duplicate_id' })
    assert.deepEqual(validateTierDraft({ id: 'coder', model: '', thinkingLevel: '', suggestedThinkingLevel: '', description: '' }, { mode: 'edit', existingIds: new Set(['coder']) }), { ok: false, code: 'model_required' })
  })

  test('ModelPickerControl: tier group, allowTiers=false, controlled mode, shortcut disable, and coarse-pointer focus', async () => {
    const applied: Array<{ model: string; level: string | null }> = []
    const baseProps = { effectiveModel: 'faux/workhorse', activeThinkingLevel: 'high', resetLabel: 'Reset', resetTitle: 'Reset', buttonTitle: 'Model', onResetDefault: () => {} }

    await withHost(e(ModelPickerControl, { ...baseProps, onApply: (model: string, level: string | null) => { applied.push({ model, level }) } }), async (host) => {
      await actClick(mustQuery(host, 'button.composer-model-button'))
      const pop = mustQuery(document.body, '.composer-model-popover')
      assert.ok(pop.getAttribute('data-mode') === 'default' && pop.querySelector('.composer-model-header .composer-model-search-bar') && !pop.querySelector('.composer-model-scroll .popover-header .popover-kbd-hint') && pop.querySelector('.composer-model-footer .popover-kbd-hint') && pop.querySelector('.composer-model-footer .composer-model-reset'))
      const rows = [...pop.querySelectorAll<HTMLElement>('.composer-model-row')]
      assert.ok(rows.find((r) => (r.textContent ?? '').includes('tier/coder'))?.querySelector('.composer-model-tier-icon'))
      const current = rows.find((r) => r.getAttribute('data-current') === 'true')!
      assert.ok((current.textContent ?? '').includes('workhorse') && !current.classList.contains('popover-item-active'))
      const t = document.body.textContent ?? ''
      assert.ok(/Model tiers/.test(t) && /tier\/coder/.test(t) && /tier\/architect/.test(t) && !/tier\/broken|tier\/muted/.test(t))
      await actClick([...document.body.querySelectorAll<HTMLButtonElement>('button.composer-model-row-main')].find((b) => (b.textContent ?? '').includes('tier/architect')))
      assert.deepEqual(applied, [{ model: 'tier/architect', level: null }])
    })

    await withHost(e(ModelPickerControl, { ...baseProps, allowTiers: false, onApply: () => {} }), async (host) => {
      await actClick(mustQuery(host, 'button.composer-model-button'))
      assert.ok(!mustQuery(document.body, '.composer-model-popover').querySelector('.composer-model-tier-icon') && !/Model tiers|tier\/architect/.test(document.body.textContent ?? '') && /workhorse/.test(document.body.textContent ?? ''))
    })

    const openChanges: boolean[] = []
    const ctrlApplied: Array<{ model: string; level: string | null }> = []
    function ControlledHarness({ initialOpen }: { initialOpen: boolean }) {
      const [open, setOpen] = React.useState(initialOpen)
      return e(ModelPickerControl, { effectiveModel: 'faux/workhorse', activeThinkingLevel: 'high', open, onOpenChange: (n: boolean) => { openChanges.push(n); setOpen(n) }, showResetDefault: false, enableShortcut: false, renderTrigger: () => null, onApply: (model: string, level: string | null) => { ctrlApplied.push({ model, level }) } })
    }
    await withHost(e(ControlledHarness, { initialOpen: false }), async (host) => {
      assert.ok(host.querySelectorAll('button').length === 0 && host.querySelector('.helmx-model-picker-anchor')?.getAttribute('aria-hidden') === 'true')
      await actKey(window, 'l', { ctrlKey: true })
      assert.ok(document.body.querySelector('.composer-model-popover') === null)
    })
    await withHost(e(ControlledHarness, { initialOpen: true }), async () => {
      const pop = mustQuery(document.body, '.composer-model-popover')
      assert.ok(pop.querySelector('.composer-model-reset') === null)
      await actClick([...pop.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) => !(b.textContent ?? '').includes('tier/') && b.title.includes('faux/flagship')))
      assert.deepEqual(ctrlApplied, [{ model: 'faux/flagship', level: null }])
      assert.equal(openChanges.includes(false), true)
    })

    for (const coarse of [true, false]) {
      const mm = mockMatchMedia((q) => coarse && q === '(hover: none) and (pointer: coarse)')
      try {
        await withHost(e(ModelPickerControl, { ...baseProps, onApply: () => {} }), async (host) => {
          await actClick(mustQuery(host, 'button.composer-model-button'))
          const pop = mustQuery(document.body, '.composer-model-popover')
          assert.ok(document.activeElement === (coarse ? pop : mustQuery(pop, 'input')))
        })
      } finally { mm.restore() }
    }
  })

  test('TiersManagerScreen: per-model thinking default inheritance & useScreenDrawer push/replace history', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: { state: { tiers: {}, templates: {} } } })
    await withHost(e(PluginClientContext.Provider, { value: ctx }, e(TiersManagerScreen, { screenId: 'main' })), async (host) => {
      const openCreate = async (id: string) => {
        await actClick(buttonByText(host, 'Add tier'))
        const drawer = mustQuery(document.body, '.tiers-drawer')
        await actType(mustQuery<HTMLInputElement>(drawer, '.helmx-input-wrap input'), id)
        return mustQuery<HTMLButtonElement>(drawer, 'button.helmx-model-picker-trigger')
      }
      const submitCreate = () => actClick(buttonByText(mustQuery(document.body, '.tiers-drawer-shell'), 'Create'))

      let btn = await openCreate('coder')
      await actClick(btn)
      await actClick(mustQuery(modelRowInPopover('faux/workhorse'), '.composer-model-row-main'))
      assert.ok(/workhorse/.test(btn.textContent ?? '') && /medium/.test(btn.textContent ?? '') && btn.title === 'faux/workhorse · medium')
      await actClick(btn)
      assert.equal(levelChipInPopover('faux/workhorse', 'medium').getAttribute('aria-pressed'), 'true')
      await actClick(btn); await submitCreate()
      assert.deepEqual(ctx.actionCalls[0], { actionId: 'set', input: { id: 'coder', model: 'faux/workhorse' } })

      btn = await openCreate('coder')
      await actClick(btn); await actClick(levelChipInPopover('faux/workhorse', 'high'))
      assert.ok(/high/.test(btn.textContent ?? '') && btn.title === 'faux/workhorse · high')
      await submitCreate()
      assert.deepEqual(ctx.actionCalls[1], { actionId: 'set', input: { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high' } })

      btn = await openCreate('coder')
      await actClick(btn); await actClick(levelChipInPopover('faux/workhorse', 'off'))
      assert.ok(!/medium|high/.test(btn.textContent ?? '') && btn.title === 'faux/workhorse')
      await actClick(btn)
      assert.deepEqual([levelChipInPopover('faux/workhorse', 'off').getAttribute('aria-pressed'), levelChipInPopover('faux/workhorse', 'medium').getAttribute('aria-pressed')], ['true', null])
      await actClick(btn); await submitCreate()
      assert.deepEqual(ctx.actionCalls[2], { actionId: 'set', input: { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'off' } })

      btn = await openCreate('coder')
      await actClick(btn); await actClick(mustQuery(modelRowInPopover('faux/fast'), '.composer-model-row-main'))
      assert.ok(/fast/.test(btn.textContent ?? '') && !/·/.test(btn.textContent ?? '') && btn.title === 'faux/fast')
      await submitCreate()
      assert.deepEqual(ctx.actionCalls[3], { actionId: 'set', input: { id: 'coder', model: 'faux/fast' } })
    }, { modelDefaults: { modelTiers: TEST_TIERS, modelThinkingLevels: { 'faux/workhorse': 'medium', 'faux/flagship': 'high' } } })

    setBuiltinClientStub({ docs: { state: { tiers: { coder: { model: 'faux/workhorse', description: 'Daily coding workhorse' }, architect: { model: 'faux/flagship', description: 'Architecture and reviews' } }, templates: {} } } })
    let params: Record<string, string> = {}
    const paramCalls: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }> = []
    const screenEl = () => e(PluginClientContext.Provider, { value: ctx }, e(TiersManagerScreen, {
      pluginId: 'builtin:tiers', screenId: 'main', isSplit: false, inlineDrawer: true, params,
      setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => {
        paramCalls.push({ patch, options })
        const next = { ...params }
        for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete next[k]; else next[k] = v }
        params = next
      },
    }))
    await withHost(screenEl(), async (host, rerender) => {
      await actClick(mustQuery(host, '[data-tier-id="coder"] .helmx-list-row-trigger'))
      assert.deepEqual(paramCalls.at(-1), { patch: { edit: 'coder', create: undefined }, options: { push: true } })
      await rerender(screenEl())
      assert.ok(host.querySelector('.tiers-drawer') !== null)

      await actClick(mustQuery(host, '[data-tier-id="architect"] .helmx-list-row-trigger'))
      assert.deepEqual(paramCalls.at(-1), { patch: { edit: 'architect', create: undefined }, options: undefined })
      await rerender(screenEl())

      await actClick(mustQuery(document.body, '.primary-drawer-content button[aria-label="Close"]'))
      assert.deepEqual(paramCalls.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
      await rerender(screenEl())
      assert.ok(host.querySelector('.tiers-drawer') === null)

      await actClick(buttonByText(host, 'Add tier'))
      assert.deepEqual(paramCalls.at(-1), { patch: { edit: undefined, create: '1' }, options: { push: true } })
    })
  })
})
