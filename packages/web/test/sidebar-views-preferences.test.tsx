/**
 * Customizable Activity Rail sidebar views tests:
 * preference resolution, preview->pinned promotion, single-flight coalescing sync queue,
 * and inline `<SidebarViewsManager />` DOM interactions.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { UiStateStore } from '@helmx/ui'
import type { PluginUiContribution, UiPreferences } from '@helmx/protocol/browser'
import {
  buildCanonicalScreenSidebarEntries,
  loadCachedUiPreferences,
  movePinnedSidebarViewBy,
  partitionSidebarViewEntries,
  reorderPinnedSidebarViews,
  saveCachedUiPreferences,
  toggleSidebarViewPinned,
} from '../src/shell/rail-views-preference.js'
import { promotePinnedQuickEntryPreviewTabs } from '../src/shell/workspace-tabs-model.js'
import { createMemoryUiStateStorage, makeTestStore } from './helpers/store.js'
import { actClick, buttonByText, flushMicrotasks, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const { Sidebar } = await import('../src/shell/Sidebar.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const e = React.createElement

const SAMPLE_UI: PluginUiContribution[] = [
  { pluginId: 'builtin:notes', surface: 'screen',
    spec: { id: 'library', label: { en: 'Notes', 'zh-CN': '笔记库' }, icon: 'book-open' } },
  { pluginId: 'builtin:notes', surface: 'sidebar.item',
    spec: { id: 'notes-library', label: { en: 'Notes', 'zh-CN': '笔记库' }, icon: 'book-open',
      target: 'screen:builtin:notes/library', order: 10, quickEntry: true } },
  { pluginId: 'builtin:terminal', surface: 'screen',
    spec: { id: 'main', label: { en: 'Terminals', 'zh-CN': '终端' }, icon: 'terminal' } },
  { pluginId: 'builtin:terminal', surface: 'sidebar.item',
    spec: { id: 'terminal-main', label: { en: 'Terminals', 'zh-CN': '终端' }, icon: 'terminal',
      target: 'screen:builtin:terminal/main', order: 20, quickEntry: true } },
  { pluginId: 'builtin:triggers', surface: 'screen',
    spec: { id: 'triggers', label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock' } },
  { pluginId: 'builtin:triggers', surface: 'sidebar.item',
    spec: { id: 'triggers-manager', label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock',
      target: 'screen:builtin:triggers/triggers', order: 15 } },
  { pluginId: 'builtin:acp', surface: 'screen',
    spec: { id: 'agents', label: { en: 'ACP Agents', 'zh-CN': 'ACP 代理' }, icon: 'cpu' } },
  { pluginId: 'builtin:acp', surface: 'sidebar.item',
    spec: { id: 'acp-agents', label: { en: 'ACP Agents', 'zh-CN': 'ACP 代理' }, icon: 'cpu',
      target: 'screen:builtin:acp/agents', order: 25 } },
]

let activeStore: HelmxExternalStore | null = null
afterEach(() => {
  activeStore?.dispose()
  activeStore = null
  document.body.innerHTML = ''
})

test('rail-views-preference deduplicates same-screen items, preserves sparse overrides, reorders, and collapses default order', () => {
  const grouped = makeTestStore({
    uiContributions: [
      ...SAMPLE_UI,
      { pluginId: 'builtin:triggers', surface: 'sidebar.item',
        spec: { id: 'triggers-paused', label: { en: 'Paused Triggers', 'zh-CN': '已暂停触发器' }, icon: 'clock',
          target: 'screen:builtin:triggers/triggers?sp.status=paused', order: 1 } },
    ],
  }).getGroupedUi()

  const canonical = buildCanonicalScreenSidebarEntries({ sidebarItems: grouped.sidebarItems, screens: grouped.screens,
    conversations: [], locale: 'zh-CN' })
  assert.equal(canonical.length, 4)
  assert.equal(canonical.find((i) => i.screenKey === 'builtin:triggers/triggers')?.key,
    'builtin:triggers/triggers-manager')

  const initial = partitionSidebarViewEntries(canonical)
  assert.deepEqual(initial.pinned.map((x) => x.screenKey), ['builtin:notes/library', 'builtin:terminal/main'])
  assert.deepEqual(initial.unpinned.map((x) => x.screenKey), ['builtin:triggers/triggers', 'builtin:acp/agents'])

  const afterPin = toggleSidebarViewPinned({ pinnedOverrides: {}, pinnedOrder: [] }, canonical,
    'builtin:triggers/triggers', true)
  assert.deepEqual(afterPin.pinnedOverrides, { 'builtin:triggers/triggers': true })
  assert.deepEqual(afterPin.pinnedOrder,
    ['builtin:notes/library', 'builtin:terminal/main', 'builtin:triggers/triggers'])
  assert.deepEqual(partitionSidebarViewEntries(canonical, afterPin).pinned.map((x) => x.screenKey),
    ['builtin:notes/library', 'builtin:terminal/main', 'builtin:triggers/triggers'])

  const afterMove = movePinnedSidebarViewBy(afterPin, canonical, 'builtin:triggers/triggers', -1)
  assert.deepEqual(partitionSidebarViewEntries(canonical, afterMove).pinned.map((x) => x.screenKey),
    ['builtin:notes/library', 'builtin:triggers/triggers', 'builtin:terminal/main'])

  const afterReorder = reorderPinnedSidebarViews(afterMove, canonical, 1, 0)
  assert.deepEqual(partitionSidebarViewEntries(canonical, afterReorder).pinned.map((x) => x.screenKey),
    ['builtin:triggers/triggers', 'builtin:notes/library', 'builtin:terminal/main'])

  assert.deepEqual(toggleSidebarViewPinned(afterReorder, canonical, 'builtin:triggers/triggers', false),
    { pinnedOverrides: {}, pinnedOrder: [] })
})

test('promotePinnedQuickEntryPreviewTabs promotes an open preview view tab to pinned when its screen becomes quickEntry', () => {
  const store = makeTestStore({ uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'triggers' } })
  activeStore = store
  const grouped = store.getGroupedUi()
  const before = {
    strip: {
      tabs: [{ key: 'screen:builtin:triggers/triggers', label: '触发器', icon: 'clock' as const, preview: true }],
      activeKey: 'screen:builtin:triggers/triggers',
      mru: ['screen:builtin:triggers/triggers'],
    },
    targetByKey: { 'screen:builtin:triggers/triggers': { kind: 'screen' as const, pluginId: 'builtin:triggers',
      screenId: 'triggers' } },
    persistedLabels: {},
    conversationBaselines: {},
    suppressedAutoPinKeys: [],
    recentlyClosed: [],
  }
  assert.equal(promotePinnedQuickEntryPreviewTabs(before, grouped.screens, grouped.sidebarItems,
    { pinnedOverrides: {}, pinnedOrder: [] }).strip.tabs[0]?.preview, true)
  assert.equal(promotePinnedQuickEntryPreviewTabs(before, grouped.screens, grouped.sidebarItems,
    { pinnedOverrides: { 'builtin:triggers/triggers': true }, pinnedOrder: [] }).strip.tabs[0]?.preview, undefined)
})

test('HelmxExternalStore single-flight queue coalesces rapid updates, shields optimistic state from stale SSE echoes, rolls back on error, and hydrates cold-start cache', async () => {
  const uiState = new UiStateStore({ localStorage: createMemoryUiStateStorage(),
    sessionStorage: createMemoryUiStateStorage() })
  const cached: UiPreferences = { sidebarViews: { pinnedOverrides: { 'builtin:acp/agents': true },
    pinnedOrder: ['builtin:acp/agents'] } }
  saveCachedUiPreferences(uiState, cached)
  assert.deepEqual(loadCachedUiPreferences(uiState), cached)

  const { HelmxExternalStore } = await import('../src/lib/helmx-store.js')
  const { parseLocationHash } = await import('../src/lib/url-hash-model.js')
  const store = new HelmxExternalStore(parseLocationHash('#/views/builtin:triggers/triggers'), { uiState })
  activeStore = store
  assert.deepEqual(store.getPrefsSlice().uiPreferences, cached)

  const sentPayloads: UiPreferences[] = []
  const resolvers: Array<{ resolve: (res: Response) => void; reject: (err: unknown) => void }> = []
  await withFetchStub(
    async (_input, init) => {
      sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as UiPreferences)
      return await new Promise<Response>((resolve, reject) => resolvers.push({ resolve, reject }))
    },
    async () => {
      const edit1: UiPreferences = { sidebarViews: { pinnedOverrides: { 'builtin:triggers/triggers': true },
        pinnedOrder: ['builtin:triggers/triggers'] } }
      const edit2: UiPreferences = { sidebarViews: { pinnedOverrides: { 'builtin:triggers/triggers': true,
        'builtin:acp/agents': true }, pinnedOrder: ['builtin:triggers/triggers', 'builtin:acp/agents'] } }
      const edit3: UiPreferences = { sidebarViews: { pinnedOverrides: { 'builtin:triggers/triggers': true,
        'builtin:acp/agents': true }, pinnedOrder: ['builtin:acp/agents', 'builtin:triggers/triggers'] } }

      store.actions.updateSidebarViewsPreference(edit1.sidebarViews)
      store.actions.updateSidebarViewsPreference(edit2.sidebarViews)
      store.actions.updateSidebarViewsPreference(edit3.sidebarViews)
      assert.deepEqual(sentPayloads, [edit1])
      assert.deepEqual(store.getPrefsSlice().uiPreferences, edit3)

      // Stale SSE echo must not clobber optimistic edit3
      store.applyServerUiPreferences(edit1)
      assert.deepEqual(store.getPrefsSlice().uiPreferences, edit3)

      resolvers[0]!.resolve(jsonOk(edit1))
      await flushMicrotasks()
      assert.deepEqual(sentPayloads, [edit1, edit3])

      resolvers[1]!.resolve(jsonOk(edit3))
      await flushMicrotasks()
      assert.deepEqual(store.getPrefsSlice().uiPreferences, edit3)

      // Failed write rolls back to edit3 and emits error notice
      const edit4: UiPreferences = { sidebarViews: { pinnedOverrides: { 'builtin:notes/library': false },
        pinnedOrder: [] } }
      store.actions.updateSidebarViewsPreference(edit4.sidebarViews)
      assert.deepEqual(store.getPrefsSlice().uiPreferences, edit4)
      resolvers[2]!.resolve(jsonOk({ error: { code: 'internal_error', message: 'disk full' } }, 500))
      await flushMicrotasks()
      assert.deepEqual(store.getPrefsSlice().uiPreferences, edit3)
      assert.ok(store.getNotices().some((n) => n.level === 'error'))
    },
  )
})

test('Sidebar inline manager pins, unpins, reorders, resets, and handles all-views-pinned via Views rail button in 1 click', async () => {
  const persistedBodies: UiPreferences[] = []
  const store = makeTestStore({
    locale: 'zh-CN',
    uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'triggers' },
  })
  activeStore = store

  await withFetchStub(
    async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as UiPreferences
      persistedBodies.push(body)
      return jsonOk(body)
    },
    async () => {
      await withMountedRoot(e(HostStoreProviders, { value: store }, e(Sidebar)), async ({ container }) => {
        const getQuickLabels = () =>
          [...container.querySelectorAll<HTMLButtonElement>(
            '.activity-rail-quick .rail-quick-btn')].map((b) => b.getAttribute('aria-label') ?? '')
        const getViewLabels = () =>
          [...container.querySelectorAll<HTMLElement>(
            '.sidebar-views-unpinned .nav-item-main .nav-item-label')].map((el) => el.textContent ?? '')
        const getPinnedLabels = () =>
          [...container.querySelectorAll<HTMLElement>(
            '[data-testid="sidebar-pinned-views-section"] .nav-item-main .nav-item-label')].map(
              (el) => el.textContent ?? '')

        assert.deepEqual(getQuickLabels(), ['笔记库', '终端'])
        assert.deepEqual(getViewLabels(), ['触发器', 'ACP 代理'])
        assert.deepEqual(getPinnedLabels(), ['笔记库', '终端'])
        assert.ok(container.querySelector('.sidebar-group-header-row') === null)
        assert.ok(container.querySelector('.sidebar-header-actions .sidebar-views-manage-btn') !== null)

        await actClick(container.querySelector('.sidebar-views-manage-btn'))
        assert.ok(container.querySelector('[data-testid="sidebar-views-manager"]') !== null)

        await actClick(container.querySelector('[data-screen-key="builtin:triggers/triggers"] button[role="switch"]'))
        await flushMicrotasks()
        assert.deepEqual(getQuickLabels(), ['笔记库', '终端', '触发器'])
        assert.ok(container.querySelector('[data-testid="sidebar-views-manager"]') !== null)

        await actClick(
          container.querySelector('[data-screen-key="builtin:triggers/triggers"] button[aria-label="上移 触发器"]'))
        await flushMicrotasks()
        assert.deepEqual(getQuickLabels(), ['笔记库', '触发器', '终端'])

        await actClick(container.querySelector('[data-screen-key="builtin:acp/agents"] button[role="switch"]'))
        await flushMicrotasks()
        assert.deepEqual(getQuickLabels(), ['笔记库', '触发器', '终端', 'ACP 代理'])
        assert.ok(container.textContent?.includes('全部视图已固定到左侧栏'))

        await actClick(buttonByText(container, /^完成$/))
        assert.ok(container.querySelector('[data-testid="sidebar-views-manager"]') === null)
        const aside = container.querySelector('aside.helmx-sidebar')!
        assert.ok(aside.classList.contains('helmx-sidebar-rail-only'))

        const noticesBefore = store.getNotices().length
        await actClick(container.querySelector('button[aria-label="视图空间"]'))
        assert.equal(store.getNotices().length, noticesBefore)
        assert.ok(container.querySelector('[data-testid="sidebar-views-manager"]') !== null &&
          !aside.classList.contains('helmx-sidebar-rail-only'))

        await actClick(buttonByText(container, /^恢复默认$/))
        await flushMicrotasks()
        assert.deepEqual(getQuickLabels(), ['笔记库', '终端'])
        assert.deepEqual(persistedBodies.at(-1), { sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] } })
      })
    },
  )
})
