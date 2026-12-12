/**
 * `builtin:tiers` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件):
 * - `useTiersManagerModel`: loading、模型目录合成、URL/本地 tab、搜索、抽屉路由与草稿校验保存、模板操作；
 * - `TiersRoster` / `TierTemplatesRoster`: 起步预设、筛选空态、状态灯位、行回调与 busy 禁用；
 * - 模块导出契约（Fast Refresh）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { HostModelsSlice, PluginClientContext as PluginClientContextType } from '@helmx/protocol/browser'
import { PluginClientContext } from '@helmx/plugin-client'
import type { TiersManagerModel } from '../../plugins/src/tiers/client/useTiersManagerModel.ts'
import type { StarterTierPreset, TierItemView, TierTemplateView } from '../../plugins/src/tiers/client/models.ts'
import {
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
  setBuiltinClientStub,
} from './helpers/builtin-clients.js'
import {
  actClick,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  queryByText,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { makeSpyHost } from './helpers/fixtures.js'

const e = React.createElement
ensureHappyDom()

interface Scope {
  readonly params: Record<string, string>
  readonly patches: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }>
  readonly setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => void
}

interface LoadedModules {
  useTiersManagerModel: (props: Record<string, unknown>) => TiersManagerModel
  TiersRoster: (p: Record<string, unknown>) => React.ReactElement
  TierTemplatesRoster: (p: Record<string, unknown>) => React.ReactElement
}

let loaded: LoadedModules

const TEST_MODELS = [
  {
    id: 'faux/fast',
    provider: 'faux',
    modelId: 'fast',
    available: true,
    thinkingLevels: ['off', 'low', 'high'],
    disabled: true,
  },
  {
    id: 'faux/workhorse',
    provider: 'faux',
    modelId: 'workhorse',
    available: true,
    thinkingLevels: ['off', 'medium', 'high'],
  },
]
const HOST_MODELS = { models: TEST_MODELS } as unknown as HostModelsSlice

const STATE_DOC = {
  tiers: {
    coder: { model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily coding workhorse' },
    broken: { model: 'faux/missing', description: 'Points at a missing model' },
    muted: { model: 'faux/fast', description: 'Target disabled' },
  },
  activeTemplate: 'daily',
  templates: {
    daily: {
      id: 'daily',
      name: 'Daily',
      description: 'Weekday setup',
      tiers: { coder: { model: 'faux/workhorse', thinkingLevel: 'high' } },
      updatedAt: 1_700_000_000_000,
    },
  },
}

const makeSpyCtx = (failAction?: string) =>
  makeSpyHost({
    pluginId: 'builtin:tiers',
    theme: 'dark',
    callAction: async (actionId) => {
      if (failAction === actionId) throw new Error('kernel rejected')
      return {}
    },
  })

function makeScope(initial: Record<string, string> = {}): Scope {
  let params = { ...initial }
  const patches: Scope['patches'] = []
  return {
    get params() {
      return { ...params }
    },
    patches,
    setParams: (patch, options) => {
      patches.push({ patch, options })
      const next = { ...params }
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete next[k]
        else next[k] = v
      }
      params = next
    },
  }
}

async function mountModel(ctx: PluginClientContextType, initialParams: Record<string, string> = {}, hosted = true) {
  const scope = makeScope(initialParams)
  let latest!: TiersManagerModel
  function Probe({ scope: s }: { scope: Scope }): null {
    latest = loaded.useTiersManagerModel({
      screenId: 'main',
      params: s.params,
      ...(hosted ? { setParams: s.setParams } : {}),
    })
    return null
  }
  const tree = () => e(PluginClientContext.Provider, { value: ctx }, e(Probe, { scope }))
  const mounted = await mountDomRoot(tree())
  await flushMacrotask(0)
  return {
    get model() {
      return latest
    },
    scope,
    rerender: async () => {
      await mounted.rerender(tree())
      await flushMacrotask(0)
    },
    unmount: mounted.unmount,
  }
}

const withElement = <T,>(
  ctx: PluginClientContextType,
  element: React.ReactElement,
  fn: (host: HTMLElement) => T | Promise<T>,
) =>
  withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, element), async ({ host }) => {
    await flushMacrotask(0)
    return fn(host)
  })

const click = async (el: Element | null | undefined) => {
  await actClick(el)
  await flushMacrotask(0)
}

const runAndFlush = async (fn: () => void | Promise<void>) => {
  await act(async () => {
    await fn()
  })
  await flushMacrotask(0)
}

const useDocs = () => setBuiltinClientStub({ docs: { state: STATE_DOC }, hostModels: HOST_MODELS })

describe('tiers-manager-model', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [modelMod, listMod] = await Promise.all([
      importBuiltinClientModule('builtin:tiers', 'useTiersManagerModel.ts'),
      importBuiltinClientModule('builtin:tiers', 'list.tsx'),
    ])
    assert.deepEqual(Object.keys(modelMod).filter((k) => k !== '__helmxClientCss').sort(), ['useTiersManagerModel'])
    assert.deepEqual(
      Object.keys(listMod).filter((k) => k !== '__helmxClientCss').sort(),
      ['TierTemplatesRoster', 'TiersRoster'],
    )
    loaded = {
      useTiersManagerModel: modelMod['useTiersManagerModel'] as LoadedModules['useTiersManagerModel'],
      TiersRoster: listMod['TiersRoster'] as LoadedModules['TiersRoster'],
      TierTemplatesRoster: listMod['TierTemplatesRoster'] as LoadedModules['TierTemplatesRoster'],
    }
  })

  test('model: loading gate, tier synthesis, URL-backed tab and local fallback, search filtering', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostModels: undefined })
    const loading = await mountModel(ctx)
    try {
      assert.equal(loading.model.loading, true)
      assert.equal(loading.model.hostModels, undefined)
    } finally {
      loading.unmount()
    }

    useDocs()
    const mounted = await mountModel(ctx, { tab: 'templates' })
    try {
      const m = mounted.model
      assert.equal(m.loading, false)
      assert.equal(m.activeTab, 'templates')
      assert.deepEqual(
        m.tierItems.map((item) => [item.id, item.status]),
        [
          ['coder', 'available'],
          ['broken', 'unavailable'],
          ['muted', 'disabled'],
        ],
      )
      assert.deepEqual([...m.existingIds].sort(), ['broken', 'coder', 'muted'])
      assert.deepEqual(m.parsed.templates.map((tpl) => tpl.id), ['daily'])
      assert.equal(m.parsed.activeTemplate, 'daily')
      assert.equal(m.starterPresets.length, 5)
      assert.ok(m.pickerCopy !== undefined && typeof m.pickerCopy === 'object')

      act(() => m.setActiveTab('tiers'))
      assert.deepEqual(mounted.scope.patches.at(-1)?.patch, { tab: undefined })
      await mounted.rerender()
      assert.equal(mounted.model.activeTab, 'tiers')
      act(() => mounted.model.setActiveTab('templates'))
      assert.deepEqual(mounted.scope.patches.at(-1)?.patch, { tab: 'templates' })
      await mounted.rerender()
      assert.equal(mounted.model.activeTab, 'templates')

      act(() => m.setQuery('workhorse'))
      assert.deepEqual(mounted.model.filteredItems.map((item) => item.id), ['coder'])
      act(() => m.setQuery('tier/muted'))
      assert.deepEqual(mounted.model.filteredItems.map((item) => item.id), ['muted'])
      act(() => m.setQuery('nothing-here'))
      assert.equal(mounted.model.filteredItems.length, 0)
      assert.equal(ctx.actionCalls.length, 0)
    } finally {
      mounted.unmount()
    }

    const local = await mountModel(ctx, {}, false)
    try {
      assert.equal(local.model.activeTab, 'tiers')
      act(() => local.model.setActiveTab('templates'))
      assert.deepEqual(local.scope.patches, [])
      await local.rerender()
      assert.equal(local.model.activeTab, 'templates')
    } finally {
      local.unmount()
    }
  })

  test('model: create drawer seeds starter presets, validation-gated saveTier & preset apply', async () => {
    const ctx = makeSpyCtx()
    useDocs()
    const mounted = await mountModel(ctx)
    try {
      let m = mounted.model
      assert.equal(m.drawerOpen, false)
      assert.equal(m.dirty, false)
      assert.equal(m.formError, null)

      const coderPreset = m.starterPresets.find((p) => p.id === 'coder')!
      act(() => m.openCreateDrawer(coderPreset))
      assert.deepEqual(mounted.scope.patches.at(-1), {
        patch: { edit: undefined, create: '1' },
        options: { push: true },
      })
      assert.equal(mounted.model.draft.id, 'coder')
      await mounted.rerender()
      m = mounted.model
      assert.equal(m.creating, true)
      assert.equal(m.drawerOpen, true)
      assert.equal(m.selectedStarterId, 'coder')
      assert.equal(m.editingItem, undefined)
      assert.equal(m.dirty, true)
      assert.equal(m.draft.suggestedThinkingLevel, coderPreset.suggestedThinkingLevel)

      await runAndFlush(() => m.saveTier())
      assert.equal(ctx.actionCalls.length, 0)
      assert.match(mounted.model.formError ?? '', /already exists/)

      act(() => m.patchDraft({ id: 'scout' }))
      await runAndFlush(() => mounted.model.saveTier())
      assert.equal(ctx.actionCalls.length, 0)
      assert.match(mounted.model.formError ?? '', /must bind a concrete target model/)

      act(() => mounted.model.patchDraft({ model: 'faux/workhorse', thinkingLevel: '' }))
      await runAndFlush(() => mounted.model.saveTier())
      assert.deepEqual(ctx.actionCalls, [
        { actionId: 'set', input: { id: 'scout', model: 'faux/workhorse', description: coderPreset.description } },
      ])
      assert.deepEqual(ctx.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [
        ['Saved tier "tier/scout" and synced to kernel.', 'info'],
      ])
      assert.equal(mounted.model.formError, null)
      assert.deepEqual(mounted.scope.patches.at(-1)?.patch, { tab: undefined, edit: undefined, create: undefined })
      await mounted.rerender()
      assert.equal(mounted.model.drawerOpen, false)
      assert.equal(mounted.model.selectedStarterId, undefined)
    } finally {
      mounted.unmount()
    }

    const create = await mountModel(ctx, { create: '1' })
    try {
      const m = create.model
      assert.equal(m.creating, true)
      assert.deepEqual(m.draft, { id: '', model: '', thinkingLevel: '', suggestedThinkingLevel: '', description: '' })
      const architect = m.starterPresets.find((p) => p.id === 'architect')!
      act(() => m.applyPreset(architect))
      assert.deepEqual(create.model.draft, {
        id: 'architect',
        model: '',
        thinkingLevel: '',
        suggestedThinkingLevel: architect.suggestedThinkingLevel,
        description: architect.description,
      })
      act(() => m.closeDrawer())
      assert.deepEqual(create.scope.patches.at(-1)?.patch, { edit: undefined, create: undefined })
    } finally {
      create.unmount()
    }
  })

  test('model: edit drawer hydration, dirty-gated save, remove closes drawer, closing clears staged state', async () => {
    const ctx = makeSpyCtx()
    useDocs()
    const mounted = await mountModel(ctx, { edit: 'coder' })
    try {
      const m = mounted.model
      assert.equal(m.creating, false)
      assert.equal(m.editingId, 'coder')
      assert.equal(m.editingItem?.status, 'available')
      assert.deepEqual(m.draft, {
        id: 'coder',
        model: 'faux/workhorse',
        thinkingLevel: 'high',
        suggestedThinkingLevel: '',
        description: 'Daily coding workhorse',
      })
      assert.equal(m.dirty, false)
      assert.equal(m.formError, null)

      act(() => m.patchDraft({ description: 'Daily coding' }))
      assert.equal(mounted.model.dirty, true)
      await runAndFlush(() => mounted.model.saveTier())
      assert.deepEqual(ctx.actionCalls, [
        {
          actionId: 'set',
          input: { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily coding' },
        },
      ])
      assert.deepEqual(mounted.scope.patches.at(-1)?.patch, { edit: undefined, create: undefined })
      await mounted.rerender()
      assert.equal(mounted.model.drawerOpen, false)
    } finally {
      mounted.unmount()
    }

    const openDelete = await mountModel(ctx, { edit: 'coder' })
    try {
      const target = openDelete.model.editingItem!
      act(() => openDelete.model.requestDeleteTier(target))
      assert.equal(openDelete.model.pendingDeleteTier?.id, 'coder')
      await runAndFlush(() => openDelete.model.confirmDeleteTier())
      assert.equal(openDelete.model.pendingDeleteTier, null)
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'remove', input: { id: 'coder' } })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Deleted tier "tier/coder".')
      assert.deepEqual(openDelete.scope.patches.at(-1)?.patch, { edit: undefined, create: undefined })
    } finally {
      openDelete.unmount()
    }

    const stale = await mountModel(ctx, { create: '1' })
    try {
      await runAndFlush(() => stale.model.saveTier())
      assert.notEqual(stale.model.formError, null)
      const broken = stale.model.tierItems.find((item) => item.id === 'broken')!
      act(() => stale.model.requestDeleteTier(broken))
      assert.equal(stale.model.pendingDeleteTier?.id, 'broken')
      act(() => stale.scope.setParams({ create: undefined }))
      await stale.rerender()
      assert.equal(stale.model.drawerOpen, false)
      assert.equal(stale.model.pendingDeleteTier, null)
      assert.equal(stale.model.formError, null)
    } finally {
      stale.unmount()
    }
  })

  test('model: template save / apply / delete and tier delete; failures land in error slot without notice', async () => {
    const ctx = makeSpyCtx('save_template')
    useDocs()
    const mounted = await mountModel(ctx)
    try {
      const m = mounted.model
      const tpl = m.parsed.templates[0]!
      const broken = m.tierItems.find((item) => item.id === 'broken')!
      assert.equal(m.saveTemplateOpen, false)
      assert.equal(m.templateSaveError, null)

      await runAndFlush(() => m.applyTemplate(tpl))
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'apply_template', input: { id: 'daily' } })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Applied template "Daily".')

      act(() => m.openSaveTemplate())
      assert.equal(mounted.model.saveTemplateOpen, true)
      await runAndFlush(() => mounted.model.saveTemplate({ id: 'weekly', name: 'Weekly' }))
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'save_template', input: { id: 'weekly', name: 'Weekly' } })
      assert.equal(mounted.model.saveTemplateOpen, true)
      assert.equal(mounted.model.templateSaveError, 'Operation failed: kernel rejected')
      assert.equal(ctx.notifyCalls.length, 1)
      act(() => mounted.model.closeSaveTemplate())
      assert.equal(mounted.model.saveTemplateOpen, false)

      act(() => m.requestDeleteTier(broken))
      await runAndFlush(() => mounted.model.confirmDeleteTier())
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'remove', input: { id: 'broken' } })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Deleted tier "tier/broken".')
      assert.deepEqual(mounted.scope.patches, [])

      act(() => m.requestDeleteTemplate(tpl))
      assert.equal(mounted.model.pendingDeleteTemplate?.id, 'daily')
      await runAndFlush(() => mounted.model.confirmDeleteTemplate())
      assert.equal(mounted.model.pendingDeleteTemplate, null)
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'delete_template', input: { id: 'daily' } })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Deleted template "Daily".')
    } finally {
      mounted.unmount()
    }

    const ok = makeSpyCtx()
    const okMount = await mountModel(ok)
    try {
      act(() => okMount.model.openSaveTemplate())
      await runAndFlush(() => okMount.model.saveTemplate({ id: 'weekly', name: 'Weekly', description: 'd' }))
      assert.deepEqual(
        ok.actionCalls,
        [{ actionId: 'save_template', input: { id: 'weekly', name: 'Weekly', description: 'd' } }],
      )
      assert.deepEqual(ok.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [['Saved template "Weekly".', 'info']])
      assert.equal(okMount.model.saveTemplateOpen, false)
      assert.equal(okMount.model.templateSaveError, null)
    } finally {
      okMount.unmount()
    }
  })

  test('TiersRoster: starter empty state, filter-empty, tier rows and callbacks with busy gating', async () => {
    const ctx = makeSpyCtx()
    useDocs()
    const source = await mountModel(ctx)
    const { starterPresets, tierItems, filteredItems, hostModels } = source.model
    source.unmount()
    assert.equal(tierItems.length, 3)

    const baseProps = (overrides: Record<string, unknown> = {}) => ({
      items: [] as TierItemView[],
      hasItems: false,
      hostModels,
      starterPresets,
      selectedStarterId: undefined,
      editingId: undefined,
      busy: false,
      pendingKey: undefined,
      onCreate: () => assert.fail('unexpected create'),
      onEdit: () => assert.fail('unexpected edit'),
      onRequestDelete: () => assert.fail('unexpected delete'),
      onResetQuery: () => assert.fail('unexpected reset'),
      ...overrides,
    })

    const creates: Array<StarterTierPreset | undefined> = []
    await withElement(
      ctx,
      e(
        loaded.TiersRoster,
        baseProps({ selectedStarterId: 'coder', onCreate: (p?: StarterTierPreset) => creates.push(p) }),
      ),
      async (host) => {
        assert.match(host.textContent ?? '', /No model tiers yet/)
        const starters = [...host.querySelectorAll<HTMLElement>('[data-starter-tier]')]
        assert.deepEqual(
          starters.map((r) => r.getAttribute('data-starter-tier')),
          ['scout', 'coder', 'senior', 'architect', 'reviewer'],
        )
        assert.ok(host.querySelector('[data-starter-tier="coder"].is-selected') !== null)
        await click(buttonByText(host, /^Add tier$/))
        assert.deepEqual([...creates], [undefined])
        await click(starters[1]!.querySelector('.tiers-starter-cta'))
        assert.equal(creates.at(-1)?.id, 'coder')
        await click(starters[3]!.querySelector('.helmx-list-row-trigger'))
        assert.equal(creates.at(-1)?.id, 'architect')
      },
    )

    let resets = 0
    await withElement(
      ctx,
      e(loaded.TiersRoster, baseProps({ hasItems: true, onResetQuery: () => { resets += 1 } })),
      async (host) => {
        assert.match(host.textContent ?? '', /No matching tiers/)
        assert.equal(host.querySelectorAll('[data-starter-tier]').length, 0)
        await click(buttonByText(host, /^Reset filters$/))
        assert.equal(resets, 1)
      },
    )

    const deletes: string[] = []
    const edits: string[] = []
    await withElement(
      ctx,
      e(
        loaded.TiersRoster,
        baseProps({
          items: filteredItems,
          hasItems: true,
          selectedStarterId: 'coder',
          editingId: 'coder',
          onEdit: (id: string) => edits.push(id),
          onRequestDelete: (item: TierItemView) => deletes.push(item.id),
        }),
      ),
      async (host) => {
        assert.equal(host.querySelectorAll('[data-tier-id]').length, 3)
        assert.equal(host.querySelectorAll('[data-starter-tier]').length, 0)
        assert.ok(host.querySelector('[data-tier-id="coder"].is-selected') !== null)
        assert.deepEqual(
          [...host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone')),
          ['done', 'aborted', 'blocked'],
        )
        assert.match(host.textContent ?? '', /Daily coding workhorse/)
        assert.match(host.querySelector('[data-tier-id="coder"]')?.textContent ?? '', /workhorse· high/)
        assert.match(host.querySelector('[data-tier-id="broken"]')?.textContent ?? '', /Unavailable/)
        assert.match(host.querySelector('[data-tier-id="muted"]')?.textContent ?? '', /Model disabled/)

        const deleteButtons = host.querySelectorAll<HTMLButtonElement>('button.tiers-row-delete-btn')
        assert.equal(deleteButtons.length, 3)
        await click(deleteButtons[1])
        assert.deepEqual(deletes, ['broken'])
        const triggers = host.querySelectorAll<HTMLElement>('.helmx-list-row-trigger')
        assert.equal(triggers.length, 3)
        await click(triggers[2])
        assert.deepEqual(edits, ['muted'])
      },
    )

    await withElement(
      ctx,
      e(
        loaded.TiersRoster,
        baseProps({ items: filteredItems, hasItems: true, busy: true, pendingKey: 'remove:coder' }),
      ),
      (host) => {
        for (const control of host.querySelectorAll<HTMLButtonElement>('button.tiers-row-delete-btn')) {
          assert.equal(control.disabled, true)
        }
      },
    )
  })

  test('TierTemplatesRoster: empty state CTA, Active badge + tier chips, apply/delete with busy gating', async () => {
    const ctx = makeSpyCtx()
    useDocs()
    const source = await mountModel(ctx)
    const templates = source.model.parsed.templates
    source.unmount()
    assert.equal(templates.length, 1)

    const baseProps = (overrides: Record<string, unknown> = {}) => ({
      templates: [] as TierTemplateView[],
      activeTemplate: undefined,
      hasItems: false,
      busy: false,
      pendingKey: undefined,
      onApply: () => assert.fail('unexpected apply'),
      onRequestDelete: () => assert.fail('unexpected delete'),
      onSaveTemplate: () => assert.fail('unexpected save'),
      ...overrides,
    })

    let saves = 0
    await withElement(
      ctx,
      e(loaded.TierTemplatesRoster, baseProps({ onSaveTemplate: () => { saves += 1 } })),
      (host) => {
        assert.match(host.textContent ?? '', /No templates yet/)
        assert.equal(queryByText(host, /^Save template$/, 'button'), null)
      },
    )

    await withElement(
      ctx,
      e(loaded.TierTemplatesRoster, baseProps({ hasItems: true, onSaveTemplate: () => { saves += 1 } })),
      async (host) => {
        await click(buttonByText(host, /^Save template$/))
        assert.equal(saves, 1)
      },
    )

    const applies: string[] = []
    const deletes: string[] = []
    await withElement(
      ctx,
      e(
        loaded.TierTemplatesRoster,
        baseProps({
          templates,
          activeTemplate: 'daily',
          hasItems: true,
          onApply: (tpl: TierTemplateView) => applies.push(tpl.id),
          onRequestDelete: (tpl: TierTemplateView) => deletes.push(tpl.id),
        }),
      ),
      async (host) => {
        const row = host.querySelector('[data-template-id="daily"]')!
        assert.match(row.textContent ?? '', /Active/)
        assert.match(row.textContent ?? '', /tier\/coder → workhorse · high/)
        assert.match(row.textContent ?? '', /Weekday setup/)
        await click(buttonByText(row, /^Apply$/))
        assert.deepEqual(applies, ['daily'])
        await click(buttonByText(row, /^Delete$/))
        assert.deepEqual(deletes, ['daily'])
        assert.ok(host.querySelector('[data-template-id="daily"].helmx-list-row-interactive') === null)
      },
    )

    await withElement(
      ctx,
      e(
        loaded.TierTemplatesRoster,
        baseProps({ templates, hasItems: true, busy: true, pendingKey: 'apply-tpl:daily' }),
      ),
      (host) => {
        const row = host.querySelector('[data-template-id="daily"]')!
        assert.equal(buttonByText(row, /^Apply$/).disabled, true)
        assert.equal(buttonByText(row, /^Delete$/).disabled, true)
      },
    )
  })
})
