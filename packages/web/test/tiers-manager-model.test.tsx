/**
 * `builtin:tiers` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件):
 * - `useTiersManagerModel`（Probe 挂载）：state doc 解析与宿主模型目录合成（available / disabled /
 *   unavailable）、`params.tab` 标签路由（宿主参数与无宿主本地回退）、搜索过滤、`useScreenDrawer`
 *   路由与草稿水合（空草稿 / 起步预设 / 已有档位）、patch → dirty、校验门控保存（缺模型 / ID 重复）、
 *   set / remove / save_template / apply_template / delete_template 动作与通知、动作失败显式落错、
 *   抽屉关闭清理预设 / 表单错误 / 待删确认；
 * - `TiersRoster` / `TierTemplatesRoster`（隔离挂载）：空态起步列表（选中 / 绑定 / 新增）、筛选空态、
 *   档位行状态灯位与模型展示、行删除 / 选中回调、模板行 Active 徽标与套用 / 删除、busy 禁用；
 * - 模块导出契约：list 仅导出 PascalCase 组件，model 仅导出 hook（Fast Refresh）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { before, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type {
  HostModelsSlice,
  PluginClientContext as PluginClientContextType,
} from '@helmx/protocol/browser'
import { resolveLocalizedText } from '@helmx/ui'
import { PluginClientContext } from '@helmx/plugin-client'
import type { TiersManagerModel } from '../../plugins/src/tiers/client/useTiersManagerModel.ts'
import type { StarterTierPreset, TierItemView, TierTemplateView } from '../../plugins/src/tiers/client/models.ts'
import {
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
  setBuiltinClientStub,
} from './helpers/builtin-clients.js'
import { flushMacrotask } from './helpers/dom-harness.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const TIMEOUT = { timeout: 60_000 } as const

interface Scope {
  readonly params: Record<string, string>
  readonly patches: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }>
  readonly setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => void
}

interface SpyCtx extends PluginClientContextType {
  actionCalls: Array<{ actionId: string; input: unknown }>
  notifications: Array<{ message: string; tone: string }>
}

interface LoadedModules {
  useTiersManagerModel: (props: Record<string, unknown>) => TiersManagerModel
  TiersRoster: (p: Record<string, unknown>) => React.ReactElement
  TierTemplatesRoster: (p: Record<string, unknown>) => React.ReactElement
}

let loaded: LoadedModules

const TEST_MODELS = [
  { id: 'faux/fast', provider: 'faux', modelId: 'fast', available: true, thinkingLevels: ['off', 'low', 'high'], disabled: true },
  { id: 'faux/workhorse', provider: 'faux', modelId: 'workhorse', available: true, thinkingLevels: ['off', 'medium', 'high'] },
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
    daily: { id: 'daily', name: 'Daily', description: 'Weekday setup', tiers: { coder: { model: 'faux/workhorse', thinkingLevel: 'high' } }, updatedAt: 1_700_000_000_000 },
  },
}

function makeSpyCtx(options: { failAction?: string } = {}): SpyCtx {
  const actionCalls: Array<{ actionId: string; input: unknown }> = []
  const notifications: Array<{ message: string; tone: string }> = []
  const base: PluginClientContextType = {
    pluginId: 'builtin:tiers',
    callAction: async (actionId, input) => {
      actionCalls.push({ actionId, input })
      if (options.failAction === actionId) throw new Error('kernel rejected')
      return {}
    },
    fetchRoute: async () => {
      throw new Error('fetchRoute not used')
    },
    submitInput: async () => {},
    openScreen: () => {},
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: (message, tone = 'info') => {
      notifications.push({ message, tone })
    },
    getPluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    theme: 'dark',
    locale: 'en',
    translate: (text) => resolveLocalizedText(text, 'en'),
  }
  return Object.assign(base, { actionCalls, notifications })
}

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

interface MountedModel {
  readonly model: TiersManagerModel
  readonly scope: Scope
  rerender: () => Promise<void>
  unmount: () => void
}

async function mountModel(ctx: PluginClientContextType, initialParams: Record<string, string> = {}, hosted = true): Promise<MountedModel> {
  const scope = makeScope(initialParams)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let latest!: TiersManagerModel
  function Probe({ scope }: { scope: Scope }): null {
    latest = loaded.useTiersManagerModel({
      screenId: 'main',
      params: scope.params,
      ...(hosted ? { setParams: scope.setParams } : {}),
    })
    return null
  }
  const render = async (): Promise<void> => {
    await act(async () => {
      root.render(e(PluginClientContext.Provider, { value: ctx }, e(Probe, { scope })))
    })
    await act(async () => {
      await flushMacrotask(0)
    })
  }
  await render()
  return {
    get model(): TiersManagerModel {
      return latest
    },
    scope,
    rerender: render,
    unmount: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

async function mountElement(ctx: PluginClientContextType, element: React.ReactElement): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(e(PluginClientContext.Provider, { value: ctx }, element))
  })
  await act(async () => {
    await flushMacrotask(0)
  })
  return {
    host,
    unmount: () => {
      act(() => root.unmount())
      host.remove()
    },
  }
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click()
    await flushMacrotask(0)
  })
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text)
  assert.ok(found !== undefined, `应存在文案为「${text}」的按钮`)
  return found
}

function useDocs(): void {
  setBuiltinClientStub({ docs: { state: STATE_DOC }, hostModels: HOST_MODELS })
}

describe('tiers-manager-model', () => {
  before(async () => {
    mountSharedPluginNamespaces()
    const [modelMod, listMod] = await Promise.all([
      importBuiltinClientModule('builtin:tiers', 'useTiersManagerModel.ts'),
      importBuiltinClientModule('builtin:tiers', 'list.tsx'),
    ])
    assert.deepEqual(Object.keys(modelMod).filter((k) => k !== '__helmxClientCss').sort(), ['useTiersManagerModel'])
    assert.deepEqual(Object.keys(listMod).filter((k) => k !== '__helmxClientCss').sort(), ['TierTemplatesRoster', 'TiersRoster'])
    loaded = {
      useTiersManagerModel: modelMod['useTiersManagerModel'] as LoadedModules['useTiersManagerModel'],
      TiersRoster: listMod['TiersRoster'] as LoadedModules['TiersRoster'],
      TierTemplatesRoster: listMod['TierTemplatesRoster'] as LoadedModules['TierTemplatesRoster'],
    }
  }, TIMEOUT)

  test('model: loading gate, tier synthesis against the host catalog, URL-backed tab (host) and local fallback, search filtering', TIMEOUT, async () => {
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
      assert.equal(m.activeTab, 'templates', 'deep-linked tab honored on mount')
      assert.deepEqual(m.tierItems.map((item) => [item.id, item.status]), [
        ['coder', 'available'],
        ['broken', 'unavailable'],
        ['muted', 'disabled'],
      ])
      assert.deepEqual([...m.existingIds].sort(), ['broken', 'coder', 'muted'])
      assert.deepEqual(m.parsed.templates.map((tpl) => tpl.id), ['daily'])
      assert.equal(m.parsed.activeTemplate, 'daily')
      assert.equal(m.starterPresets.length, 5)
      assert.ok(m.pickerCopy !== undefined && typeof m.pickerCopy === 'object')

      // Tab round-trip through params.tab (tiers clears the param).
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

    // Without host params (Partial<ScreenProps>) the tab falls back to local state: no URL patches.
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

  test('model: create drawer seeds starter presets, saveTier is validation-gated (model required / duplicate id) then sets and closes with { tab: undefined }', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    useDocs()
    const mounted = await mountModel(ctx)
    const settle = async (run: () => void | Promise<void>): Promise<void> => {
      await act(async () => {
        await run()
        await flushMacrotask(0)
      })
    }
    try {
      let m = mounted.model
      assert.equal(m.drawerOpen, false)
      assert.equal(m.dirty, false, 'closed drawer is never dirty')
      assert.equal(m.formError, null)

      const coderPreset = m.starterPresets.find((p) => p.id === 'coder')
      assert.ok(coderPreset !== undefined)
      act(() => m.openCreateDrawer(coderPreset))
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { edit: undefined, create: '1' }, options: { push: true } })
      assert.equal(mounted.model.draft.id, 'coder', 'draft is seeded from the starter preset before the URL settles')
      await mounted.rerender()
      m = mounted.model
      assert.equal(m.creating, true)
      assert.equal(m.drawerOpen, true)
      assert.equal(m.selectedStarterId, 'coder')
      assert.equal(m.editingItem, undefined)
      assert.equal(m.dirty, true, 'create mode is always dirty')
      assert.equal(m.draft.suggestedThinkingLevel, coderPreset.suggestedThinkingLevel)

      // duplicate_id: the starter preset id already exists (checked before the model binding)
      await settle(() => m.saveTier())
      assert.equal(ctx.actionCalls.length, 0)
      assert.match(mounted.model.formError ?? '', /already exists/)

      // model_required: a free id without a bound model
      act(() => m.patchDraft({ id: 'scout' }))
      await settle(() => mounted.model.saveTier())
      assert.equal(ctx.actionCalls.length, 0)
      assert.match(mounted.model.formError ?? '', /must bind a concrete target model/)

      // valid create
      act(() => mounted.model.patchDraft({ model: 'faux/workhorse', thinkingLevel: '' }))
      await settle(() => mounted.model.saveTier())
      assert.deepEqual([...ctx.actionCalls], [
        { actionId: 'set', input: { id: 'scout', model: 'faux/workhorse', description: coderPreset.description } },
      ])
      assert.deepEqual([...ctx.notifications], [{ message: 'Saved tier "tier/scout" and synced to kernel.', tone: 'info' }])
      assert.equal(mounted.model.formError, null)
      assert.deepEqual(mounted.scope.patches.at(-1)?.patch, { tab: undefined, edit: undefined, create: undefined })
      await mounted.rerender()
      assert.equal(mounted.model.drawerOpen, false)
      assert.equal(mounted.model.selectedStarterId, undefined, 'closing drops the pending preset')
    } finally {
      mounted.unmount()
    }

    // Deep-linked create drawer hydrates an empty draft; applying a preset patches id / suggestion / description.
    const create = await mountModel(ctx, { create: '1' })
    try {
      const m = create.model
      assert.equal(m.creating, true)
      assert.deepEqual(m.draft, { id: '', model: '', thinkingLevel: '', suggestedThinkingLevel: '', description: '' })
      const architect = m.starterPresets.find((p) => p.id === 'architect')
      assert.ok(architect !== undefined)
      act(() => m.applyPreset(architect))
      assert.deepEqual(create.model.draft, { id: 'architect', model: '', thinkingLevel: '', suggestedThinkingLevel: architect.suggestedThinkingLevel, description: architect.description })
      act(() => m.closeDrawer())
      assert.deepEqual(create.scope.patches.at(-1)?.patch, { edit: undefined, create: undefined })
    } finally {
      create.unmount()
    }
  })

  test('model: edit drawer hydrates from the saved spec, dirty gates the update payload, remove closes the open drawer, and closing clears staged state', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    useDocs()
    const mounted = await mountModel(ctx, { edit: 'coder' })
    const settle = async (run: () => void | Promise<void>): Promise<void> => {
      await act(async () => {
        await run()
        await flushMacrotask(0)
      })
    }
    try {
      let m = mounted.model
      assert.equal(m.creating, false)
      assert.equal(m.editingId, 'coder')
      assert.equal(m.editingItem?.status, 'available')
      assert.deepEqual(m.draft, { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', suggestedThinkingLevel: '', description: 'Daily coding workhorse' })
      assert.equal(m.dirty, false, 'pristine edit draft is not dirty')
      assert.equal(m.formError, null)

      act(() => m.patchDraft({ description: 'Daily coding' }))
      m = mounted.model
      assert.equal(m.dirty, true)
      await settle(() => m.saveTier())
      assert.deepEqual([...ctx.actionCalls], [
        { actionId: 'set', input: { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily coding' } },
      ])
      assert.deepEqual(mounted.scope.patches.at(-1)?.patch, { edit: undefined, create: undefined })
      await mounted.rerender()
      assert.equal(mounted.model.drawerOpen, false, 'successful update closes the drawer')
    } finally {
      mounted.unmount()
    }

    // Deleting the tier open in the drawer closes it; the staged confirmation is consumed.
    const openDelete = await mountModel(ctx, { edit: 'coder' })
    try {
      const target = openDelete.model.editingItem
      assert.ok(target !== undefined)
      act(() => openDelete.model.requestDeleteTier(target))
      assert.equal(openDelete.model.pendingDeleteTier?.id, 'coder')
      await settle(() => openDelete.model.confirmDeleteTier())
      assert.equal(openDelete.model.pendingDeleteTier, null)
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'remove', input: { id: 'coder' } })
      assert.equal(ctx.notifications.at(-1)?.message, 'Deleted tier "tier/coder".')
      assert.deepEqual(openDelete.scope.patches.at(-1)?.patch, { edit: undefined, create: undefined })
    } finally {
      openDelete.unmount()
    }

    // Closing the drawer from outside drops a staged delete and the form error.
    const stale = await mountModel(ctx, { create: '1' })
    try {
      await settle(() => stale.model.saveTier())
      assert.notEqual(stale.model.formError, null)
      const broken = stale.model.tierItems.find((item) => item.id === 'broken')
      assert.ok(broken !== undefined)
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

  test('model: template save / apply / delete and tier delete run real actions; failures land in the matching error slot without notices', TIMEOUT, async () => {
    const ctx = makeSpyCtx({ failAction: 'save_template' })
    useDocs()
    const mounted = await mountModel(ctx)
    const settle = async (run: () => void | Promise<void>): Promise<void> => {
      await act(async () => {
        await run()
        await flushMacrotask(0)
      })
    }
    try {
      const m = mounted.model
      const tpl = m.parsed.templates[0]!
      const broken = m.tierItems.find((item) => item.id === 'broken')!
      assert.equal(m.saveTemplateOpen, false)
      assert.equal(m.templateSaveError, null)

      await settle(() => m.applyTemplate(tpl))
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'apply_template', input: { id: 'daily' } })
      assert.equal(ctx.notifications.at(-1)?.message, 'Applied template "Daily".')

      act(() => m.openSaveTemplate())
      assert.equal(mounted.model.saveTemplateOpen, true)
      await settle(() => mounted.model.saveTemplate({ id: 'weekly', name: 'Weekly' }))
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'save_template', input: { id: 'weekly', name: 'Weekly' } })
      assert.equal(mounted.model.saveTemplateOpen, true, 'failed save keeps the dialog open')
      assert.equal(mounted.model.templateSaveError, 'Operation failed: kernel rejected')
      assert.equal(ctx.notifications.length, 1, 'no success notice on failure')
      act(() => mounted.model.closeSaveTemplate())
      assert.equal(mounted.model.saveTemplateOpen, false)

      act(() => m.requestDeleteTier(broken))
      await settle(() => mounted.model.confirmDeleteTier())
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'remove', input: { id: 'broken' } })
      assert.equal(ctx.notifications.at(-1)?.message, 'Deleted tier "tier/broken".')
      assert.deepEqual(mounted.scope.patches, [], 'deleting a tier that is not open in the drawer leaves routing untouched')

      act(() => m.requestDeleteTemplate(tpl))
      assert.equal(mounted.model.pendingDeleteTemplate?.id, 'daily')
      await settle(() => mounted.model.confirmDeleteTemplate())
      assert.equal(mounted.model.pendingDeleteTemplate, null)
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'delete_template', input: { id: 'daily' } })
      assert.equal(ctx.notifications.at(-1)?.message, 'Deleted template "Daily".')
    } finally {
      mounted.unmount()
    }

    const ok = makeSpyCtx()
    const okMount = await mountModel(ok)
    try {
      act(() => okMount.model.openSaveTemplate())
      await act(async () => {
        await okMount.model.saveTemplate({ id: 'weekly', name: 'Weekly', description: 'd' })
        await flushMacrotask(0)
      })
      assert.deepEqual(ok.actionCalls, [{ actionId: 'save_template', input: { id: 'weekly', name: 'Weekly', description: 'd' } }])
      assert.deepEqual(ok.notifications, [{ message: 'Saved template "Weekly".', tone: 'info' }])
      assert.equal(okMount.model.saveTemplateOpen, false, 'successful save closes the dialog')
      assert.equal(okMount.model.templateSaveError, null)
    } finally {
      okMount.unmount()
    }
  })

  test('TiersRoster: starter quick-start empty state, filter-empty state, tier rows (status lights / levels / badges) and callbacks with busy gating', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    useDocs()
    const source = await mountModel(ctx)
    const { starterPresets, tierItems, filteredItems, hostModels } = source.model
    source.unmount()
    assert.equal(tierItems.length, 3)

    const creates: Array<StarterTierPreset | undefined> = []
    const empty = await mountElement(ctx, e(loaded.TiersRoster, {
      items: [],
      hasItems: false,
      hostModels,
      starterPresets,
      selectedStarterId: 'coder',
      editingId: undefined,
      busy: false,
      pendingKey: undefined,
      onCreate: (preset?: StarterTierPreset) => creates.push(preset),
      onEdit: () => assert.fail('empty state'),
      onRequestDelete: () => assert.fail('empty state'),
      onResetQuery: () => assert.fail('empty state has no reset'),
    }))
    try {
      assert.match(empty.host.textContent ?? '', /No model tiers yet/)
      const starters = [...empty.host.querySelectorAll<HTMLElement>('[data-starter-tier]')]
      assert.deepEqual(starters.map((row) => row.getAttribute('data-starter-tier')), ['scout', 'coder', 'senior', 'architect', 'reviewer'])
      assert.ok(empty.host.querySelector('[data-starter-tier="coder"].is-selected') !== null, 'preset bound to the open create drawer is highlighted')
      await click(buttonByText(empty.host, 'Add tier'))
      assert.deepEqual([...creates], [undefined])
      await click(starters[1]!.querySelector('.tiers-starter-cta')!)
      assert.equal(creates.at(-1)?.id, 'coder')
      await click(starters[3]!.querySelector('.helmx-list-row-trigger')!)
      assert.equal(creates.at(-1)?.id, 'architect')
    } finally {
      empty.unmount()
    }

    let resets = 0
    const filtered = await mountElement(ctx, e(loaded.TiersRoster, {
      items: [],
      hasItems: true,
      hostModels,
      starterPresets,
      selectedStarterId: undefined,
      editingId: undefined,
      busy: false,
      pendingKey: undefined,
      onCreate: () => assert.fail('filter empty'),
      onEdit: () => assert.fail('filter empty'),
      onRequestDelete: () => assert.fail('filter empty'),
      onResetQuery: () => {
        resets += 1
      },
    }))
    try {
      assert.match(filtered.host.textContent ?? '', /No matching tiers/)
      assert.equal(filtered.host.querySelectorAll('[data-starter-tier]').length, 0)
      await click(buttonByText(filtered.host, 'Reset filters'))
      assert.equal(resets, 1)
    } finally {
      filtered.unmount()
    }

    const deletes: string[] = []
    const edits: string[] = []
    const roster = await mountElement(ctx, e(loaded.TiersRoster, {
      items: filteredItems,
      hasItems: true,
      hostModels,
      starterPresets,
      selectedStarterId: 'coder',
      editingId: 'coder',
      busy: false,
      pendingKey: undefined,
      onCreate: () => assert.fail('rows present'),
      onEdit: (id: string) => edits.push(id),
      onRequestDelete: (item: TierItemView) => deletes.push(item.id),
      onResetQuery: () => assert.fail('rows present'),
    }))
    try {
      const rows = roster.host.querySelectorAll('[data-tier-id]')
      assert.equal(rows.length, 3)
      assert.equal(roster.host.querySelectorAll('[data-starter-tier]').length, 0, 'roster view hides starter rows')
      assert.ok(roster.host.querySelector('[data-tier-id="coder"].is-selected') !== null, 'editing row is highlighted even with a starter selected')
      const lights = [...roster.host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone'))
      assert.deepEqual(lights, ['done', 'aborted', 'blocked'])
      assert.match(roster.host.textContent ?? '', /Daily coding workhorse/)
      assert.match(roster.host.querySelector('[data-tier-id="coder"]')?.textContent ?? '', /workhorse· high/)
      assert.match(roster.host.querySelector('[data-tier-id="broken"]')?.textContent ?? '', /Unavailable/)
      assert.match(roster.host.querySelector('[data-tier-id="muted"]')?.textContent ?? '', /Model disabled/)

      const deleteButtons = [...roster.host.querySelectorAll<HTMLButtonElement>('button.tiers-row-delete-btn')]
      assert.equal(deleteButtons.length, 3)
      await click(deleteButtons[1]!)
      assert.deepEqual(deletes, ['broken'])
      const triggers = roster.host.querySelectorAll<HTMLElement>('.helmx-list-row-trigger')
      assert.equal(triggers.length, 3)
      await click(triggers[2]!)
      assert.deepEqual(edits, ['muted'])
    } finally {
      roster.unmount()
    }

    const busy = await mountElement(ctx, e(loaded.TiersRoster, {
      items: filteredItems,
      hasItems: true,
      hostModels,
      starterPresets,
      selectedStarterId: undefined,
      editingId: undefined,
      busy: true,
      pendingKey: 'remove:coder',
      onCreate: () => assert.fail('busy must block create'),
      onEdit: () => assert.fail('busy must block edit'),
      onRequestDelete: () => assert.fail('busy must block delete'),
      onResetQuery: () => assert.fail('rows present'),
    }))
    try {
      for (const control of busy.host.querySelectorAll<HTMLButtonElement>('button.tiers-row-delete-btn')) {
        assert.equal(control.disabled, true)
      }
    } finally {
      busy.unmount()
    }
  })

  test('TierTemplatesRoster: empty state CTA depends on saved tiers; rows show Active badge + tier chips and wire apply / delete with busy gating', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    useDocs()
    const source = await mountModel(ctx)
    const templates = source.model.parsed.templates
    source.unmount()
    assert.equal(templates.length, 1)

    let saves = 0
    const emptyWithoutTiers = await mountElement(ctx, e(loaded.TierTemplatesRoster, {
      templates: [],
      activeTemplate: undefined,
      hasItems: false,
      busy: false,
      pendingKey: undefined,
      onApply: () => assert.fail('empty'),
      onRequestDelete: () => assert.fail('empty'),
      onSaveTemplate: () => {
        saves += 1
      },
    }))
    try {
      assert.match(emptyWithoutTiers.host.textContent ?? '', /No templates yet/)
      assert.equal(
        [...emptyWithoutTiers.host.querySelectorAll('button')].some((b) => (b.textContent ?? '').trim() === 'Save template'),
        false,
        'no tiers saved → no save-template CTA',
      )
    } finally {
      emptyWithoutTiers.unmount()
    }

    const emptyWithTiers = await mountElement(ctx, e(loaded.TierTemplatesRoster, {
      templates: [],
      activeTemplate: undefined,
      hasItems: true,
      busy: false,
      pendingKey: undefined,
      onApply: () => assert.fail('empty'),
      onRequestDelete: () => assert.fail('empty'),
      onSaveTemplate: () => {
        saves += 1
      },
    }))
    try {
      await click(buttonByText(emptyWithTiers.host, 'Save template'))
      assert.equal(saves, 1)
    } finally {
      emptyWithTiers.unmount()
    }

    const applies: string[] = []
    const deletes: string[] = []
    const roster = await mountElement(ctx, e(loaded.TierTemplatesRoster, {
      templates,
      activeTemplate: 'daily',
      hasItems: true,
      busy: false,
      pendingKey: undefined,
      onApply: (tpl: TierTemplateView) => applies.push(tpl.id),
      onRequestDelete: (tpl: TierTemplateView) => deletes.push(tpl.id),
      onSaveTemplate: () => assert.fail('rows present'),
    }))
    try {
      const row = roster.host.querySelector('[data-template-id="daily"]')
      assert.ok(row !== null)
      assert.match(row.textContent ?? '', /Active/)
      assert.match(row.textContent ?? '', /tier\/coder → workhorse · high/)
      assert.match(row.textContent ?? '', /Weekday setup/)
      await click(buttonByText(row, 'Apply'))
      assert.deepEqual(applies, ['daily'])
      await click(buttonByText(row, 'Delete'))
      assert.deepEqual(deletes, ['daily'])
      assert.ok(roster.host.querySelector('[data-template-id="daily"].helmx-list-row-interactive') === null, 'template rows are not selectable')
    } finally {
      roster.unmount()
    }

    const busy = await mountElement(ctx, e(loaded.TierTemplatesRoster, {
      templates,
      activeTemplate: undefined,
      hasItems: true,
      busy: true,
      pendingKey: 'apply-tpl:daily',
      onApply: () => assert.fail('busy must block apply'),
      onRequestDelete: () => assert.fail('busy must block delete'),
      onSaveTemplate: () => assert.fail('rows present'),
    }))
    try {
      const row = busy.host.querySelector('[data-template-id="daily"]')!
      assert.equal(buttonByText(row, 'Apply').disabled, true)
      assert.equal(buttonByText(row, 'Delete').disabled, true)
    } finally {
      busy.unmount()
    }
  })
})
