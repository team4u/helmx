/**
 * Customizable Activity Rail sidebar views tests:
 * - Pure preference resolution, screen-key deduplication, sparse overrides, reorder, and reset;
 * - WorkspaceTabs preview -> pinned auto-promotion when an open single-page view gets pinned;
 * - HelmxExternalStore single-flight coalescing sync queue, intermediate SSE echo shielding,
 *   failure rollback + toast notice, and local cold-start cache;
 * - Inline `<SidebarViewsManager />` DOM interactions: pin/unpin switches, move up/down,
 *   drag-and-drop reorder, reset to defaults, and keeping the Views rail button usable when
 *   all views are pinned (opening inline manager in 1 click without warning toast).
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
import { flushMicrotasks } from './helpers/dom-harness.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
;(globalThis as Record<string, unknown>).React = React
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement

const SAMPLE_UI: PluginUiContribution[] = [
  {
    pluginId: 'builtin:notes',
    surface: 'screen',
    spec: { id: 'library', label: { en: 'Notes', 'zh-CN': '笔记库' }, icon: 'book-open' },
  },
  {
    pluginId: 'builtin:notes',
    surface: 'sidebar.item',
    spec: {
      id: 'notes-library',
      label: { en: 'Notes', 'zh-CN': '笔记库' },
      icon: 'book-open',
      target: 'screen:builtin:notes/library',
      order: 10,
      quickEntry: true,
    },
  },
  {
    pluginId: 'builtin:terminal',
    surface: 'screen',
    spec: { id: 'main', label: { en: 'Terminals', 'zh-CN': '终端' }, icon: 'terminal' },
  },
  {
    pluginId: 'builtin:terminal',
    surface: 'sidebar.item',
    spec: {
      id: 'terminal-main',
      label: { en: 'Terminals', 'zh-CN': '终端' },
      icon: 'terminal',
      target: 'screen:builtin:terminal/main',
      order: 20,
      quickEntry: true,
    },
  },
  {
    pluginId: 'builtin:triggers',
    surface: 'screen',
    spec: { id: 'triggers', label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock' },
  },
  {
    pluginId: 'builtin:triggers',
    surface: 'sidebar.item',
    spec: {
      id: 'triggers-manager',
      label: { en: 'Triggers', 'zh-CN': '触发器' },
      icon: 'clock',
      target: 'screen:builtin:triggers/triggers',
      order: 15,
    },
  },
  {
    pluginId: 'builtin:acp',
    surface: 'screen',
    spec: { id: 'agents', label: { en: 'ACP Agents', 'zh-CN': 'ACP 代理' }, icon: 'cpu' },
  },
  {
    pluginId: 'builtin:acp',
    surface: 'sidebar.item',
    spec: {
      id: 'acp-agents',
      label: { en: 'ACP Agents', 'zh-CN': 'ACP 代理' },
      icon: 'cpu',
      target: 'screen:builtin:acp/agents',
      order: 25,
    },
  },
]

let root: ReturnType<typeof createRoot> | null = null
let activeStore: HelmxExternalStore | null = null
const originalFetch = globalThis.fetch

afterEach(async () => {
  globalThis.fetch = originalFetch
  if (root !== null) {
    const r = root
    root = null
    await act(async () => {
      r.unmount()
    })
  }
  activeStore?.dispose()
  activeStore = null
  document.body.innerHTML = ''
})

test('rail-views-preference deduplicates same-screen items, preserves sparse overrides, reorders, and collapses default order', () => {
  const grouped = makeTestStore({
    uiContributions: [
      ...SAMPLE_UI,
      // Duplicate parameterized sidebar item pointing at the same screen as builtin:triggers/triggers
      {
        pluginId: 'builtin:triggers',
        surface: 'sidebar.item',
        spec: {
          id: 'triggers-paused',
          label: { en: 'Paused Triggers', 'zh-CN': '已暂停触发器' },
          icon: 'clock',
          target: 'screen:builtin:triggers/triggers?sp.status=paused',
          order: 1,
        },
      },
    ],
  }).getGroupedUi()

  const canonical = buildCanonicalScreenSidebarEntries({
    sidebarItems: grouped.sidebarItems,
    screens: grouped.screens,
    conversations: [],
    locale: 'zh-CN',
  })
  assert.equal(canonical.length, 4, 'duplicate parameterized sidebar item must deduplicate by screenKey')
  const triggerEntry = canonical.find((item) => item.screenKey === 'builtin:triggers/triggers')
  assert.equal(triggerEntry?.key, 'builtin:triggers/triggers-manager', 'param-free canonical entry wins over parameterized item')

  // Default partition
  const initial = partitionSidebarViewEntries(canonical)
  assert.deepEqual(
    initial.pinned.map((x) => x.screenKey),
    ['builtin:notes/library', 'builtin:terminal/main'],
  )
  assert.deepEqual(
    initial.unpinned.map((x) => x.screenKey),
    ['builtin:triggers/triggers', 'builtin:acp/agents'],
  )

  // Pin Triggers -> appended to end of pinned list with explicit order
  const afterPin = toggleSidebarViewPinned({ pinnedOverrides: {}, pinnedOrder: [] }, canonical, 'builtin:triggers/triggers', true)
  assert.deepEqual(afterPin.pinnedOverrides, { 'builtin:triggers/triggers': true })
  assert.deepEqual(afterPin.pinnedOrder, ['builtin:notes/library', 'builtin:terminal/main', 'builtin:triggers/triggers'])
  assert.deepEqual(
    partitionSidebarViewEntries(canonical, afterPin).pinned.map((x) => x.screenKey),
    ['builtin:notes/library', 'builtin:terminal/main', 'builtin:triggers/triggers'],
  )

  // Move Triggers up by 1
  const afterMove = movePinnedSidebarViewBy(afterPin, canonical, 'builtin:triggers/triggers', -1)
  assert.deepEqual(
    partitionSidebarViewEntries(canonical, afterMove).pinned.map((x) => x.screenKey),
    ['builtin:notes/library', 'builtin:triggers/triggers', 'builtin:terminal/main'],
  )

  // Drag reorder back to index 0
  const afterReorder = reorderPinnedSidebarViews(afterMove, canonical, 1, 0)
  assert.deepEqual(
    partitionSidebarViewEntries(canonical, afterReorder).pinned.map((x) => x.screenKey),
    ['builtin:triggers/triggers', 'builtin:notes/library', 'builtin:terminal/main'],
  )

  // Unpin Triggers -> returns to exact plugin defaults, pruning redundant override and collapsing pinnedOrder
  const afterUnpin = toggleSidebarViewPinned(afterReorder, canonical, 'builtin:triggers/triggers', false)
  assert.deepEqual(afterUnpin, { pinnedOverrides: {}, pinnedOrder: [] })
})

test('promotePinnedQuickEntryPreviewTabs promotes an open preview view tab to pinned when its screen becomes quickEntry', () => {
  const store = makeTestStore({
    uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'triggers' },
  })
  activeStore = store
  const grouped = store.getGroupedUi()

  // Seed an open preview tab for builtin:triggers/triggers
  const before = {
    strip: {
      tabs: [{ key: 'screen:builtin:triggers/triggers', label: '触发器', icon: 'clock' as const, preview: true }],
      activeKey: 'screen:builtin:triggers/triggers',
      mru: ['screen:builtin:triggers/triggers'],
    },
    targetByKey: {
      'screen:builtin:triggers/triggers': { kind: 'screen' as const, pluginId: 'builtin:triggers', screenId: 'triggers' },
    },
    persistedLabels: {},
    conversationBaselines: {},
    suppressedAutoPinKeys: [],
    recentlyClosed: [],
  }

  // Still unpinned -> remains preview
  const unchanged = promotePinnedQuickEntryPreviewTabs(before, grouped.screens, grouped.sidebarItems, {
    pinnedOverrides: {},
    pinnedOrder: [],
  })
  assert.equal(unchanged.strip.tabs[0]?.preview, true)

  // Pinned via user override -> promoted to pinned (preview removed)
  const promoted = promotePinnedQuickEntryPreviewTabs(before, grouped.screens, grouped.sidebarItems, {
    pinnedOverrides: { 'builtin:triggers/triggers': true },
    pinnedOrder: [],
  })
  assert.equal(promoted.strip.tabs[0]?.preview, undefined)
})

test('HelmxExternalStore single-flight queue coalesces rapid updates, shields optimistic state from stale SSE echoes, rolls back on error, and hydrates cold-start cache', async () => {
  const local = createMemoryUiStateStorage()
  const session = createMemoryUiStateStorage()
  const uiState = new UiStateStore({ localStorage: local, sessionStorage: session })

  const cached: UiPreferences = {
    sidebarViews: {
      pinnedOverrides: { 'builtin:acp/agents': true },
      pinnedOrder: ['builtin:acp/agents'],
    },
  }
  saveCachedUiPreferences(uiState, cached)
  assert.deepEqual(loadCachedUiPreferences(uiState), cached)

  // Boot store with pre-populated local cache -> 0ms cold-start hydration
  const { HelmxExternalStore } = await import('../src/lib/helmx-store.js')
  const { parseLocationHash } = await import('../src/lib/url-hash-model.js')
  const store = new HelmxExternalStore(parseLocationHash('#/views/builtin:triggers/triggers'), { uiState })
  activeStore = store
  assert.deepEqual(store.getPrefsSlice().uiPreferences, cached)

  // Deferred fetch stubs for single-flight coalescing
  const sentPayloads: UiPreferences[] = []
  const resolvers: Array<{ resolve: (res: Response) => void; reject: (err: unknown) => void }> = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as UiPreferences)
    return await new Promise<Response>((resolve, reject) => {
      resolvers.push({ resolve, reject })
    })
  }) as typeof fetch

  const edit1: UiPreferences = {
    sidebarViews: { pinnedOverrides: { 'builtin:triggers/triggers': true }, pinnedOrder: ['builtin:triggers/triggers'] },
  }
  const edit2: UiPreferences = {
    sidebarViews: {
      pinnedOverrides: { 'builtin:triggers/triggers': true, 'builtin:acp/agents': true },
      pinnedOrder: ['builtin:triggers/triggers', 'builtin:acp/agents'],
    },
  }
  const edit3: UiPreferences = {
    sidebarViews: {
      pinnedOverrides: { 'builtin:triggers/triggers': true, 'builtin:acp/agents': true },
      pinnedOrder: ['builtin:acp/agents', 'builtin:triggers/triggers'],
    },
  }

  store.actions.updateSidebarViewsPreference(edit1.sidebarViews)
  store.actions.updateSidebarViewsPreference(edit2.sidebarViews)
  store.actions.updateSidebarViewsPreference(edit3.sidebarViews)

  // Only edit1 is in-flight; edit2 was coalesced into edit3
  assert.equal(sentPayloads.length, 1)
  assert.deepEqual(sentPayloads[0], edit1)
  assert.deepEqual(store.getPrefsSlice().uiPreferences, edit3, 'optimistic state reflects latest edit3')

  // Stale SSE echo for edit1 arrives while in-flight -> must NOT clobber edit3
  store.applyServerUiPreferences(edit1)
  assert.deepEqual(store.getPrefsSlice().uiPreferences, edit3)

  // Resolve edit1 -> edit3 fires next (edit2 skipped!)
  resolvers[0]!.resolve(new Response(JSON.stringify(edit1), { status: 200, headers: { 'content-type': 'application/json' } }))
  await flushMicrotasks()
  assert.equal(sentPayloads.length, 2)
  assert.deepEqual(sentPayloads[1], edit3)

  // Resolve edit3 -> committed baseline is edit3
  resolvers[1]!.resolve(new Response(JSON.stringify(edit3), { status: 200, headers: { 'content-type': 'application/json' } }))
  await flushMicrotasks()
  assert.deepEqual(store.getPrefsSlice().uiPreferences, edit3)

  // Now fail a subsequent write -> rolls back to edit3 and emits error notice
  const edit4: UiPreferences = {
    sidebarViews: { pinnedOverrides: { 'builtin:notes/library': false }, pinnedOrder: [] },
  }
  store.actions.updateSidebarViewsPreference(edit4.sidebarViews)
  assert.deepEqual(store.getPrefsSlice().uiPreferences, edit4)
  resolvers[2]!.resolve(new Response(JSON.stringify({ error: { code: 'internal_error', message: 'disk full' } }), { status: 500, headers: { 'content-type': 'application/json' } }))
  await flushMicrotasks()

  assert.deepEqual(store.getPrefsSlice().uiPreferences, edit3, 'failed write rolls back to last server baseline')
  assert.ok(
    store.getNotices().some((n) => n.level === 'error'),
    'failed write surfaces explicit error notice',
  )
})

test('Sidebar inline manager pins, unpins, reorders, resets, and handles all-views-pinned via Views rail button in 1 click', async () => {
  const persistedBodies: UiPreferences[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as UiPreferences
    persistedBodies.push(body)
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const store = makeTestStore({
    locale: 'zh-CN',
    uiContributions: SAMPLE_UI,
    primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'triggers' },
  })
  activeStore = store

  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(e(HostStoreProviders, { value: store }, e(Sidebar)))
  })

  const getQuickLabels = (): string[] =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('.activity-rail-quick .rail-quick-btn')).map(
      (btn) => btn.getAttribute('aria-label') ?? '',
    )
  const getViewLabels = (): string[] =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('.sidebar-views-unpinned .nav-item-main .nav-item-label')).map(
      (el) => el.textContent ?? '',
    )
  const getPinnedViewLabels = (): string[] =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="sidebar-pinned-views-section"] .nav-item-main .nav-item-label')).map(
      (el) => el.textContent ?? '',
    )

  assert.deepEqual(getQuickLabels(), ['笔记库', '终端'])
  assert.deepEqual(getViewLabels(), ['触发器', 'ACP 代理'])
  assert.deepEqual(getPinnedViewLabels(), ['笔记库', '终端'])

  // 1. Open inline manager from ViewNavGroup header pin button
  const manageBtn = container.querySelector<HTMLButtonElement>('.sidebar-views-manage-btn')
  assert.ok(manageBtn !== null, 'manage button renders in Views header')
  await act(async () => {
    manageBtn.click()
  })
  assert.ok(container.querySelector('[data-testid="sidebar-views-manager"]') !== null)

  // 2. Pin Triggers via Switch -> appears at bottom of Activity Rail without collapsing sidebar
  const triggersSwitch = container.querySelector<HTMLButtonElement>(
    '[data-screen-key="builtin:triggers/triggers"] button[role="switch"]',
  )
  assert.ok(triggersSwitch !== null)
  await act(async () => {
    triggersSwitch.click()
  })
  await flushMicrotasks()
  assert.deepEqual(getQuickLabels(), ['笔记库', '终端', '触发器'])
  assert.ok(
    container.querySelector('[data-testid="sidebar-views-manager"]') !== null,
    'pinning the currently active view keeps inline manager open without collapsing Context Sidebar',
  )

  // 3. Reorder Triggers up via Move Up button
  const moveUpBtn = container.querySelector<HTMLButtonElement>(
    '[data-screen-key="builtin:triggers/triggers"] button[aria-label="上移 触发器"]',
  )
  assert.ok(moveUpBtn !== null)
  await act(async () => {
    moveUpBtn.click()
  })
  await flushMicrotasks()
  assert.deepEqual(getQuickLabels(), ['笔记库', '触发器', '终端'])

  // 4. Pin ACP Agents too -> now ALL 4 views are pinned to Activity Rail!
  const acpSwitch = container.querySelector<HTMLButtonElement>(
    '[data-screen-key="builtin:acp/agents"] button[role="switch"]',
  )
  assert.ok(acpSwitch !== null)
  await act(async () => {
    acpSwitch.click()
  })
  await flushMicrotasks()
  assert.deepEqual(getQuickLabels(), ['笔记库', '触发器', '终端', 'ACP 代理'])
  assert.ok(container.textContent?.includes('全部视图已固定到左侧栏'))

  // 5. Click Done -> manager closes, sidebar enters rail-only for Triggers (no plugin sidebar)
  const doneBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent?.trim() === '完成',
  )
  assert.ok(doneBtn !== null && doneBtn !== undefined)
  await act(async () => {
    doneBtn.click()
  })
  assert.ok(container.querySelector('[data-testid="sidebar-views-manager"]') === null)
  const aside = container.querySelector('aside.helmx-sidebar')
  assert.ok(aside?.classList.contains('helmx-sidebar-rail-only'), 'rail-only layout resumes after Done')

  // 6. All views pinned: Views button is STILL retained on Activity Rail; clicking it opens inline manager in 1 click without warning toast!
  const viewsRailBtn = container.querySelector<HTMLButtonElement>('button[aria-label="视图空间"]')
  assert.ok(viewsRailBtn !== null, 'Views rail button remains visible even when all views are pinned')
  const noticesBefore = store.getNotices().length
  await act(async () => {
    viewsRailBtn.click()
  })
  assert.equal(store.getNotices().length, noticesBefore, 'clicking Views with all views pinned must NOT emit warning toast')
  assert.ok(container.querySelector('[data-testid="sidebar-views-manager"]') !== null)
  assert.ok(!aside?.classList.contains('helmx-sidebar-rail-only'), 'context sidebar reveals inline manager')

  // 7. Click Reset -> restores plugin defaults
  const resetBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (b) => b.textContent?.trim() === '恢复默认',
  )
  assert.ok(resetBtn !== null && resetBtn !== undefined)
  await act(async () => {
    resetBtn.click()
  })
  await flushMicrotasks()
  assert.deepEqual(getQuickLabels(), ['笔记库', '终端'])
  assert.deepEqual(persistedBodies.at(-1), {
    sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] },
  })
})
