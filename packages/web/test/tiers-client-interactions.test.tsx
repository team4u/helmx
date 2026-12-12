/**
 * builtin:tiers client module (compiled TSX via @helmx/plugin-build) and ModelPickerControl
 * tier-group interactive DOM tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { TIERS_COPY } from '../../plugins/src/tiers/client/copy.ts'
import {
  TIERS_PLUGIN_ID,
  TIERS_SCREEN_ID,
  TIERS_STATE_DOC,
  filterTierItems,
  parseTiersStateDoc,
  synthesizeTierItems,
  validateTierDraft,
} from '../../plugins/src/tiers/client/models.ts'
import { actClick, actKey, actType, buttonByText, ensureHappyDom } from './helpers/dom-harness.js'
import { makeSpyHost } from './helpers/fixtures.js'
import { mountWithTestStore } from './helpers/center-harness.js'

ensureHappyDom()
const { ModelPickerControl, PluginClientContext } = await import('@helmx/plugin-client')
const { importBuiltinClientModule, mountSharedPluginNamespaces, setBuiltinClientStub } = await import(
  './helpers/builtin-clients.js'
)

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let rawTiersModule: Record<string, unknown>
let TiersManagerScreen: (props: Record<string, unknown>) => React.ReactElement
let TiersSettingsPanel: () => React.ReactElement

const TEST_MODELS = [
  { id: 'faux/fast', provider: 'faux', modelId: 'fast', available: true, thinkingLevels: ['off', 'low', 'high'] },
  {
    id: 'faux/workhorse',
    provider: 'faux',
    modelId: 'workhorse',
    available: true,
    thinkingLevels: ['off', 'medium', 'high'],
  },
  {
    id: 'faux/flagship',
    provider: 'faux',
    modelId: 'flagship',
    available: true,
    thinkingLevels: ['off', 'high', 'xhigh'],
  },
]

const TEST_TIERS = [
  {
    id: 'coder',
    model: 'faux/workhorse',
    thinkingLevel: 'high',
    description: 'Daily coding workhorse',
    available: true,
    thinkingLevels: ['off', 'medium', 'high'],
  },
  {
    id: 'architect',
    model: 'faux/flagship',
    thinkingLevel: 'xhigh',
    description: 'Architecture and reviews',
    available: true,
    thinkingLevels: ['off', 'high', 'xhigh'],
  },
  { id: 'broken', model: 'faux/missing', description: 'Should be filtered out of picker', available: false },
  {
    id: 'muted',
    model: 'faux/fast',
    description: 'Disabled target should be filtered out',
    available: true,
    disabled: true,
  },
]

function makeSpyCtx(locale: 'en' | 'zh-CN' = 'en') {
  return makeSpyHost({ pluginId: 'builtin:tiers', theme: 'dark', locale })
}

async function withHost<T>(
  node: React.ReactElement,
  fn: (host: HTMLElement, rerender: (next: React.ReactElement) => Promise<void>) => Promise<T> | T,
  storeOverrides: Parameters<typeof mountWithTestStore>[1] = {},
): Promise<T> {
  const mounted = await mountWithTestStore(node, {
    models: TEST_MODELS,
    modelDefaults: { modelTiers: TEST_TIERS },
    ...storeOverrides,
  })
  try {
    return await fn(mounted.container, mounted.rerender)
  } finally {
    await mounted.unmount()
  }
}

function modelRowInPopover(modelId: string): HTMLElement {
  const row = [...document.body.querySelectorAll<HTMLElement>('.composer-model-row')].find((r) =>
    r.querySelector<HTMLButtonElement>('.composer-model-row-main')?.title.includes(modelId),
  )
  assert.ok(row !== undefined, `expected popover row for ${modelId}`)
  return row
}

function levelChipInPopover(modelId: string, level: string): HTMLButtonElement {
  const btn = [...modelRowInPopover(modelId).querySelectorAll<HTMLButtonElement>('.composer-model-level-chip')].find(
    (b) => b.textContent?.trim() === level,
  )
  assert.ok(btn !== undefined, `expected ${level} chip on ${modelId}`)
  return btn
}

describe('tiers-client-interactions', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    rawTiersModule = await importBuiltinClientModule('builtin:tiers')
    TiersManagerScreen = rawTiersModule['TiersManagerScreen'] as typeof TiersManagerScreen
    TiersSettingsPanel = rawTiersModule['TiersSettingsPanel'] as typeof TiersSettingsPanel
  })

  test('TiersManagerScreen: loading, starter cards, drawer validation/create/edit/delete, search filtering, and template tabs/dialog', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {} })
    await withHost(e(
      PluginClientContext.Provider,
      { value: ctx },
      e(TiersManagerScreen, { screenId: 'main' }),
    ), (host) => {
      assert.match(host.textContent ?? '', /Loading model tiers/i)
    })

    setBuiltinClientStub({ docs: { state: { tiers: {}, templates: {} } } })
    await withHost(
      e(PluginClientContext.Provider, { value: ctx }, e(TiersManagerScreen, { screenId: 'main' })),
      async (host) => {
        assert.match(host.textContent ?? '', /No model tiers yet/i)
        assert.match(host.textContent ?? '', /Starter tiers/i)
        assert.deepEqual(
          [...host.querySelectorAll<HTMLElement>('.helmx-list-row[data-starter-tier]')].map((r) => r.getAttribute('data-starter-tier')),
          ['scout', 'coder', 'senior', 'architect', 'reviewer'],
        )
        await actClick(host.querySelector<HTMLButtonElement>('.helmx-list-row[data-starter-tier="coder"] .helmx-list-row-trigger')!)
        const drawer = document.body.querySelector<HTMLElement>('.tiers-drawer')!
        const idInput = drawer.querySelector<HTMLInputElement>('.helmx-input-wrap input')!
        assert.equal(idInput.value, 'coder')
        assert.equal(idInput.disabled, false)
        assert.equal(drawer.querySelectorAll('.helmx-select-trigger, select').length, 0)
        assert.match(
          drawer.querySelector<HTMLButtonElement>('button.helmx-model-picker-trigger')?.textContent ?? '',
          /suggested: high/,
        )

        await actClick(buttonByText(document.body, 'Create')!)
        assert.match(drawer.textContent ?? '', /concrete target model/i)
        assert.equal(ctx.actionCalls.length, 0)
      },
    )

    setBuiltinClientStub({
      docs: {
        state: {
          tiers: {
            coder: { model: 'faux/workhorse', thinkingLevel: 'high', description: 'Mainline' },
            stale: { model: 'faux/removed', description: 'Missing model' },
          },
          activeTemplate: 'daily',
          templates: {
            daily: {
              id: 'daily',
              name: 'Daily Dev',
              tiers: { coder: { model: 'faux/workhorse', thinkingLevel: 'high' } },
              updatedAt: 1_700_000_000_000,
            },
            budget: {
              id: 'budget',
              name: 'Budget Mode',
              tiers: { coder: { model: 'faux/fast', thinkingLevel: 'low' } },
              updatedAt: 1_700_000_000_100,
            },
          },
        },
      },
    })
    await withHost(
      e(PluginClientContext.Provider, { value: ctx }, e(TiersManagerScreen, { screenId: 'main' })),
      async (host) => {
        const text = host.textContent ?? ''
        for (const re of [/Available/, /Unavailable/, /tier\/coder/, /tier\/stale/]) assert.match(text, re)
        assert.equal(EMOJI_RE.test(text), false)
        assert.equal(host.querySelectorAll('.helmx-list-row[data-tier-id]').length, 2)

        const searchInput = host.querySelector<HTMLInputElement>('input[aria-label*="Search tiers"]')!
        await actType(searchInput, 'stale')
        assert.equal(host.querySelectorAll('.helmx-list-row[data-tier-id]').length, 1)
        assert.ok(host.querySelector('[data-tier-id="stale"]') !== null)
        await actType(searchInput, '')
        assert.equal(host.querySelectorAll('.helmx-list-row[data-tier-id]').length, 2)

        await actClick(host.querySelector<HTMLButtonElement>('[data-tier-id="coder"] .helmx-list-row-trigger')!)
        const drawerShell = document.body.querySelector<HTMLElement>('.tiers-drawer-shell')!
        const drawer = drawerShell.querySelector<HTMLElement>('.tiers-drawer')!
        assert.match(drawerShell.querySelector('.primary-drawer-title')?.textContent ?? '', /^tier\/coder$/)
        assert.ok(drawer.querySelector('.helmx-input-wrap input') === null)
        const saveChangesBtn = buttonByText(drawerShell, 'Save')!
        assert.equal(saveChangesBtn.disabled, true)

        const pickerBtn = drawer.querySelector<HTMLButtonElement>('button.helmx-model-picker-trigger')!
        assert.match(pickerBtn.textContent ?? '', /workhorse/)
        assert.match(pickerBtn.textContent ?? '', /high/)
        await actClick(pickerBtn)
        assert.doesNotMatch(document.body.textContent ?? '', /Model tiers/)
        await actClick(levelChipInPopover('faux/flagship', 'xhigh'))
        assert.match(pickerBtn.textContent ?? '', /flagship/)
        assert.match(pickerBtn.textContent ?? '', /xhigh/)
        assert.equal(saveChangesBtn.disabled, false)
        await actClick(saveChangesBtn)
        assert.deepEqual(ctx.actionCalls[0], {
          actionId: 'set',
          input: { id: 'coder', model: 'faux/flagship', thinkingLevel: 'xhigh', description: 'Mainline' },
        })
        assert.ok(document.body.querySelector('.tiers-drawer') === null)
        assert.ok(host.querySelector('.callout-ok') === null)
        assert.deepEqual(ctx.notifyCalls[0], { message: 'Saved tier "tier/coder" and synced to kernel.' })

        const staleDeleteBtn = host.querySelector<HTMLButtonElement>('[data-tier-id="stale"] .tiers-row-delete-btn')!
        await actClick(staleDeleteBtn)
        assert.equal(ctx.actionCalls.length, 1)
        await actClick(buttonByText(document.body.querySelector('[role="alertdialog"]')!, 'Cancel')!)
        assert.equal(ctx.actionCalls.length, 1)

        await actClick(staleDeleteBtn)
        await actClick(document.body.querySelector<HTMLButtonElement>('[role="alertdialog"] button.btn-danger')!)
        assert.deepEqual(ctx.actionCalls[1], { actionId: 'remove', input: { id: 'stale' } })
        assert.deepEqual(ctx.notifyCalls[1], { message: 'Deleted tier "tier/stale".' })

        const templatesTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) =>
          (t.textContent ?? '').includes('Templates'),
        )!
        await actClick(templatesTab)
        assert.match(host.textContent ?? '', /Daily Dev/)
        assert.match(host.textContent ?? '', /Budget Mode/)

        await actClick(buttonByText(host, 'Apply')!)
        assert.deepEqual(ctx.actionCalls[2], { actionId: 'apply_template', input: { id: 'budget' } })
        assert.ok(host.querySelector('.callout-ok') === null)
        assert.deepEqual(ctx.notifyCalls[2], { message: 'Applied template "Budget Mode".' })

        await actClick(buttonByText(host, 'Delete')!)
        assert.equal(ctx.actionCalls.length, 3)
        await actClick(buttonByText(document.body.querySelector('[role="alertdialog"]')!, 'Cancel')!)
        assert.equal(ctx.actionCalls.length, 3)

        await actClick(buttonByText(host, 'Delete')!)
        await actClick(document.body.querySelector<HTMLButtonElement>('[role="alertdialog"] button.btn-danger')!)
        assert.deepEqual(ctx.actionCalls[3], { actionId: 'delete_template', input: { id: 'budget' } })
        assert.ok(host.querySelector('.callout-ok') === null)
        assert.deepEqual(ctx.notifyCalls[3], { message: 'Deleted template "Budget Mode".' })

        await actClick(buttonByText(host, 'Save template')!)
        const tplDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
        assert.ok(tplDialog.closest('.helmx-modal-backdrop') !== null)
        await actClick(buttonByText(tplDialog, 'Save template')!)
        assert.match(tplDialog.textContent ?? '', /both required/i)
        assert.equal(ctx.actionCalls.length, 4)

        const [tplIdInput, tplNameInput] = [...tplDialog.querySelectorAll<HTMLInputElement>('input')]
        assert.ok(tplIdInput && tplNameInput)
        await actType(tplIdInput, 'custom-1')
        await actType(tplNameInput, 'Custom Roster')
        await actClick(buttonByText(tplDialog, 'Save template')!)
        assert.deepEqual(
          ctx.actionCalls[4],
          { actionId: 'save_template', input: { id: 'custom-1', name: 'Custom Roster' } },
        )
        assert.ok(document.body.querySelector('[role="dialog"]') === null)
        assert.deepEqual(ctx.notifyCalls[4], { message: 'Saved template "Custom Roster".' })
      },
    )
  })

  test('TiersSettingsPanel: shows summary KV and opens full screen target', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({
      docs: {
        state: {
          tiers: { scout: { model: 'faux/fast' }, coder: { model: 'faux/workhorse' } },
          activeTemplate: 'daily',
          templates: { daily: { id: 'daily', name: 'Daily Dev', tiers: {}, updatedAt: 1 } },
        },
      },
    })
    await withHost(e(PluginClientContext.Provider, { value: ctx }, e(TiersSettingsPanel)), async (host) => {
      assert.match(host.textContent ?? '', /Daily Dev/)
      assert.match(host.textContent ?? '', /2/)
      await actClick(buttonByText(host, 'Open Model Tiers')!)
      assert.deepEqual(ctx.openScreenCalls.map((c) => c.target), ['screen:builtin:tiers/main'])
    })
  })

  test('ModelPickerControl: lists available tiers at top, commits tier/<id> on click, and hides tiers when allowTiers=false', async () => {
    const applied: Array<{ model: string; level: string | null }> = []
    await withHost(
      e(ModelPickerControl, {
        effectiveModel: 'faux/workhorse',
        activeThinkingLevel: 'high',
        resetLabel: 'Reset',
        resetTitle: 'Reset',
        buttonTitle: 'Model',
        onApply: (model: string, level: string | null) => { applied.push({ model, level }) },
        onResetDefault: () => {},
      }),
      async (host) => {
        await actClick(host.querySelector<HTMLButtonElement>('button.composer-model-button')!)
        const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
        assert.equal(popover.getAttribute('data-mode'), 'default')
        assert.ok(popover.querySelector('.composer-model-header .composer-model-search-bar') !== null)
        assert.ok(popover.querySelector('.composer-model-scroll .popover-header .popover-kbd-hint') === null)
        assert.ok(popover.querySelector('.composer-model-footer .popover-kbd-hint') !== null)
        assert.ok(popover.querySelector('.composer-model-footer .composer-model-reset') !== null)
        const rows = [...popover.querySelectorAll<HTMLElement>('.composer-model-row')]
        assert.ok(rows.find((r) => (r.textContent ?? '').includes('tier/coder'))?.querySelector('.composer-model-tier-icon') !== null)
        const currentRow = rows.find((r) => r.getAttribute('data-current') === 'true')!
        assert.ok((currentRow.textContent ?? '').includes('workhorse'))
        assert.equal(currentRow.classList.contains('popover-item-active'), false)

        const popoverText = document.body.textContent ?? ''
        assert.match(popoverText, /Model tiers/)
        assert.match(popoverText, /tier\/coder/)
        assert.match(popoverText, /tier\/architect/)
        assert.doesNotMatch(popoverText, /tier\/broken|tier\/muted/)

        const archBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button.composer-model-row-main')].find((b) =>
          (b.textContent ?? '').includes('tier/architect'),
        )!
        await actClick(archBtn)
        assert.deepEqual(applied, [{ model: 'tier/architect', level: null }])
      },
    )

    await withHost(
      e(ModelPickerControl, {
        effectiveModel: 'faux/workhorse',
        activeThinkingLevel: 'high',
        allowTiers: false,
        resetLabel: 'Reset',
        resetTitle: 'Reset',
        buttonTitle: 'Model',
        onApply: () => {},
        onResetDefault: () => {},
      }),
      async (host) => {
        await actClick(host.querySelector<HTMLButtonElement>('button.composer-model-button')!)
        const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
        assert.ok(popover.querySelector('.composer-model-tier-icon') === null)
        assert.doesNotMatch(document.body.textContent ?? '', /Model tiers|tier\/architect/)
        assert.match(document.body.textContent ?? '', /workhorse/)
      },
    )
  })

  test('tiers client module: Fast Refresh exports, purified CSS, pure parsers, and zero Emoji copy', () => {
    assert.equal(TIERS_PLUGIN_ID, 'builtin:tiers')
    assert.equal(TIERS_STATE_DOC, 'state')
    assert.equal(TIERS_SCREEN_ID, 'main')

    const exportNames = Object.keys(rawTiersModule).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual(exportNames, ['TiersManagerScreen', 'TiersSettingsPanel'])
    for (const name of exportNames) {
      assert.match(name, /^[A-Z]/)
      assert.equal(typeof rawTiersModule[name], 'function')
    }
    const cssText = rawTiersModule['__helmxClientCss'] as string
    assert.equal(typeof cssText, 'string')
    assert.match(cssText, /\.tiers-drawer/)
    assert.doesNotMatch(cssText, /\.tiers-borrow-pill|\.tiers-orch-/)

    for (const [key, entry] of Object.entries(TIERS_COPY)) {
      assert.equal(EMOJI_RE.test(entry.en) || EMOJI_RE.test(entry['zh-CN']), false, key)
    }

    const parsed = parseTiersStateDoc({
      tiers: {
        coder: { model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily' },
        invalid: { model: 42 },
      },
      activeTemplate: 'daily',
      templates: { daily: {
        id: 'daily',
        name: 'Daily',
        tiers: { coder: { model: 'faux/workhorse' } },
        updatedAt: 10,
      } },
    })
    assert.deepEqual(parsed.tiers, { coder: { model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily' } })
    assert.equal(parsed.activeTemplate, 'daily')
    assert.equal(parsed.templates.length, 1)

    const items = synthesizeTierItems(parsed.tiers, TEST_MODELS)
    assert.equal(items.length, 1)
    assert.equal(items[0]?.status, 'available')
    assert.equal(filterTierItems(items, { query: 'workhorse' }).length, 1)
    assert.equal(filterTierItems(items, { query: 'nonexistent' }).length, 0)

    assert.deepEqual(
      validateTierDraft(
        {
          id: 'coder',
          model: 'faux/workhorse',
          thinkingLevel: 'high',
          suggestedThinkingLevel: '',
          description: 'Daily',
        },
        { mode: 'create', existingIds: new Set() },
      ),
      { ok: true, payload: { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily' } },
    )
    assert.deepEqual(
      validateTierDraft(
        { id: 'coder', model: 'faux/workhorse', thinkingLevel: '', suggestedThinkingLevel: '', description: '' },
        { mode: 'create', existingIds: new Set(['coder']) },
      ),
      { ok: false, code: 'duplicate_id' },
    )
    assert.deepEqual(
      validateTierDraft(
        { id: 'coder', model: '', thinkingLevel: '', suggestedThinkingLevel: '', description: '' },
        { mode: 'edit', existingIds: new Set(['coder']) },
      ),
      { ok: false, code: 'model_required' },
    )
  })

  test('ModelPickerControl: controlled open/onOpenChange, showResetDefault=false, renderTrigger=null anchor, and enableShortcut=false', async () => {
    const openChanges: boolean[] = []
    const applied: Array<{ model: string; level: string | null }> = []

    function ControlledHarness({ initialOpen }: { initialOpen: boolean }) {
      const [open, setOpen] = React.useState(initialOpen)
      return e(ModelPickerControl, {
        effectiveModel: 'faux/workhorse',
        activeThinkingLevel: 'high',
        open,
        onOpenChange: (next: boolean) => { openChanges.push(next); setOpen(next) },
        showResetDefault: false,
        enableShortcut: false,
        renderTrigger: () => null,
        onApply: (model: string, level: string | null) => { applied.push({ model, level }) },
      })
    }

    await withHost(e(ControlledHarness, { initialOpen: false }), async (host) => {
      assert.equal(host.querySelectorAll('button').length, 0)
      assert.equal(host.querySelector('.helmx-model-picker-anchor')?.getAttribute('aria-hidden'), 'true')
      await actKey(window, 'l', { ctrlKey: true })
      assert.ok(document.body.querySelector('.composer-model-popover') === null)
    })

    await withHost(e(ControlledHarness, { initialOpen: true }), async () => {
      const popover = document.body.querySelector('.composer-model-popover')!
      assert.ok(popover.querySelector('.composer-model-reset') === null)
      const flagshipMain = [...popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find(
        (b) => !(b.textContent ?? '').includes('tier/') && b.title.includes('faux/flagship'),
      )!
      await actClick(flagshipMain)
      assert.deepEqual(applied, [{ model: 'faux/flagship', level: null }])
      assert.equal(openChanges.includes(false), true)
    })
  })

  test('ModelPickerControl auto-focus: focuses .composer-model-popover on coarse touch (avoiding soft keyboard) and search input on desktop', async () => {
    const originalMatchMedia = window.matchMedia
    const stubCoarse = (coarse: boolean) => {
      window.matchMedia = ((query: string) => ({
        matches: coarse && query === '(hover: none) and (pointer: coarse)',
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia
    }
    const pickerEl = () =>
      e(ModelPickerControl, {
        effectiveModel: 'faux/workhorse',
        activeThinkingLevel: 'high',
        resetLabel: 'Reset',
        resetTitle: 'Reset',
        buttonTitle: 'Model',
        onApply: () => {},
        onResetDefault: () => {},
      })
    try {
      for (const coarse of [true, false]) {
        stubCoarse(coarse)
        await withHost(pickerEl(), async (host) => {
          await actClick(host.querySelector<HTMLButtonElement>('button.composer-model-button')!)
          const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
          const searchInput = popover.querySelector<HTMLInputElement>('input')!
          assert.ok(document.activeElement === (coarse ? popover : searchInput))
        })
      }
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  test('TiersManagerScreen: model row click displays per-model thinking default while saving dynamic inheritance', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: { state: { tiers: {}, templates: {} } } })
    await withHost(
      e(PluginClientContext.Provider, { value: ctx }, e(TiersManagerScreen, { screenId: 'main' })),
      async (host) => {
        const openCreate = async (id: string) => {
          await actClick(buttonByText(host, 'Add tier')!)
          const drawer = document.body.querySelector<HTMLElement>('.tiers-drawer')!
          await actType(drawer.querySelector<HTMLInputElement>('.helmx-input-wrap input')!, id)
          return drawer.querySelector<HTMLButtonElement>('button.helmx-model-picker-trigger')!
        }

        let primaryBtn = await openCreate('coder')
        await actClick(primaryBtn)
        await actClick(modelRowInPopover('faux/workhorse').querySelector<HTMLButtonElement>('.composer-model-row-main')!)
        assert.match(primaryBtn.textContent ?? '', /workhorse/)
        assert.match(primaryBtn.textContent ?? '', /medium/)
        assert.equal(primaryBtn.title, 'faux/workhorse · medium')
        await actClick(primaryBtn)
        assert.equal(levelChipInPopover('faux/workhorse', 'medium').getAttribute('aria-pressed'), 'true')
        await actClick(primaryBtn)
        await actClick(buttonByText(document.body.querySelector('.tiers-drawer-shell')!, 'Create')!)
        assert.deepEqual(ctx.actionCalls[0], { actionId: 'set', input: { id: 'coder', model: 'faux/workhorse' } })

        primaryBtn = await openCreate('coder')
        await actClick(primaryBtn)
        await actClick(levelChipInPopover('faux/workhorse', 'high'))
        assert.match(primaryBtn.textContent ?? '', /high/)
        assert.equal(primaryBtn.title, 'faux/workhorse · high')
        await actClick(buttonByText(document.body.querySelector('.tiers-drawer-shell')!, 'Create')!)
        assert.deepEqual(
          ctx.actionCalls[1],
          { actionId: 'set', input: { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high' } },
        )

        primaryBtn = await openCreate('coder')
        await actClick(primaryBtn)
        await actClick(levelChipInPopover('faux/workhorse', 'off'))
        assert.doesNotMatch(primaryBtn.textContent ?? '', /medium|high/)
        assert.equal(primaryBtn.title, 'faux/workhorse')
        await actClick(primaryBtn)
        assert.equal(levelChipInPopover('faux/workhorse', 'off').getAttribute('aria-pressed'), 'true')
        assert.equal(levelChipInPopover('faux/workhorse', 'medium').getAttribute('aria-pressed'), null)
        await actClick(primaryBtn)
        await actClick(buttonByText(document.body.querySelector('.tiers-drawer-shell')!, 'Create')!)
        assert.deepEqual(
          ctx.actionCalls[2],
          { actionId: 'set', input: { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'off' } },
        )

        primaryBtn = await openCreate('coder')
        await actClick(primaryBtn)
        await actClick(modelRowInPopover('faux/fast').querySelector<HTMLButtonElement>('.composer-model-row-main')!)
        assert.match(primaryBtn.textContent ?? '', /fast/)
        assert.doesNotMatch(primaryBtn.textContent ?? '', /·/)
        assert.equal(primaryBtn.title, 'faux/fast')
        await actClick(buttonByText(document.body.querySelector('.tiers-drawer-shell')!, 'Create')!)
        assert.deepEqual(ctx.actionCalls[3], { actionId: 'set', input: { id: 'coder', model: 'faux/fast' } })
      },
      {
        modelDefaults: {
          modelTiers: TEST_TIERS,
          modelThinkingLevels: { 'faux/workhorse': 'medium', 'faux/flagship': 'high' },
        },
      },
    )
  })

  test('TiersManagerScreen: useScreenDrawer pushes on closed->open, replaces on card switch or close', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({
      docs: {
        state: {
          tiers: {
            coder: { model: 'faux/workhorse', description: 'Daily coding workhorse' },
            architect: { model: 'faux/flagship', description: 'Architecture and reviews' },
          },
          templates: {},
        },
      },
    })
    let params: Record<string, string> = {}
    const paramCalls: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }> = []
    const screenEl = () =>
      e(
        PluginClientContext.Provider,
        { value: ctx },
        e(TiersManagerScreen, {
          pluginId: 'builtin:tiers',
          screenId: 'main',
          isSplit: false,
          inlineDrawer: true,
          params,
          setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => {
            paramCalls.push({ patch, options })
            const next = { ...params }
            for (const [k, v] of Object.entries(patch)) {
              if (v === undefined) delete next[k]
              else next[k] = v
            }
            params = next
          },
        }),
      )

    await withHost(screenEl(), async (host, rerender) => {
      await actClick(host.querySelector<HTMLButtonElement>('[data-tier-id="coder"] .helmx-list-row-trigger')!)
      assert.deepEqual(paramCalls.at(-1), { patch: { edit: 'coder', create: undefined }, options: { push: true } })
      await rerender(screenEl())
      assert.ok(host.querySelector('.tiers-drawer') !== null)

      await actClick(host.querySelector<HTMLButtonElement>('[data-tier-id="architect"] .helmx-list-row-trigger')!)
      assert.deepEqual(paramCalls.at(-1), { patch: { edit: 'architect', create: undefined }, options: undefined })
      await rerender(screenEl())

      await actClick(document.body.querySelector<HTMLButtonElement>('.primary-drawer-content button[aria-label="Close"]')!)
      assert.deepEqual(paramCalls.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
      await rerender(screenEl())
      assert.ok(host.querySelector('.tiers-drawer') === null)

      await actClick(buttonByText(host, 'Add tier')!)
      assert.deepEqual(paramCalls.at(-1), { patch: { edit: undefined, create: '1' }, options: { push: true } })
    })
  })
})
