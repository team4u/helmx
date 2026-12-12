/**
 * Persistence contract tests for shell & settings-center UI view state:
 * - `useCollapsibleGroups`: `local` persistence when `persistKey` is supplied,
 *   search-aware temporary expand preserving persisted keys, and plain local
 *   state isolated from `<UiStateScope>` when omitted.
 * - `SidebarConversationList`: collapsed groups (`local`) & expanded trees (`session`).
 * - `ConversationOverview`: collapsed groups (`local`) & expanded cards (`session`),
 *   with primary vs split isolation.
 * - Five Settings Centers (`ProfileCenter`, `ModelCenter`, `SkillCenter`,
 *   `NodeCenter`, `PluginCenter`): filter pills (`local`), search queries (`session`),
 *   primary vs split isolation, and strict parser rejection of corrupted storage.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, NodeInfo, PluginSummary, Profile, SkillSummary } from '@helmx/protocol'
import { UiStateProvider, UiStateScope, UiStateStore, type UiStateStorageLike } from '@helmx/ui'
import {
  actClick,
  actType,
  createMemoryStorage,
  ensureHappyDom,
  mountDomRoot,
  resetHappyDom,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import {
  parsePositiveIntArray,
  useCollapsibleGroups,
  type UseCollapsibleGroupsResult,
} from '../src/shell/use-collapsible-groups.js'
import type { SidebarStoreView } from '../src/shell/sidebar-model.js'
import type { ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { SidebarConversationList } = await import('../src/shell/SidebarConversationList.js')
const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
const { ProfileCenter } = await import('../src/profiles/ProfileCenter.js')
const { ModelCenter } = await import('../src/models/ModelCenter.js')
const { SkillCenter } = await import('../src/skills/SkillCenter.js')
const { NodeCenter } = await import('../src/nodes/NodeCenter.js')
const { PluginCenter } = await import('../src/plugins/PluginCenter.js')

const e = React.createElement

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, {
    title: `Conversation ${id}`,
    model: 'openai/gpt-5',
    thinkingLevel: 'off',
    completionSeq: 0,
    createdAt: 1_000 + id,
    updatedAt: 2_000 + id,
    ...overrides,
  })

const createdMounts: MountedDomRoot[] = []
const createdAppStores: Array<ReturnType<typeof makeTestStore>> = []
const createdUiStores: UiStateStore[] = []

function makeUiStore(
  local: UiStateStorageLike = createMemoryStorage(),
  session: UiStateStorageLike = createMemoryStorage(),
): UiStateStore {
  const store = new UiStateStore({ localStorage: local, sessionStorage: session, autoBindUnload: false })
  createdUiStores.push(store)
  return store
}

function makeTrackedAppStore(overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({ locale: 'en', ...overrides })
  createdAppStores.push(store)
  return store
}

async function mountTracked(element: React.ReactElement): Promise<MountedDomRoot> {
  const root = await mountDomRoot(element)
  createdMounts.push(root)
  return root
}

function cleanup(): void {
  while (createdMounts.length > 0) createdMounts.pop()!.unmount()
  while (createdAppStores.length > 0) createdAppStores.pop()!.dispose()
  while (createdUiStores.length > 0) createdUiStores.pop()!.dispose()
  resetHappyDom()
}

async function clickRadixTab(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
    el.click()
  })
}

const activeTabText = (host: HTMLElement) =>
  host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent ?? ''

const searchInputValue = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[type="text"]')?.value

async function selectPillAndSearch(host: HTMLElement, pillLabel: string, query: string): Promise<void> {
  const tab = [...host.querySelectorAll<HTMLButtonElement>('.helmx-tabs-pills [role="tab"]')].find((t) =>
    t.textContent?.includes(pillLabel),
  )
  assert.ok(tab !== undefined, `${pillLabel} tab exists`)
  await clickRadixTab(tab)
  assert.equal(tab.getAttribute('aria-selected'), 'true')
  const input = host.querySelector<HTMLInputElement>('input[type="text"]')
  assert.ok(input !== null)
  await actType(input, query)
  assert.equal(input.value, query)
}

async function assertCenterPersistence(opts: {
  render: (uiStore: UiStateStore, isSplit: boolean) => React.ReactElement
  pillLabel: string
  query: string
}): Promise<{ local: UiStateStorageLike; session: UiStateStorageLike }> {
  const local = createMemoryStorage()
  const session = createMemoryStorage()
  const uiStore1 = makeUiStore(local, session)

  const m1 = await mountTracked(opts.render(uiStore1, false))
  await selectPillAndSearch(m1.host, opts.pillLabel, opts.query)
  m1.unmount()

  // Split stays isolated
  const mSplit = await mountTracked(opts.render(uiStore1, true))
  assert.ok(activeTabText(mSplit.host).includes('All'))
  assert.equal(searchInputValue(mSplit.host), '')
  mSplit.unmount()

  // F5 refresh keeps both
  const mRefresh = await mountTracked(opts.render(makeUiStore(local, session), false))
  assert.ok(activeTabText(mRefresh.host).includes(opts.pillLabel))
  assert.equal(searchInputValue(mRefresh.host), opts.query)
  mRefresh.unmount()

  // Cold boot keeps filter pill (local), clears query (session)
  const mCold = await mountTracked(opts.render(makeUiStore(local, createMemoryStorage()), false))
  assert.ok(activeTabText(mCold.host).includes(opts.pillLabel))
  assert.equal(searchInputValue(mCold.host), '')
  mCold.unmount()

  return { local, session }
}

// ---------------------------------------------------------------------------
// 1. Sidebar & Overview collapsible groups + expanded trees
// ---------------------------------------------------------------------------

describe('Sidebar & Overview collapse and tree expansion persistence', () => {
  afterEach(cleanup)

  test('parsePositiveIntArray validates strictly and deduplicates valid positive safe integers', () => {
    assert.deepEqual(parsePositiveIntArray([1, 2, 1, 5]), [1, 2, 5])
    assert.deepEqual(parsePositiveIntArray([]), [])
    for (const bad of ['not-array', [0], [-3], [1.5], ['1']]) {
      assert.equal(parsePositiveIntArray(bad), undefined)
    }
  })

  test('useCollapsibleGroups persists when persistKey provided and stays local when omitted', async () => {
    const local = createMemoryStorage()
    const uiStore1 = makeUiStore(local)
    let latestPersisted: UseCollapsibleGroupsResult | null = null
    let latestLocal: UseCollapsibleGroupsResult | null = null

    function Probe({ query, scopeKey }: { query: string; scopeKey: string }): React.ReactNode {
      latestPersisted = useCollapsibleGroups(query, { persistKey: 'test-groups', tier: 'local' })
      latestLocal = useCollapsibleGroups(query)
      return e('span', { 'data-scope': scopeKey })
    }

    const wrap = (store: UiStateStore, scopeKey: string, query: string) =>
      e(UiStateProvider, { store }, e(UiStateScope, { scopeKey }, e(Probe, { query, scopeKey })))

    const mounted = await mountTracked(wrap(uiStore1, 's1', ''))
    act(() => {
      latestPersisted!.toggleGroupCollapsed('running')
      latestLocal!.toggleGroupCollapsed('quiet')
    })
    assert.equal(latestPersisted!.activeCollapsedKeys.has('running'), true)
    assert.equal(latestLocal!.activeCollapsedKeys.has('quiet'), true)

    // Active search temporarily expands without losing persisted collapsed keys
    await mounted.rerender(wrap(uiStore1, 's1', 'needle'))
    assert.equal(latestPersisted!.activeCollapsedKeys.has('running'), false)

    // Ancestor UiStateScope change must NOT reset unpersisted local state
    await mounted.rerender(wrap(uiStore1, 's2', ''))
    assert.equal(latestLocal!.activeCollapsedKeys.has('quiet'), true, 'unpersisted groups unaffected by UiStateScope')
    mounted.unmount()

    // Fresh store on same localStorage restores persisted collapsed groups for scope s1
    await mountTracked(wrap(makeUiStore(local), 's1', ''))
    assert.equal(latestPersisted!.activeCollapsedKeys.has('running'), true)
    assert.equal(latestLocal!.activeCollapsedKeys.has('quiet'), false)
  })

  test('SidebarConversationList persists collapsed groups (local) and expanded trees (session)', async () => {
    const local = createMemoryStorage()
    const session = createMemoryStorage()
    const profiles: Profile[] = [{ id: 'assistant', name: 'Assistant' }]
    const conversations: ConversationSummary[] = [
      makeConv(10, { title: 'Root Quiet', status: 'idle', updatedAt: 5000 }),
      makeConv(11, { title: 'Child One', parentConversationId: 10, status: 'idle', updatedAt: 5100 }),
      makeConv(12, { title: 'Child Two', parentConversationId: 10, status: 'idle', updatedAt: 5200 }),
    ]
    const appStore = makeTrackedAppStore({ profiles, conversations })
    const sidebarView: SidebarStoreView = {
      conversations,
      profiles,
      plugins: [],
      groupedUi: appStore.getGroupedUi(),
      primaryTarget: { kind: 'overview' },
      rightTarget: null,
      rightOpen: false,
      focusedPanel: 'primary',
      locale: 'en',
      openTarget: appStore.actions.openTarget,
      pushNotice: appStore.actions.pushNotice,
    }

    const renderSidebar = (uiStore: UiStateStore) =>
      e(
        HostStoreProviders,
        { value: appStore },
        e(
          UiStateProvider,
          { store: uiStore },
          e(SidebarConversationList, {
            store: sidebarView,
            background: new Map() as ConversationBackgroundIndex,
            viewedConversationIds: new Set<number>([10, 11, 12]),
          }),
        ),
      )

    const descToggle = (h: HTMLElement) => h.querySelector<HTMLButtonElement>('.sidebar-overview-desc-toggle')
    const sectionToggle = (h: HTMLElement) => h.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')

    const m1 = await mountTracked(renderSidebar(makeUiStore(local, session)))
    assert.ok(descToggle(m1.host) !== null, 'descendant toggle button exists')
    assert.equal(descToggle(m1.host)!.getAttribute('aria-expanded'), 'false')
    await actClick(descToggle(m1.host)!)
    assert.equal(descToggle(m1.host)?.getAttribute('aria-expanded'), 'true')

    assert.ok(sectionToggle(m1.host) !== null, 'section collapse button exists')
    assert.equal(sectionToggle(m1.host)!.getAttribute('aria-expanded'), 'true')
    await actClick(sectionToggle(m1.host)!)
    assert.equal(sectionToggle(m1.host)?.getAttribute('aria-expanded'), 'false')
    m1.unmount()

    // F5 refresh: same session + local -> both group collapse and expanded tree survive
    const m2 = await mountTracked(renderSidebar(makeUiStore(local, session)))
    assert.equal(sectionToggle(m2.host)?.getAttribute('aria-expanded'), 'false', 'collapsed group restored after F5')
    await actClick(sectionToggle(m2.host)!)
    assert.equal(
      descToggle(m2.host)?.getAttribute('aria-expanded'),
      'true',
      'expanded tree restored from sessionStorage after F5',
    )
    await actClick(sectionToggle(m2.host)!)
    m2.unmount()

    // Cold boot: same local, fresh session -> group collapse persists, tree expansion resets
    const m3 = await mountTracked(renderSidebar(makeUiStore(local, createMemoryStorage())))
    assert.equal(
      sectionToggle(m3.host)?.getAttribute('aria-expanded'),
      'false',
      'collapsed group persists across cold boot',
    )
    await actClick(sectionToggle(m3.host)!)
    assert.equal(
      descToggle(m3.host)?.getAttribute('aria-expanded'),
      'false',
      'expanded tree resets on fresh sessionStorage',
    )
    m3.unmount()
  })

  test('ConversationOverview persists collapsed groups (local) and expanded cards (session) with primary/split isolation', async () => {
    const local = createMemoryStorage()
    const session = createMemoryStorage()
    const appStore = makeTrackedAppStore({
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [
        makeConv(20, { title: 'Running Root', status: 'working', updatedAt: 6000 }),
        makeConv(30, { title: 'Quiet Root', status: 'idle', updatedAt: 5000 }),
        makeConv(31, { title: 'Quiet Child', parentConversationId: 30, status: 'idle', updatedAt: 5100 }),
      ],
      primaryTarget: { kind: 'overview' },
      rightTarget: { kind: 'overview' },
    })

    const renderOverview = (uiStore: UiStateStore, isSplit: boolean) =>
      e(
        HostStoreProviders,
        { value: appStore },
        e(UiStateProvider, { store: uiStore }, e(ConversationOverview, { isSplit })),
      )
    const runToggle = (h: HTMLElement) =>
      h.querySelector<HTMLButtonElement>('.overview-section-running .screen-section-toggle')
    const cardExpanded = (h: HTMLElement) =>
      h.querySelector<HTMLButtonElement>('.overview-card-quiet .overview-chip-more')?.getAttribute('aria-expanded')

    const uiStore1 = makeUiStore(local, session)
    const mPrimary = await mountTracked(renderOverview(uiStore1, false))
    const expandBtn = mPrimary.host.querySelector<HTMLButtonElement>('.overview-card-quiet .overview-chip-more')
    assert.ok(expandBtn !== null, 'overview quiet card descendant toggle exists')
    await actClick(expandBtn)
    assert.equal(cardExpanded(mPrimary.host), 'true', 'overview card descendants expanded')

    assert.ok(runToggle(mPrimary.host) !== null, 'running section toggle exists')
    assert.equal(runToggle(mPrimary.host)!.getAttribute('aria-expanded'), 'true')
    await actClick(runToggle(mPrimary.host)!)
    assert.equal(runToggle(mPrimary.host)?.getAttribute('aria-expanded'), 'false')
    mPrimary.unmount()

    // Split overview stays completely isolated from primary overview
    const mSplit = await mountTracked(renderOverview(uiStore1, true))
    assert.equal(runToggle(mSplit.host)?.getAttribute('aria-expanded'), 'true', 'split running section stays expanded')
    assert.equal(cardExpanded(mSplit.host), 'false', 'split overview card remains collapsed')
    mSplit.unmount()

    // F5 refresh on primary overview: both collapsed section and expanded card survive
    const mRefresh = await mountTracked(renderOverview(makeUiStore(local, session), false))
    assert.equal(runToggle(mRefresh.host)?.getAttribute('aria-expanded'), 'false', 'collapsed group restored after F5')
    assert.equal(cardExpanded(mRefresh.host), 'true', 'expanded card restored from sessionStorage after F5')
    mRefresh.unmount()

    // Cold boot: collapsed group stays, expanded card resets
    const mCold = await mountTracked(renderOverview(makeUiStore(local, createMemoryStorage()), false))
    assert.equal(runToggle(mCold.host)?.getAttribute('aria-expanded'), 'false', 'collapsed group survives cold boot')
    assert.equal(cardExpanded(mCold.host), 'false', 'expanded card resets on fresh sessionStorage')
    mCold.unmount()
  })
})

// ---------------------------------------------------------------------------
// 2. Five Settings Centers
// ---------------------------------------------------------------------------

describe('Five Settings Centers filter (local) and search (session) persistence', () => {
  afterEach(cleanup)

  test('ProfileCenter persists category tab (local), profile & template queries (session), isolates primary vs split, and rejects corrupted storage', async () => {
    const local = createMemoryStorage()
    const session = createMemoryStorage()
    const profiles: Profile[] = [
      { id: 'sys-agent', name: 'System Agent', isSystem: true },
      { id: 'custom-agent', name: 'Custom Builder' },
    ]
    const templates = [
      { id: 'tpl-1', label: 'Bug Report', prompt: 'Describe bug' },
      { id: 'tpl-2', label: 'Release Notes', prompt: 'Write changelog' },
    ]
    const appStore = makeTrackedAppStore({
      profiles,
      templates,
      primaryTarget: { kind: 'profiles' },
      rightTarget: { kind: 'profiles' },
    })
    const appStoreTemplates = makeTrackedAppStore({
      profiles,
      templates,
      primaryTarget: { kind: 'profiles', tab: 'templates' },
    })
    const renderCenter = (uiStore: UiStateStore, isSplit = false, store = appStore) =>
      e(
        HostStoreProviders,
        { value: store },
        e(UiStateProvider, { store: uiStore }, e(ProfileCenter, { isSplit, inlineDrawer: true })),
      )

    const uiStore1 = makeUiStore(local, session)
    const m1 = await mountTracked(renderCenter(uiStore1, false))
    await selectPillAndSearch(m1.host, 'Custom', 'Builder')
    m1.unmount()

    const mTpl = await mountTracked(renderCenter(uiStore1, false, appStoreTemplates))
    const tplInput = mTpl.host.querySelector<HTMLInputElement>('input[type="text"]')
    assert.ok(tplInput !== null)
    await actType(tplInput, 'Changelog')
    assert.equal(tplInput.value, 'Changelog')
    mTpl.unmount()

    // Split ProfileCenter is completely isolated
    const mSplit = await mountTracked(renderCenter(uiStore1, true))
    assert.ok(activeTabText(mSplit.host).includes('All'), 'split center keeps default All tab')
    assert.equal(searchInputValue(mSplit.host), '', 'split center keeps empty query')
    mSplit.unmount()

    // F5 refresh restores filter pill and both queries
    const uiStoreRefresh = makeUiStore(local, session)
    const mRefresh = await mountTracked(renderCenter(uiStoreRefresh, false))
    assert.ok(activeTabText(mRefresh.host).includes('Custom'), 'category tab restored on F5')
    assert.equal(searchInputValue(mRefresh.host), 'Builder', 'query restored on F5')
    mRefresh.unmount()

    const mTplRefresh = await mountTracked(renderCenter(uiStoreRefresh, false, appStoreTemplates))
    assert.equal(searchInputValue(mTplRefresh.host), 'Changelog', 'templateQuery restored on F5')
    mTplRefresh.unmount()

    // Cold boot persists category pill, clears search query
    const mCold = await mountTracked(renderCenter(makeUiStore(local, createMemoryStorage()), false))
    assert.ok(activeTabText(mCold.host).includes('Custom'), 'category tab persists across cold boot')
    assert.equal(searchInputValue(mCold.host), '', 'search query clears on fresh sessionStorage')
    mCold.unmount()

    // Corrupted localStorage tab value safely falls back to 'all'
    const badLocal = createMemoryStorage()
    const badStore = makeUiStore(badLocal, createMemoryStorage())
    badStore.set({ owner: 'host', key: 'profiles-category-tab', scopeKey: 'primary' }, 'invalid-tab', { tier: 'local' })
    const mBad = await mountTracked(renderCenter(makeUiStore(badLocal, createMemoryStorage()), false))
    assert.ok(activeTabText(mBad.host).includes('All'), 'corrupted category tab falls back to All')
    mBad.unmount()
  })

  test('ModelCenter persists statusTab (local) and query (session) with primary/split isolation', async () => {
    const providers = [
      { id: 'openai', name: 'OpenAI', configured: true, modelsCount: 2 },
      { id: 'anthropic', name: 'Anthropic', configured: false, modelsCount: 0 },
    ]
    const appStore = makeTrackedAppStore({ primaryTarget: { kind: 'models' }, rightTarget: { kind: 'models' } })
    await assertCenterPersistence({
      render: (uiStore, isSplit) =>
        e(
          HostStoreProviders,
          { value: appStore },
          e(UiStateProvider, { store: uiStore }, e(ModelCenter, { isSplit, inlineDrawer: true, providers })),
        ),
      pillLabel: 'Configured',
      query: 'OpenAI',
    })
  })

  test('SkillCenter persists activeTab (local) and query (session) with primary/split isolation', async () => {
    const skills: SkillSummary[] = [
      { id: 'builtin-skill', name: 'Builtin Skill', description: 'Built-in helper', source: 'data', references: [] },
      { id: 'core-skill', name: 'Core Skill', description: 'Core tool', managedByPlugin: 'core:conversation',
        references: [] },
    ]
    const appStore = makeTrackedAppStore({ skills, primaryTarget: { kind: 'skills' }, rightTarget: { kind: 'skills' } })
    const kitsTransport = { listKits: async () => ({ kits: [] }) }
    await assertCenterPersistence({
      render: (uiStore, isSplit) =>
        e(
          HostStoreProviders,
          { value: appStore },
          e(UiStateProvider, { store: uiStore }, e(SkillCenter, { isSplit, inlineDrawer: true, kitsTransport })),
        ),
      pillLabel: 'Built-in',
      query: 'helper',
    })
  })

  test('NodeCenter persists activeTab (local) and query (session) with primary/split isolation', async () => {
    const nodes: NodeInfo[] = [
      { id: 'local', kind: 'local', online: true },
      { id: 'gpu-1', kind: 'byom', online: false },
    ]
    const appStore = makeTrackedAppStore({ nodes, primaryTarget: { kind: 'nodes' }, rightTarget: { kind: 'nodes' } })
    await assertCenterPersistence({
      render: (uiStore, isSplit) =>
        e(
          HostStoreProviders,
          { value: appStore },
          e(UiStateProvider, { store: uiStore }, e(NodeCenter, { isSplit, inlineDrawer: true })),
        ),
      pillLabel: 'Remote',
      query: 'gpu',
    })
  })

  test('PluginCenter persists statusFilter & coreFilter (local) and query & coreQuery (session) with primary/split isolation', async () => {
    const local = createMemoryStorage()
    const session = createMemoryStorage()
    const plugins: PluginSummary[] = [
      { id: 'builtin:notes', name: 'Notes', enabled: true, status: 'active', hooks: [], actions: [], tools: [] },
      { id: 'builtin:demo', name: 'Demo', enabled: false, status: 'disabled', hooks: [], actions: [], tools: [] },
    ]
    const appStorePlugins = makeTrackedAppStore({
      plugins,
      primaryTarget: { kind: 'plugins' },
      rightTarget: { kind: 'plugins' },
    })
    const appStoreCore = makeTrackedAppStore({
      plugins,
      primaryTarget: { kind: 'plugins', tab: 'core' },
      rightTarget: { kind: 'plugins', tab: 'core' },
    })
    const renderCenter = (uiStore: UiStateStore, store = appStorePlugins, isSplit = false) =>
      e(
        HostStoreProviders,
        { value: store },
        e(UiStateProvider, { store: uiStore }, e(PluginCenter, { isSplit, inlineDrawer: true })),
      )

    const uiStore1 = makeUiStore(local, session)
    const m1 = await mountTracked(renderCenter(uiStore1, appStorePlugins))
    await selectPillAndSearch(m1.host, 'Disabled', 'Demo')
    m1.unmount()

    const mCore1 = await mountTracked(renderCenter(uiStore1, appStoreCore))
    await selectPillAndSearch(mCore1.host, 'Managed skills', 'core-search')
    mCore1.unmount()

    const mSplit = await mountTracked(renderCenter(uiStore1, appStorePlugins, true))
    assert.ok(activeTabText(mSplit.host).includes('All'))
    assert.equal(searchInputValue(mSplit.host), '')
    mSplit.unmount()

    const uiStoreRefresh = makeUiStore(local, session)
    for (const [store, pill, query] of [
      [appStorePlugins, 'Disabled', 'Demo'],
      [appStoreCore, 'Managed skills', 'core-search'],
    ] as const) {
      const m = await mountTracked(renderCenter(uiStoreRefresh, store))
      assert.ok(activeTabText(m.host).includes(pill))
      assert.equal(searchInputValue(m.host), query)
      m.unmount()
    }

    const uiStoreCold = makeUiStore(local, createMemoryStorage())
    for (const [store, pill] of [
      [appStorePlugins, 'Disabled'],
      [appStoreCore, 'Managed skills'],
    ] as const) {
      const m = await mountTracked(renderCenter(uiStoreCold, store))
      assert.ok(activeTabText(m.host).includes(pill))
      assert.equal(searchInputValue(m.host), '')
      m.unmount()
    }
  })
})
