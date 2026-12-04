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
import { afterEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, NodeInfo, PluginSummary, Profile, SkillSummary } from '@helmx/protocol'
import {
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  type UiStateStorageLike,
} from '@helmx/ui'
import {
  ensureHappyDom,
  mountDomRoot,
  resetHappyDom,
  typeIntoControl,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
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

interface MemoryStorage extends UiStateStorageLike {
  readonly data: Map<string, string>
}

function createMemoryStorage(): MemoryStorage {
  const data = new Map<string, string>()
  return {
    data,
    get length() {
      return data.size
    },
    key(index: number): string | null {
      return [...data.keys()][index] ?? null
    },
    getItem(key: string): string | null {
      return data.get(key) ?? null
    },
    setItem(key: string, value: string): void {
      data.set(key, value)
    },
    removeItem(key: string): void {
      data.delete(key)
    },
  }
}

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Conversation ${id}`,
    profileId: 'assistant',
    tags: [],
    cwd: '/workspace',
    model: 'openai/gpt-5',
    thinkingLevel: 'off',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1_000 + id,
    updatedAt: 2_000 + id,
    ...overrides,
  }
}

const createdMounts: MountedDomRoot[] = []
const createdAppStores: Array<ReturnType<typeof makeTestStore>> = []
const createdUiStores: UiStateStore[] = []

function makeUiStore(
  local: UiStateStorageLike = createMemoryStorage(),
  session: UiStateStorageLike = createMemoryStorage(),
): UiStateStore {
  const store = new UiStateStore({
    localStorage: local,
    sessionStorage: session,
    autoBindUnload: false,
  })
  createdUiStores.push(store)
  return store
}

function makeTrackedAppStore(overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({
    locale: 'en',
    ...overrides,
  })
  createdAppStores.push(store)
  return store
}

async function mountTracked(element: React.ReactElement): Promise<MountedDomRoot> {
  const root = await mountDomRoot(element)
  createdMounts.push(root)
  return root
}

function cleanup(): void {
  while (createdMounts.length > 0) {
    createdMounts.pop()!.unmount()
  }
  while (createdAppStores.length > 0) {
    createdAppStores.pop()!.dispose()
  }
  while (createdUiStores.length > 0) {
    createdUiStores.pop()!.dispose()
  }
  resetHappyDom()
}

function clickRadixTab(el: HTMLElement): void {
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
  el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
  el.click()
}

// ---------------------------------------------------------------------------
// 1. Sidebar & Overview collapsible groups + expanded trees
// ---------------------------------------------------------------------------

describe('Sidebar & Overview collapse and tree expansion persistence', () => {
  afterEach(cleanup, { timeout: 60_000 })

  test('parsePositiveIntArray validates strictly and deduplicates valid positive safe integers', { timeout: 60_000 }, () => {
    assert.deepEqual(parsePositiveIntArray([1, 2, 1, 5]), [1, 2, 5])
    assert.deepEqual(parsePositiveIntArray([]), [])
    assert.equal(parsePositiveIntArray('not-array'), undefined)
    assert.equal(parsePositiveIntArray([0]), undefined)
    assert.equal(parsePositiveIntArray([-3]), undefined)
    assert.equal(parsePositiveIntArray([1.5]), undefined)
    assert.equal(parsePositiveIntArray(['1']), undefined)
  })

  test('useCollapsibleGroups persists when persistKey provided and stays local when omitted', { timeout: 60_000 }, async () => {
    const local = createMemoryStorage()
    const uiStore1 = makeUiStore(local)
    let latestPersisted: UseCollapsibleGroupsResult | null = null
    let latestLocal: UseCollapsibleGroupsResult | null = null

    function Probe({ query, scopeKey }: { query: string; scopeKey: string }): React.ReactNode {
      latestPersisted = useCollapsibleGroups(query, { persistKey: 'test-groups', tier: 'local' })
      latestLocal = useCollapsibleGroups(query)
      return e('span', { 'data-scope': scopeKey })
    }

    const mounted = await mountTracked(
      e(
        UiStateProvider,
        { store: uiStore1 },
        e(UiStateScope, { scopeKey: 's1' }, e(Probe, { query: '', scopeKey: 's1' })),
      ),
    )

    act(() => {
      latestPersisted!.toggleGroupCollapsed('running')
      latestLocal!.toggleGroupCollapsed('quiet')
    })
    assert.equal(latestPersisted!.activeCollapsedKeys.has('running'), true)
    assert.equal(latestLocal!.activeCollapsedKeys.has('quiet'), true)

    // Active search temporarily expands without losing persisted collapsed keys
    await mounted.rerender(
      e(
        UiStateProvider,
        { store: uiStore1 },
        e(UiStateScope, { scopeKey: 's1' }, e(Probe, { query: 'needle', scopeKey: 's1' })),
      ),
    )
    assert.equal(latestPersisted!.activeCollapsedKeys.has('running'), false)

    // Ancestor UiStateScope change must NOT reset unpersisted local state
    await mounted.rerender(
      e(
        UiStateProvider,
        { store: uiStore1 },
        e(UiStateScope, { scopeKey: 's2' }, e(Probe, { query: '', scopeKey: 's2' })),
      ),
    )
    assert.equal(latestLocal!.activeCollapsedKeys.has('quiet'), true, 'unpersisted groups unaffected by UiStateScope')
    mounted.unmount()

    // Fresh store on same localStorage restores persisted collapsed groups for scope s1
    const uiStore2 = makeUiStore(local)
    await mountTracked(
      e(
        UiStateProvider,
        { store: uiStore2 },
        e(UiStateScope, { scopeKey: 's1' }, e(Probe, { query: '', scopeKey: 's1' })),
      ),
    )
    assert.equal(latestPersisted!.activeCollapsedKeys.has('running'), true)
    assert.equal(latestLocal!.activeCollapsedKeys.has('quiet'), false)
  })

  test('SidebarConversationList persists collapsed groups (local) and expanded trees (session)', { timeout: 60_000 }, async () => {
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

    const uiStore1 = makeUiStore(local, session)
    const m1 = await mountTracked(renderSidebar(uiStore1))

    // Expand tree root #10 to show quiet descendants
    const subToggle = m1.host.querySelector<HTMLButtonElement>('.sidebar-overview-desc-toggle')
    assert.ok(subToggle !== null, 'descendant toggle button exists')
    assert.equal(subToggle.getAttribute('aria-expanded'), 'false')
    await act(async () => {
      subToggle.click()
    })
    assert.equal(
      m1.host.querySelector<HTMLButtonElement>('.sidebar-overview-desc-toggle')?.getAttribute('aria-expanded'),
      'true',
    )

    // Collapse the group section
    const sectionToggle = m1.host.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')
    assert.ok(sectionToggle !== null, 'section collapse button exists')
    assert.equal(sectionToggle.getAttribute('aria-expanded'), 'true')
    await act(async () => {
      sectionToggle.click()
    })
    assert.equal(
      m1.host.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')?.getAttribute('aria-expanded'),
      'false',
    )
    m1.unmount()

    // F5 refresh: new UiStateStore sharing SAME session + local -> BOTH group collapse and expanded tree survive
    const uiStoreRefresh = makeUiStore(local, session)
    const m2 = await mountTracked(renderSidebar(uiStoreRefresh))
    const sectionToggle2 = m2.host.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')
    assert.ok(sectionToggle2 !== null)
    assert.equal(sectionToggle2.getAttribute('aria-expanded'), 'false', 'collapsed group restored after F5')
    await act(async () => {
      sectionToggle2.click()
    })
    assert.equal(
      m2.host.querySelector<HTMLButtonElement>('.sidebar-overview-desc-toggle')?.getAttribute('aria-expanded'),
      'true',
      'expanded tree restored from sessionStorage after F5',
    )
    await act(async () => {
      m2.host.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!.click()
    })
    m2.unmount()

    // Cold boot: SAME localStorage, FRESH sessionStorage -> group collapse persists (local), tree expansion resets (session)
    const uiStoreCold = makeUiStore(local, createMemoryStorage())
    const m3 = await mountTracked(renderSidebar(uiStoreCold))
    const sectionToggle3 = m3.host.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')
    assert.ok(sectionToggle3 !== null)
    assert.equal(sectionToggle3.getAttribute('aria-expanded'), 'false', 'collapsed group persists across cold boot')
    await act(async () => {
      sectionToggle3.click()
    })
    assert.equal(
      m3.host.querySelector<HTMLButtonElement>('.sidebar-overview-desc-toggle')?.getAttribute('aria-expanded'),
      'false',
      'expanded tree resets on fresh sessionStorage',
    )
    m3.unmount()
  })

  test('ConversationOverview persists collapsed groups (local) and expanded cards (session) with primary/split isolation', { timeout: 60_000 }, async () => {
    const local = createMemoryStorage()
    const session = createMemoryStorage()
    const profiles: Profile[] = [{ id: 'assistant', name: 'Assistant' }]
    const conversations: ConversationSummary[] = [
      makeConv(20, { title: 'Running Root', status: 'working', updatedAt: 6000 }),
      makeConv(30, { title: 'Quiet Root', status: 'idle', updatedAt: 5000 }),
      makeConv(31, { title: 'Quiet Child', parentConversationId: 30, status: 'idle', updatedAt: 5100 }),
    ]
    const appStore = makeTrackedAppStore({
      profiles,
      conversations,
      primaryTarget: { kind: 'overview' },
      rightTarget: { kind: 'overview' },
    })

    const renderOverview = (uiStore: UiStateStore, isSplit: boolean) =>
      e(
        HostStoreProviders,
        { value: appStore },
        e(UiStateProvider, { store: uiStore }, e(ConversationOverview, { isSplit })),
      )

    const uiStore1 = makeUiStore(local, session)
    const mPrimary = await mountTracked(renderOverview(uiStore1, false))

    // Expand quiet card #30's descendants
    const expandBtn = mPrimary.host.querySelector<HTMLButtonElement>('.overview-card-quiet .overview-chip-more')
    assert.ok(expandBtn !== null, 'overview quiet card descendant toggle exists')
    await act(async () => {
      expandBtn.click()
    })
    assert.ok(
      mPrimary.host.querySelector('.overview-card-quiet .overview-chip-more[aria-expanded="true"]') !== null,
      'overview card descendants expanded',
    )

    // Collapse the running section in primary overview
    const runningToggle = mPrimary.host.querySelector<HTMLButtonElement>(
      '.overview-section-running .screen-section-toggle',
    )
    assert.ok(runningToggle !== null, 'running section toggle exists')
    assert.equal(runningToggle.getAttribute('aria-expanded'), 'true')
    await act(async () => {
      runningToggle.click()
    })
    assert.equal(
      mPrimary.host.querySelector<HTMLButtonElement>('.overview-section-running .screen-section-toggle')?.getAttribute('aria-expanded'),
      'false',
    )
    mPrimary.unmount()

    // Split overview stays completely isolated from primary overview
    const mSplit = await mountTracked(renderOverview(uiStore1, true))
    assert.equal(
      mSplit.host.querySelector<HTMLButtonElement>('.overview-section-running .screen-section-toggle')?.getAttribute('aria-expanded'),
      'true',
      'split overview running section remains expanded',
    )
    assert.ok(
      mSplit.host.querySelector('.overview-card-quiet .overview-chip-more[aria-expanded="false"]') !== null,
      'split overview card remains collapsed',
    )
    mSplit.unmount()

    // F5 refresh on primary overview: both collapsed section and expanded card survive
    const uiStoreRefresh = makeUiStore(local, session)
    const mPrimaryRefresh = await mountTracked(renderOverview(uiStoreRefresh, false))
    assert.equal(
      mPrimaryRefresh.host.querySelector<HTMLButtonElement>('.overview-section-running .screen-section-toggle')?.getAttribute('aria-expanded'),
      'false',
      'primary overview collapsed group restored after F5',
    )
    assert.ok(
      mPrimaryRefresh.host.querySelector('.overview-card-quiet .overview-chip-more[aria-expanded="true"]') !== null,
      'primary overview expanded card restored from sessionStorage after F5',
    )
    mPrimaryRefresh.unmount()

    // Cold boot (fresh sessionStorage, same localStorage): collapsed group stays, expanded card resets
    const uiStoreCold = makeUiStore(local, createMemoryStorage())
    const mPrimaryCold = await mountTracked(renderOverview(uiStoreCold, false))
    assert.equal(
      mPrimaryCold.host.querySelector<HTMLButtonElement>('.overview-section-running .screen-section-toggle')?.getAttribute('aria-expanded'),
      'false',
      'primary overview collapsed group survives cold boot',
    )
    assert.ok(
      mPrimaryCold.host.querySelector('.overview-card-quiet .overview-chip-more[aria-expanded="false"]') !== null,
      'primary overview expanded card resets on fresh sessionStorage',
    )
    mPrimaryCold.unmount()
  })
})

// ---------------------------------------------------------------------------
// 2. Five Settings Centers
// ---------------------------------------------------------------------------

describe('Five Settings Centers filter (local) and search (session) persistence', () => {
  afterEach(cleanup, { timeout: 60_000 })

  test('ProfileCenter persists category tab (local), profile & template queries (session), isolates primary vs split, and rejects corrupted storage', { timeout: 60_000 }, async () => {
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

    const renderCenter = (uiStore: UiStateStore, isSplit = false) =>
      e(
        HostStoreProviders,
        { value: appStore },
        e(UiStateProvider, { store: uiStore }, e(ProfileCenter, { isSplit, inlineDrawer: true })),
      )

    const uiStore1 = makeUiStore(local, session)
    const m1 = await mountTracked(renderCenter(uiStore1, false))

    // Select "Custom" category pill & enter profile query
    const tabs = [...m1.host.querySelectorAll<HTMLButtonElement>('.helmx-tabs-pills [role="tab"]')]
    const customTab = tabs.find((tab) => tab.textContent?.includes('Custom'))
    assert.ok(customTab !== undefined, 'Custom category tab exists')
    await act(async () => {
      clickRadixTab(customTab)
    })
    assert.equal(customTab.getAttribute('aria-selected'), 'true')

    const searchInput = m1.host.querySelector<HTMLInputElement>('input[type="text"]')
    assert.ok(searchInput !== null)
    await act(async () => {
      typeIntoControl(searchInput, 'Builder')
    })
    assert.equal(searchInput.value, 'Builder')
    m1.unmount()

    // Switch to templates tab and set templateQuery
    const appStoreTemplates = makeTrackedAppStore({
      profiles,
      templates,
      primaryTarget: { kind: 'profiles', tab: 'templates' },
    })
    const mTpl = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStoreTemplates },
        e(UiStateProvider, { store: uiStore1 }, e(ProfileCenter, { isSplit: false, inlineDrawer: true })),
      ),
    )
    const tplInput = mTpl.host.querySelector<HTMLInputElement>('input[type="text"]')
    assert.ok(tplInput !== null)
    await act(async () => {
      typeIntoControl(tplInput, 'Changelog')
    })
    assert.equal(tplInput.value, 'Changelog')
    mTpl.unmount()

    // Split ProfileCenter is completely isolated
    const mSplit = await mountTracked(renderCenter(uiStore1, true))
    const splitSelectedTab = mSplit.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')
    assert.ok(splitSelectedTab !== null)
    assert.ok(splitSelectedTab.textContent?.includes('All'), 'split center keeps default All tab')
    assert.equal(mSplit.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '', 'split center keeps empty query')
    mSplit.unmount()

    // F5 refresh (same session + local): both filter pill and queries restore
    const uiStoreRefresh = makeUiStore(local, session)
    const mRefresh = await mountTracked(renderCenter(uiStoreRefresh, false))
    const selectedAfterRefresh = mRefresh.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')
    assert.ok(selectedAfterRefresh?.textContent?.includes('Custom'), 'category tab restored on F5')
    assert.equal(mRefresh.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, 'Builder', 'query restored on F5')
    mRefresh.unmount()

    const mTplRefresh = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStoreTemplates },
        e(UiStateProvider, { store: uiStoreRefresh }, e(ProfileCenter, { isSplit: false, inlineDrawer: true })),
      ),
    )
    assert.equal(mTplRefresh.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, 'Changelog', 'templateQuery restored on F5')
    mTplRefresh.unmount()

    // Cold boot (fresh session, same local): category pill persists, queries clear!
    const uiStoreCold = makeUiStore(local, createMemoryStorage())
    const mCold = await mountTracked(renderCenter(uiStoreCold, false))
    const selectedCold = mCold.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')
    assert.ok(selectedCold?.textContent?.includes('Custom'), 'category tab persists in localStorage across cold boot')
    assert.equal(mCold.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '', 'search query clears on fresh sessionStorage')
    mCold.unmount()

    // Corrupted localStorage tab value safely falls back to 'all'
    const badLocal = createMemoryStorage()
    const badStore = makeUiStore(badLocal, createMemoryStorage())
    badStore.set({ owner: 'host', key: 'profiles-category-tab', scopeKey: 'primary' }, 'invalid-tab', { tier: 'local' })
    const badStoreReload = makeUiStore(badLocal, createMemoryStorage())
    const mBad = await mountTracked(renderCenter(badStoreReload, false))
    assert.ok(
      mBad.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('All'),
      'corrupted category tab falls back to All',
    )
    mBad.unmount()
  })

  test('ModelCenter persists statusTab (local) and query (session) with primary/split isolation', { timeout: 60_000 }, async () => {
    const local = createMemoryStorage()
    const session = createMemoryStorage()
    const customProviders = [
      { id: 'openai', name: 'OpenAI', configured: true, modelsCount: 2 },
      { id: 'anthropic', name: 'Anthropic', configured: false, modelsCount: 0 },
    ]
    const appStore = makeTrackedAppStore({
      primaryTarget: { kind: 'models' },
      rightTarget: { kind: 'models' },
    })
    const renderCenter = (uiStore: UiStateStore, isSplit = false) =>
      e(
        HostStoreProviders,
        { value: appStore },
        e(
          UiStateProvider,
          { store: uiStore },
          e(ModelCenter, { isSplit, inlineDrawer: true, providers: customProviders }),
        ),
      )

    const uiStore1 = makeUiStore(local, session)
    const m1 = await mountTracked(renderCenter(uiStore1, false))
    const configuredTab = [...m1.host.querySelectorAll<HTMLButtonElement>('.helmx-tabs-pills [role="tab"]')].find((tab) =>
      tab.textContent?.includes('Configured'),
    )
    assert.ok(configuredTab !== undefined)
    await act(async () => {
      clickRadixTab(configuredTab)
    })
    const input = m1.host.querySelector<HTMLInputElement>('input[type="text"]')
    assert.ok(input !== null)
    await act(async () => {
      typeIntoControl(input, 'OpenAI')
    })
    m1.unmount()

    // Split stays isolated
    const mSplit = await mountTracked(renderCenter(uiStore1, true))
    assert.ok(mSplit.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('All'))
    assert.equal(mSplit.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '')
    mSplit.unmount()

    // F5 refresh keeps both
    const uiStoreRefresh = makeUiStore(local, session)
    const mRefresh = await mountTracked(renderCenter(uiStoreRefresh, false))
    assert.ok(mRefresh.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('Configured'))
    assert.equal(mRefresh.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, 'OpenAI')
    mRefresh.unmount()

    // Cold boot keeps statusTab, clears query
    const uiStoreCold = makeUiStore(local, createMemoryStorage())
    const mCold = await mountTracked(renderCenter(uiStoreCold, false))
    assert.ok(mCold.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('Configured'))
    assert.equal(mCold.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '')
    mCold.unmount()
  })

  test('SkillCenter persists activeTab (local) and query (session) with primary/split isolation', { timeout: 60_000 }, async () => {
    const local = createMemoryStorage()
    const session = createMemoryStorage()
    const skills: SkillSummary[] = [
      { id: 'builtin-skill', name: 'Builtin Skill', description: 'Built-in helper', source: 'data', references: [] },
      { id: 'core-skill', name: 'Core Skill', description: 'Core tool', managedByPlugin: 'core:conversation', references: [] },
    ]
    const appStore = makeTrackedAppStore({
      skills,
      primaryTarget: { kind: 'skills' },
      rightTarget: { kind: 'skills' },
    })
    const kitsTransport = { listKits: async () => ({ kits: [] }) }
    const renderCenter = (uiStore: UiStateStore, isSplit = false) =>
      e(
        HostStoreProviders,
        { value: appStore },
        e(
          UiStateProvider,
          { store: uiStore },
          e(SkillCenter, { isSplit, inlineDrawer: true, kitsTransport }),
        ),
      )

    const uiStore1 = makeUiStore(local, session)
    const m1 = await mountTracked(renderCenter(uiStore1, false))
    const builtinTab = [...m1.host.querySelectorAll<HTMLButtonElement>('.helmx-tabs-pills [role="tab"]')].find((tab) =>
      tab.textContent?.includes('Built-in'),
    )
    assert.ok(builtinTab !== undefined)
    await act(async () => {
      clickRadixTab(builtinTab)
    })
    const input = m1.host.querySelector<HTMLInputElement>('input[type="text"]')
    assert.ok(input !== null)
    await act(async () => {
      typeIntoControl(input, 'helper')
    })
    m1.unmount()

    // Split stays isolated
    const mSplit = await mountTracked(renderCenter(uiStore1, true))
    assert.ok(mSplit.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('All'))
    assert.equal(mSplit.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '')
    mSplit.unmount()

    // F5 refresh keeps both
    const uiStoreRefresh = makeUiStore(local, session)
    const mRefresh = await mountTracked(renderCenter(uiStoreRefresh, false))
    assert.ok(mRefresh.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('Built-in'))
    assert.equal(mRefresh.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, 'helper')
    mRefresh.unmount()

    // Cold boot keeps activeTab, clears query
    const uiStoreCold = makeUiStore(local, createMemoryStorage())
    const mCold = await mountTracked(renderCenter(uiStoreCold, false))
    assert.ok(mCold.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('Built-in'))
    assert.equal(mCold.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '')
    mCold.unmount()
  })

  test('NodeCenter persists activeTab (local) and query (session) with primary/split isolation', { timeout: 60_000 }, async () => {
    const local = createMemoryStorage()
    const session = createMemoryStorage()
    const nodes: NodeInfo[] = [
      { id: 'local', kind: 'local', online: true },
      { id: 'gpu-1', kind: 'byom', online: false },
    ]
    const appStore = makeTrackedAppStore({
      nodes,
      primaryTarget: { kind: 'nodes' },
      rightTarget: { kind: 'nodes' },
    })
    const renderCenter = (uiStore: UiStateStore, isSplit = false) =>
      e(
        HostStoreProviders,
        { value: appStore },
        e(UiStateProvider, { store: uiStore }, e(NodeCenter, { isSplit, inlineDrawer: true })),
      )

    const uiStore1 = makeUiStore(local, session)
    const m1 = await mountTracked(renderCenter(uiStore1, false))
    const remoteTab = [...m1.host.querySelectorAll<HTMLButtonElement>('.helmx-tabs-pills [role="tab"]')].find((tab) =>
      tab.textContent?.includes('Remote'),
    )
    assert.ok(remoteTab !== undefined)
    await act(async () => {
      clickRadixTab(remoteTab)
    })
    const input = m1.host.querySelector<HTMLInputElement>('input[type="text"]')
    assert.ok(input !== null)
    await act(async () => {
      typeIntoControl(input, 'gpu')
    })
    m1.unmount()

    // Split stays isolated
    const mSplit = await mountTracked(renderCenter(uiStore1, true))
    assert.ok(mSplit.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('All'))
    assert.equal(mSplit.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '')
    mSplit.unmount()

    // F5 refresh keeps both
    const uiStoreRefresh = makeUiStore(local, session)
    const mRefresh = await mountTracked(renderCenter(uiStoreRefresh, false))
    assert.ok(mRefresh.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('Remote'))
    assert.equal(mRefresh.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, 'gpu')
    mRefresh.unmount()

    // Cold boot keeps activeTab, clears query
    const uiStoreCold = makeUiStore(local, createMemoryStorage())
    const mCold = await mountTracked(renderCenter(uiStoreCold, false))
    assert.ok(mCold.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('Remote'))
    assert.equal(mCold.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '')
    mCold.unmount()
  })

  test('PluginCenter persists statusFilter & coreFilter (local) and query & coreQuery (session) with primary/split isolation', { timeout: 60_000 }, async () => {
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

    const uiStore1 = makeUiStore(local, session)

    // 1) Plugins tab: statusFilter='disabled', query='Demo'
    const m1 = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStorePlugins },
        e(UiStateProvider, { store: uiStore1 }, e(PluginCenter, { isSplit: false, inlineDrawer: true })),
      ),
    )
    const disabledTab = [...m1.host.querySelectorAll<HTMLButtonElement>('.helmx-tabs-pills [role="tab"]')].find((tab) =>
      tab.textContent?.includes('Disabled'),
    )
    assert.ok(disabledTab !== undefined)
    await act(async () => {
      clickRadixTab(disabledTab)
    })
    const input = m1.host.querySelector<HTMLInputElement>('input[type="text"]')
    assert.ok(input !== null)
    await act(async () => {
      typeIntoControl(input, 'Demo')
    })
    m1.unmount()

    // 2) Core tab: coreFilter='skills', coreQuery='core-search'
    const mCore1 = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStoreCore },
        e(UiStateProvider, { store: uiStore1 }, e(PluginCenter, { isSplit: false, inlineDrawer: true })),
      ),
    )
    const skillsFilterTab = [...mCore1.host.querySelectorAll<HTMLButtonElement>('.helmx-tabs-pills [role="tab"]')].find((tab) =>
      tab.textContent?.includes('Managed skills'),
    )
    assert.ok(skillsFilterTab !== undefined)
    await act(async () => {
      clickRadixTab(skillsFilterTab)
    })
    const coreInput = mCore1.host.querySelector<HTMLInputElement>('input[type="text"]')
    assert.ok(coreInput !== null)
    await act(async () => {
      typeIntoControl(coreInput, 'core-search')
    })
    mCore1.unmount()

    // Split stays isolated on both tabs
    const mSplit = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStorePlugins },
        e(UiStateProvider, { store: uiStore1 }, e(PluginCenter, { isSplit: true, inlineDrawer: true })),
      ),
    )
    assert.ok(mSplit.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('All'))
    assert.equal(mSplit.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '')
    mSplit.unmount()

    // F5 refresh restores both filter pills and both queries
    const uiStoreRefresh = makeUiStore(local, session)
    const mRefresh = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStorePlugins },
        e(UiStateProvider, { store: uiStoreRefresh }, e(PluginCenter, { isSplit: false, inlineDrawer: true })),
      ),
    )
    assert.ok(mRefresh.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('Disabled'))
    assert.equal(mRefresh.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, 'Demo')
    mRefresh.unmount()

    const mCoreRefresh = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStoreCore },
        e(UiStateProvider, { store: uiStoreRefresh }, e(PluginCenter, { isSplit: false, inlineDrawer: true })),
      ),
    )
    assert.ok(mCoreRefresh.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('Managed skills'))
    assert.equal(mCoreRefresh.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, 'core-search')
    mCoreRefresh.unmount()

    // Cold boot keeps statusFilter & coreFilter (local), clears query & coreQuery (session)
    const uiStoreCold = makeUiStore(local, createMemoryStorage())
    const mCold = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStorePlugins },
        e(UiStateProvider, { store: uiStoreCold }, e(PluginCenter, { isSplit: false, inlineDrawer: true })),
      ),
    )
    assert.ok(mCold.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('Disabled'))
    assert.equal(mCold.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '')
    mCold.unmount()

    const mCoreCold = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStoreCore },
        e(UiStateProvider, { store: uiStoreCold }, e(PluginCenter, { isSplit: false, inlineDrawer: true })),
      ),
    )
    assert.ok(mCoreCold.host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes('Managed skills'))
    assert.equal(mCoreCold.host.querySelector<HTMLInputElement>('input[type="text"]')?.value, '')
    mCoreCold.unmount()
  })
})
