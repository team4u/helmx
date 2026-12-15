/**
 * `builtin:tiers` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件).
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
import { importBuiltinClientModule, mountSharedPluginNamespaces, setBuiltinClientStub } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, flushMacrotask, mustQuery, queryByText, withMountedRoot } from './helpers/dom-harness.js'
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

const makeSpyCtx = (failAction?: string) =>
  makeSpyHost({ pluginId: 'builtin:tiers', theme: 'dark', callAction: async (id) => { if (failAction === id) throw new Error('kernel rejected'); return {} } })

function makeScope(initial: Record<string, string> = {}): Scope {
  let params = { ...initial }
  const patches: Scope['patches'] = []
  return {
    get params() { return { ...params } },
    patches,
    setParams: (patch, options) => {
      patches.push({ patch, options })
      const next = { ...params }
      for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete next[k]; else next[k] = v }
      params = next
    },
  }
}

async function withModel<T>(
  ctx: PluginClientContextType,
  fn: (h: { readonly model: TiersManagerModel; scope: Scope; rerender: () => Promise<void> }) => Promise<T> | T,
  initialParams: Record<string, string> = {},
  hosted = true,
): Promise<T> {
  const scope = makeScope(initialParams)
  let latest!: TiersManagerModel
  function Probe({ scope: s }: { scope: Scope }): null {
    latest = loaded.useTiersManagerModel({ screenId: 'main', params: s.params, ...(hosted ? { setParams: s.setParams } : {}) })
    return null
  }
  const tree = () => e(PluginClientContext.Provider, { value: ctx }, e(Probe, { scope }))
  return withMountedRoot(tree(), async ({ rerender }) => {
    await flushMacrotask(0)
    return fn({ get model() { return latest }, scope, rerender: async () => { await rerender(tree()); await flushMacrotask(0) } })
  })
}

const withElement = <T,>(ctx: PluginClientContextType, element: React.ReactElement, fn: (host: HTMLElement) => T | Promise<T>) =>
  withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, element), async ({ host }) => { await flushMacrotask(0); return fn(host) })
const click = async (el: Element | null | undefined) => { await actClick(el); await flushMacrotask(0) }
const runAndFlush = async (fn: () => void | Promise<void>) => { await act(async () => { await fn() }); await flushMacrotask(0) }
const useDocs = () => setBuiltinClientStub({ docs: { state: STATE_DOC }, hostModels: HOST_MODELS })

describe('tiers-manager-model', () => {
  beforeAll(async () => {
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
  })

  test('model: loading gate, tier synthesis, URL-backed tab & local fallback, search filtering', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostModels: undefined })
    await withModel(ctx, ({ model }) => assert.deepEqual([model.loading, model.hostModels], [true, undefined]))

    useDocs()
    await withModel(ctx, async (h) => {
      assert.deepEqual([h.model.loading, h.model.activeTab, h.model.parsed.activeTemplate, h.model.starterPresets.length], [false, 'templates', 'daily', 5])
      assert.deepEqual(h.model.tierItems.map((i) => [i.id, i.status]), [['coder', 'available'], ['broken', 'unavailable'], ['muted', 'disabled']])
      assert.deepEqual([...h.model.existingIds].sort(), ['broken', 'coder', 'muted'])
      assert.deepEqual(h.model.parsed.templates.map((t) => t.id), ['daily'])
      assert.equal(typeof h.model.pickerCopy, 'object')

      act(() => h.model.setActiveTab('tiers'))
      assert.deepEqual(h.scope.patches.at(-1)?.patch, { tab: undefined })
      await h.rerender()
      assert.equal(h.model.activeTab, 'tiers')
      act(() => h.model.setActiveTab('templates'))
      assert.deepEqual(h.scope.patches.at(-1)?.patch, { tab: 'templates' })
      await h.rerender()
      assert.equal(h.model.activeTab, 'templates')

      act(() => h.model.setQuery('workhorse'))
      assert.deepEqual(h.model.filteredItems.map((i) => i.id), ['coder'])
      act(() => h.model.setQuery('tier/muted'))
      assert.deepEqual(h.model.filteredItems.map((i) => i.id), ['muted'])
      act(() => h.model.setQuery('nothing-here'))
      assert.deepEqual([h.model.filteredItems.length, ctx.actionCalls.length], [0, 0])
    }, { tab: 'templates' })

    await withModel(ctx, async (h) => {
      assert.equal(h.model.activeTab, 'tiers')
      act(() => h.model.setActiveTab('templates'))
      assert.deepEqual(h.scope.patches, [])
      await h.rerender()
      assert.equal(h.model.activeTab, 'templates')
    }, {}, false)
  })

  test('model: create/edit drawers, validation-gated saveTier, presets, remove & staged-state reset', async () => {
    const ctx = makeSpyCtx()
    useDocs()
    await withModel(ctx, async (h) => {
      assert.deepEqual([h.model.drawerOpen, h.model.dirty, h.model.formError], [false, false, null])
      const coderPreset = h.model.starterPresets.find((p) => p.id === 'coder')!
      act(() => h.model.openCreateDrawer(coderPreset))
      assert.deepEqual(h.scope.patches.at(-1), { patch: { edit: undefined, create: '1' }, options: { push: true } })
      assert.equal(h.model.draft.id, 'coder')
      await h.rerender()
      assert.deepEqual([h.model.creating, h.model.drawerOpen, h.model.selectedStarterId, h.model.editingItem, h.model.dirty, h.model.draft.suggestedThinkingLevel], [true, true, 'coder', undefined, true, coderPreset.suggestedThinkingLevel])

      await runAndFlush(() => h.model.saveTier())
      assert.ok(ctx.actionCalls.length === 0 && /already exists/.test(h.model.formError ?? ''))
      act(() => h.model.patchDraft({ id: 'scout' }))
      await runAndFlush(() => h.model.saveTier())
      assert.ok(ctx.actionCalls.length === 0 && /must bind a concrete target model/.test(h.model.formError ?? ''))

      act(() => h.model.patchDraft({ model: 'faux/workhorse', thinkingLevel: '' }))
      await runAndFlush(() => h.model.saveTier())
      assert.deepEqual(ctx.actionCalls, [{ actionId: 'set', input: { id: 'scout', model: 'faux/workhorse', description: coderPreset.description } }])
      assert.deepEqual(ctx.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [['Saved tier "tier/scout" and synced to kernel.', 'info']])
      assert.equal(h.model.formError, null)
      assert.deepEqual(h.scope.patches.at(-1)?.patch, { tab: undefined, edit: undefined, create: undefined })
      await h.rerender()
      assert.deepEqual([h.model.drawerOpen, h.model.selectedStarterId], [false, undefined])
    })

    await withModel(ctx, (h) => {
      assert.deepEqual([h.model.creating, h.model.draft], [true, { id: '', model: '', thinkingLevel: '', suggestedThinkingLevel: '', description: '' }])
      const arch = h.model.starterPresets.find((p) => p.id === 'architect')!
      act(() => h.model.applyPreset(arch))
      assert.deepEqual(h.model.draft, { id: 'architect', model: '', thinkingLevel: '', suggestedThinkingLevel: arch.suggestedThinkingLevel, description: arch.description })
      act(() => h.model.closeDrawer())
      assert.deepEqual(h.scope.patches.at(-1)?.patch, { edit: undefined, create: undefined })
    }, { create: '1' })

    const editCtx = makeSpyCtx()
    await withModel(editCtx, async (h) => {
      assert.deepEqual([h.model.creating, h.model.editingId, h.model.editingItem?.status, h.model.dirty, h.model.formError], [false, 'coder', 'available', false, null])
      assert.deepEqual(h.model.draft, { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', suggestedThinkingLevel: '', description: 'Daily coding workhorse' })
      act(() => h.model.patchDraft({ description: 'Daily coding' }))
      assert.equal(h.model.dirty, true)
      await runAndFlush(() => h.model.saveTier())
      assert.deepEqual(editCtx.actionCalls, [{ actionId: 'set', input: { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', description: 'Daily coding' } }])
      assert.deepEqual(h.scope.patches.at(-1)?.patch, { edit: undefined, create: undefined })
      await h.rerender()
      assert.equal(h.model.drawerOpen, false)
    }, { edit: 'coder' })

    await withModel(editCtx, async (h) => {
      act(() => h.model.requestDeleteTier(h.model.editingItem!))
      assert.equal(h.model.pendingDeleteTier?.id, 'coder')
      await runAndFlush(() => h.model.confirmDeleteTier())
      assert.deepEqual([h.model.pendingDeleteTier, editCtx.actionCalls.at(-1), editCtx.notifyCalls.at(-1)?.message], [null, { actionId: 'remove', input: { id: 'coder' } }, 'Deleted tier "tier/coder".'])
      assert.deepEqual(h.scope.patches.at(-1)?.patch, { edit: undefined, create: undefined })
    }, { edit: 'coder' })

    await withModel(makeSpyCtx(), async (h) => {
      await runAndFlush(() => h.model.saveTier())
      assert.notEqual(h.model.formError, null)
      act(() => h.model.requestDeleteTier(h.model.tierItems.find((i) => i.id === 'broken')!))
      assert.equal(h.model.pendingDeleteTier?.id, 'broken')
      act(() => h.scope.setParams({ create: undefined }))
      await h.rerender()
      assert.deepEqual([h.model.drawerOpen, h.model.pendingDeleteTier, h.model.formError], [false, null, null])
    }, { create: '1' })
  })

  test('model: template save / apply / delete, error slot without notice, and Roster components', async () => {
    const failCtx = makeSpyCtx('save_template')
    useDocs()
    let sourceModel!: TiersManagerModel
    await withModel(failCtx, async (h) => {
      sourceModel = h.model
      const tpl = h.model.parsed.templates[0]!
      const broken = h.model.tierItems.find((i) => i.id === 'broken')!
      assert.deepEqual([h.model.saveTemplateOpen, h.model.templateSaveError], [false, null])

      await runAndFlush(() => h.model.applyTemplate(tpl))
      assert.deepEqual([failCtx.actionCalls.at(-1), failCtx.notifyCalls.at(-1)?.message], [{ actionId: 'apply_template', input: { id: 'daily' } }, 'Applied template "Daily".'])

      act(() => h.model.openSaveTemplate())
      await runAndFlush(() => h.model.saveTemplate({ id: 'weekly', name: 'Weekly' }))
      assert.deepEqual([h.model.saveTemplateOpen, h.model.templateSaveError, failCtx.notifyCalls.length], [true, 'Operation failed: kernel rejected', 1])
      act(() => h.model.closeSaveTemplate())
      assert.equal(h.model.saveTemplateOpen, false)

      act(() => h.model.requestDeleteTier(broken))
      await runAndFlush(() => h.model.confirmDeleteTier())
      assert.deepEqual([failCtx.actionCalls.at(-1), failCtx.notifyCalls.at(-1)?.message, h.scope.patches], [{ actionId: 'remove', input: { id: 'broken' } }, 'Deleted tier "tier/broken".', []])

      act(() => h.model.requestDeleteTemplate(tpl))
      assert.equal(h.model.pendingDeleteTemplate?.id, 'daily')
      await runAndFlush(() => h.model.confirmDeleteTemplate())
      assert.deepEqual([h.model.pendingDeleteTemplate, failCtx.actionCalls.at(-1), failCtx.notifyCalls.at(-1)?.message], [null, { actionId: 'delete_template', input: { id: 'daily' } }, 'Deleted template "Daily".'])
    })

    const ok = makeSpyCtx()
    await withModel(ok, async (h) => {
      act(() => h.model.openSaveTemplate())
      await runAndFlush(() => h.model.saveTemplate({ id: 'weekly', name: 'Weekly', description: 'd' }))
      assert.deepEqual(ok.actionCalls, [{ actionId: 'save_template', input: { id: 'weekly', name: 'Weekly', description: 'd' } }])
      assert.deepEqual(ok.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [['Saved template "Weekly".', 'info']])
      assert.deepEqual([h.model.saveTemplateOpen, h.model.templateSaveError], [false, null])
    })

    const { starterPresets, filteredItems, hostModels, parsed: { templates } } = sourceModel
    const baseRoster = (ov: Record<string, unknown> = {}) => ({
      items: [] as TierItemView[], hasItems: false, hostModels, starterPresets, selectedStarterId: undefined, editingId: undefined, busy: false, pendingKey: undefined,
      onCreate: () => assert.fail('unexpected create'), onEdit: () => assert.fail('unexpected edit'),
      onRequestDelete: () => assert.fail('unexpected delete'), onResetQuery: () => assert.fail('unexpected reset'), ...ov,
    })

    const creates: Array<StarterTierPreset | undefined> = []
    await withElement(ok, e(loaded.TiersRoster, baseRoster({ selectedStarterId: 'coder', onCreate: (p?: StarterTierPreset) => creates.push(p) })), async (host) => {
      assert.match(host.textContent ?? '', /No model tiers yet/)
      const starters = [...host.querySelectorAll<HTMLElement>('[data-starter-tier]')]
      assert.deepEqual(starters.map((r) => r.getAttribute('data-starter-tier')), ['scout', 'coder', 'senior', 'architect', 'reviewer'])
      assert.ok(host.querySelector('[data-starter-tier="coder"].is-selected') !== null)
      await click(buttonByText(host, /^Add tier$/))
      await click(starters[1]!.querySelector('.tiers-starter-cta'))
      await click(starters[3]!.querySelector('.helmx-list-row-trigger'))
      assert.deepEqual(creates.map((p) => p?.id), [undefined, 'coder', 'architect'])
    })

    let resets = 0
    await withElement(ok, e(loaded.TiersRoster, baseRoster({ hasItems: true, onResetQuery: () => { resets += 1 } })), async (host) => {
      assert.ok(/No matching tiers/.test(host.textContent ?? '') && host.querySelectorAll('[data-starter-tier]').length === 0)
      await click(buttonByText(host, /^Reset filters$/))
      assert.equal(resets, 1)
    })

    const [deletes, edits]: [string[], string[]] = [[], []]
    await withElement(ok, e(loaded.TiersRoster, baseRoster({ items: filteredItems, hasItems: true, selectedStarterId: 'coder', editingId: 'coder', onEdit: (id: string) => edits.push(id), onRequestDelete: (i: TierItemView) => deletes.push(i.id) })), async (host) => {
      assert.ok(host.querySelectorAll('[data-tier-id]').length === 3 && host.querySelectorAll('[data-starter-tier]').length === 0 && host.querySelector('[data-tier-id="coder"].is-selected'))
      assert.deepEqual([...host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone')), ['done', 'aborted', 'blocked'])
      assert.ok(/Daily coding workhorse/.test(host.textContent ?? '') && /workhorse· high/.test(host.querySelector('[data-tier-id="coder"]')?.textContent ?? '') && /Unavailable/.test(host.querySelector('[data-tier-id="broken"]')?.textContent ?? '') && /Model disabled/.test(host.querySelector('[data-tier-id="muted"]')?.textContent ?? ''))
      await click(host.querySelectorAll('button.tiers-row-delete-btn')[1])
      await click(host.querySelectorAll('.helmx-list-row-trigger')[2])
      assert.deepEqual([deletes, edits], [['broken'], ['muted']])
    })

    await withElement(ok, e(loaded.TiersRoster, baseRoster({ items: filteredItems, hasItems: true, busy: true, pendingKey: 'remove:coder' })), (host) => {
      for (const c of host.querySelectorAll<HTMLButtonElement>('button.tiers-row-delete-btn')) assert.equal(c.disabled, true)
    })

    const baseTpl = (ov: Record<string, unknown> = {}) => ({
      templates: [] as TierTemplateView[], activeTemplate: undefined, hasItems: false, busy: false, pendingKey: undefined,
      onApply: () => assert.fail('unexpected apply'), onRequestDelete: () => assert.fail('unexpected delete'), onSaveTemplate: () => assert.fail('unexpected save'), ...ov,
    })
    let saves = 0
    await withElement(ok, e(loaded.TierTemplatesRoster, baseTpl({ onSaveTemplate: () => { saves += 1 } })), (host) =>
      assert.ok(/No templates yet/.test(host.textContent ?? '') && queryByText(host, /^Save template$/, 'button') === null),
    )
    await withElement(ok, e(loaded.TierTemplatesRoster, baseTpl({ hasItems: true, onSaveTemplate: () => { saves += 1 } })), async (host) => {
      await click(buttonByText(host, /^Save template$/))
      assert.equal(saves, 1)
    })
    const [applies, tplDeletes]: [string[], string[]] = [[], []]
    await withElement(ok, e(loaded.TierTemplatesRoster, baseTpl({ templates, activeTemplate: 'daily', hasItems: true, onApply: (t: TierTemplateView) => applies.push(t.id), onRequestDelete: (t: TierTemplateView) => tplDeletes.push(t.id) })), async (host) => {
      const row = mustQuery(host, '[data-template-id="daily"]')
      assert.ok(/Active/.test(row.textContent ?? '') && /tier\/coder → workhorse · high/.test(row.textContent ?? '') && /Weekday setup/.test(row.textContent ?? '') && !host.querySelector('[data-template-id="daily"].helmx-list-row-interactive'))
      await click(buttonByText(row, /^Apply$/))
      await click(buttonByText(row, /^Delete$/))
      assert.deepEqual([applies, tplDeletes], [['daily'], ['daily']])
    })
    await withElement(ok, e(loaded.TierTemplatesRoster, baseTpl({ templates, hasItems: true, busy: true, pendingKey: 'apply-tpl:daily' })), (host) => {
      const row = mustQuery(host, '[data-template-id="daily"]')
      assert.ok(buttonByText(row, /^Apply$/).disabled && buttonByText(row, /^Delete$/).disabled)
    })
  })
})
