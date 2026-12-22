import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, NodeInfo, PluginSummary, Profile, SkillSummary } from '@helmx/protocol'
import { UiStateProvider, UiStateScope, UiStateStore, type UiStateStorageLike } from '@helmx/ui'
import { actClick, actKey, actType, createMemoryStorage, ensureHappyDom, mountDomRoot, resetHappyDom, type MountedDomRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import { parsePositiveIntArray, useCollapsibleGroups, type UseCollapsibleGroupsResult } from '../src/shell/use-collapsible-groups.js'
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
  makeConversation(id, { title: `Conversation ${id}`, model: 'openai/gpt-5', thinkingLevel: 'off', completionSeq: 0, createdAt: 1_000 + id, updatedAt: 2_000 + id, ...overrides })

const createdMounts: MountedDomRoot[] = []
const createdAppStores: Array<ReturnType<typeof makeTestStore>> = []
const createdUiStores: UiStateStore[] = []

const makeUiStore = (local: UiStateStorageLike = createMemoryStorage(), session: UiStateStorageLike = createMemoryStorage()) => {
  const s = new UiStateStore({ localStorage: local, sessionStorage: session, autoBindUnload: false })
  createdUiStores.push(s)
  return s
}
const makeAppStore = (overrides: TestStoreOverrides = {}) => {
  const s = makeTestStore({ locale: 'en', ...overrides })
  createdAppStores.push(s)
  return s
}
const mountTracked = async (el: React.ReactElement) => {
  const r = await mountDomRoot(el)
  createdMounts.push(r)
  return r
}
const wrapHosted = (appStore: ReturnType<typeof makeTestStore>, uiStore: UiStateStore, child: React.ReactElement) =>
  e(HostStoreProviders, { value: appStore }, e(UiStateProvider, { store: uiStore }, child))

function cleanup(): void {
  while (createdMounts.length > 0) createdMounts.pop()!.unmount()
  while (createdAppStores.length > 0) createdAppStores.pop()!.dispose()
  while (createdUiStores.length > 0) createdUiStores.pop()!.dispose()
  resetHappyDom()
}

const activeTabText = (host: HTMLElement) =>
  host.querySelector<HTMLButtonElement>('.helmx-tabs-pills [role="tab"][aria-selected="true"]')?.textContent ?? ''
const searchInputValue = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[type="text"]')?.value

async function selectPillAndSearch(host: HTMLElement, pillLabel: string, query: string): Promise<void> {
  const tab = [...host.querySelectorAll<HTMLButtonElement>('.helmx-tabs-pills [role="tab"]')].find((t) => t.textContent?.includes(pillLabel))!
  assert.ok(tab !== undefined, `${pillLabel} tab exists`)
  await act(async () => {
    tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    tab.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
    tab.click()
  })
  assert.equal(tab.getAttribute('aria-selected'), 'true')
  const input = host.querySelector<HTMLInputElement>('input[type="text"]')!
  assert.ok(input !== null)
  await actType(input, query)
  assert.equal(input.value, query)
}

async function assertCenterPersistence(render: (uiStore: UiStateStore, isSplit: boolean) => React.ReactElement, pillLabel: string, query: string): Promise<void> {
  const local = createMemoryStorage(), session = createMemoryStorage()
  const uiStore1 = makeUiStore(local, session)
  const m1 = await mountTracked(render(uiStore1, false))
  await selectPillAndSearch(m1.host, pillLabel, query)
  m1.unmount()

  const mSplit = await mountTracked(render(uiStore1, true))
  assert.ok(activeTabText(mSplit.host).includes('All') && searchInputValue(mSplit.host) === '')
  mSplit.unmount()

  const mRefresh = await mountTracked(render(makeUiStore(local, session), false))
  assert.ok(activeTabText(mRefresh.host).includes(pillLabel) && searchInputValue(mRefresh.host) === query)
  mRefresh.unmount()

  const mCold = await mountTracked(render(makeUiStore(local, createMemoryStorage()), false))
  assert.ok(activeTabText(mCold.host).includes(pillLabel) && searchInputValue(mCold.host) === '')
  mCold.unmount()
}

describe('Sidebar & Overview collapse and tree expansion persistence', () => {
  afterEach(cleanup)

  test('parsePositiveIntArray & useCollapsibleGroups persistence vs local-only behavior', async () => {
    assert.deepEqual(parsePositiveIntArray([1, 2, 1, 5]), [1, 2, 5])
    assert.deepEqual(parsePositiveIntArray([]), [])
    for (const bad of ['not-array', [0], [-3], [1.5], ['1']]) assert.equal(parsePositiveIntArray(bad), undefined)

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
    act(() => { latestPersisted!.toggleGroupCollapsed('running'); latestLocal!.toggleGroupCollapsed('quiet') })
    assert.ok(latestPersisted!.activeCollapsedKeys.has('running') && latestLocal!.activeCollapsedKeys.has('quiet'))

    await mounted.rerender(wrap(uiStore1, 's1', 'needle'))
    assert.equal(latestPersisted!.activeCollapsedKeys.has('running'), false)
    await mounted.rerender(wrap(uiStore1, 's2', ''))
    assert.equal(latestLocal!.activeCollapsedKeys.has('quiet'), true)
    mounted.unmount()

    await mountTracked(wrap(makeUiStore(local), 's1', ''))
    assert.ok(latestPersisted!.activeCollapsedKeys.has('running') && !latestLocal!.activeCollapsedKeys.has('quiet'))
  })

  test('SidebarConversationList persists collapsed groups (local) and expanded trees (session)', async () => {
    const local = createMemoryStorage(), session = createMemoryStorage()
    const profiles: Profile[] = [{ id: 'assistant', name: 'Assistant' }]
    const conversations = [
      makeConv(10, { title: 'Root Quiet', status: 'idle', updatedAt: 5000 }),
      makeConv(11, { title: 'Child One', parentConversationId: 10, status: 'idle', updatedAt: 5100 }),
      makeConv(12, { title: 'Child Two', parentConversationId: 10, status: 'idle', updatedAt: 5200 }),
    ]
    const appStore = makeAppStore({ profiles, conversations })
    const sidebarView: SidebarStoreView = {
      conversations, profiles, plugins: [], groupedUi: appStore.getGroupedUi(),
      primaryTarget: { kind: 'overview' }, rightTarget: null, rightOpen: false, focusedPanel: 'primary',
      locale: 'en', openTarget: appStore.actions.openTarget, pushNotice: appStore.actions.pushNotice,
    }
    const renderSidebar = (uiStore: UiStateStore) => wrapHosted(appStore, uiStore,
      e(SidebarConversationList, { store: sidebarView, background: new Map() as ConversationBackgroundIndex, viewedConversationIds: new Set([10, 11, 12]) }))
    const descToggle = (h: HTMLElement) => h.querySelector<HTMLButtonElement>('.sidebar-overview-desc-toggle')
    const sectionToggle = (h: HTMLElement) => h.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')

    const m1 = await mountTracked(renderSidebar(makeUiStore(local, session)))
    assert.equal(descToggle(m1.host)!.getAttribute('aria-expanded'), 'false')
    await actClick(descToggle(m1.host)!)
    assert.equal(descToggle(m1.host)?.getAttribute('aria-expanded'), 'true')
    assert.equal(sectionToggle(m1.host)!.getAttribute('aria-expanded'), 'true')
    await actClick(sectionToggle(m1.host)!)
    assert.equal(sectionToggle(m1.host)?.getAttribute('aria-expanded'), 'false')
    m1.unmount()

    const m2 = await mountTracked(renderSidebar(makeUiStore(local, session)))
    assert.equal(sectionToggle(m2.host)?.getAttribute('aria-expanded'), 'false')
    await actClick(sectionToggle(m2.host)!)
    assert.equal(descToggle(m2.host)?.getAttribute('aria-expanded'), 'true')
    await actClick(sectionToggle(m2.host)!)
    m2.unmount()

    const m3 = await mountTracked(renderSidebar(makeUiStore(local, createMemoryStorage())))
    assert.equal(sectionToggle(m3.host)?.getAttribute('aria-expanded'), 'false')
    await actClick(sectionToggle(m3.host)!)
    assert.equal(descToggle(m3.host)?.getAttribute('aria-expanded'), 'false')
    m3.unmount()
  })

  test('ConversationOverview persists collapsed groups (local) and expanded cards (session) with primary/split isolation', async () => {
    const local = createMemoryStorage(), session = createMemoryStorage()
    const appStore = makeAppStore({
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [
        makeConv(20, { title: 'Running Root', status: 'working', updatedAt: 6000 }),
        makeConv(30, { title: 'Quiet Root', status: 'idle', updatedAt: 5000 }),
        makeConv(31, { title: 'Quiet Child', parentConversationId: 30, status: 'idle', updatedAt: 5100 }),
      ],
      primaryTarget: { kind: 'overview' }, rightTarget: { kind: 'overview' },
    })
    const renderOv = (uiStore: UiStateStore, isSplit: boolean) => wrapHosted(appStore, uiStore, e(ConversationOverview, { isSplit }))
    const runToggle = (h: HTMLElement) => h.querySelector<HTMLButtonElement>('.overview-section-running .screen-section-toggle')
    const cardExpanded = (h: HTMLElement) => h.querySelector<HTMLButtonElement>('.overview-card-quiet .overview-chip-more')?.getAttribute('aria-expanded')

    const uiStore1 = makeUiStore(local, session)
    const m1 = await mountTracked(renderOv(uiStore1, false))
    await actClick(m1.host.querySelector<HTMLButtonElement>('.overview-card-quiet .overview-chip-more')!)
    assert.equal(cardExpanded(m1.host), 'true')
    assert.equal(runToggle(m1.host)!.getAttribute('aria-expanded'), 'true')
    await actClick(runToggle(m1.host)!)
    assert.equal(runToggle(m1.host)?.getAttribute('aria-expanded'), 'false')
    m1.unmount()

    const mSplit = await mountTracked(renderOv(uiStore1, true))
    assert.ok(runToggle(mSplit.host)?.getAttribute('aria-expanded') === 'true' && cardExpanded(mSplit.host) === 'false')
    mSplit.unmount()

    const mRef = await mountTracked(renderOv(makeUiStore(local, session), false))
    assert.ok(runToggle(mRef.host)?.getAttribute('aria-expanded') === 'false' && cardExpanded(mRef.host) === 'true')
    mRef.unmount()

    const mCold = await mountTracked(renderOv(makeUiStore(local, createMemoryStorage()), false))
    assert.ok(runToggle(mCold.host)?.getAttribute('aria-expanded') === 'false' && cardExpanded(mCold.host) === 'false')
    mCold.unmount()
  })
})

describe('Five Settings Centers filter (local) and search (session) persistence', () => {
  afterEach(cleanup)

  test('ProfileCenter persists category tab, profile & template queries, isolates split, and rejects corrupted storage', async () => {
    const local = createMemoryStorage(), session = createMemoryStorage()
    const profiles: Profile[] = [{ id: 'sys-agent', name: 'System Agent', isSystem: true }, { id: 'custom-agent', name: 'Custom Builder' }]
    const templates = [{ id: 'tpl-1', label: 'Bug Report', prompt: 'Describe bug' }, { id: 'tpl-2', label: 'Release Notes', prompt: 'Write changelog' }]
    const appStore = makeAppStore({ profiles, templates, primaryTarget: { kind: 'profiles' }, rightTarget: { kind: 'profiles' } })
    const tplStore = makeAppStore({ profiles, templates, primaryTarget: { kind: 'profiles', tab: 'templates' } })
    const render = (uiStore: UiStateStore, isSplit = false, store = appStore) => wrapHosted(store, uiStore, e(ProfileCenter, { isSplit, inlineDialog: true }))

    const uiStore1 = makeUiStore(local, session)
    const m1 = await mountTracked(render(uiStore1, false))
    await selectPillAndSearch(m1.host, 'Custom', 'Builder')
    m1.unmount()

    const mTpl = await mountTracked(render(uiStore1, false, tplStore))
    await actType(mTpl.host.querySelector<HTMLInputElement>('input[type="text"]')!, 'Changelog')
    mTpl.unmount()

    const mSplit = await mountTracked(render(uiStore1, true))
    assert.ok(activeTabText(mSplit.host).includes('All') && searchInputValue(mSplit.host) === '')
    mSplit.unmount()

    const uiRefresh = makeUiStore(local, session)
    const mRef = await mountTracked(render(uiRefresh, false))
    assert.ok(activeTabText(mRef.host).includes('Custom') && searchInputValue(mRef.host) === 'Builder')
    mRef.unmount()
    const mTplRef = await mountTracked(render(uiRefresh, false, tplStore))
    assert.equal(searchInputValue(mTplRef.host), 'Changelog')
    mTplRef.unmount()

    const mCold = await mountTracked(render(makeUiStore(local, createMemoryStorage()), false))
    assert.ok(activeTabText(mCold.host).includes('Custom') && searchInputValue(mCold.host) === '')
    mCold.unmount()

    const badLocal = createMemoryStorage()
    makeUiStore(badLocal, createMemoryStorage()).set({ owner: 'host', key: 'profiles-category-tab', scopeKey: 'primary' }, 'invalid-tab', { tier: 'local' })
    const mBad = await mountTracked(render(makeUiStore(badLocal, createMemoryStorage()), false))
    assert.ok(activeTabText(mBad.host).includes('All'))
    mBad.unmount()
  })

  test('template rows copy the ID with a separate keyboard action and still open the template drawer', async () => {
    const target = { kind: 'profiles', tab: 'templates' } as const
    const template = { id: 'tpl-report', label: 'Bug Report', prompt: 'Describe bug' }
    const store = makeAppStore({ templates: [template], primaryTarget: target })
    const { host } = await mountTracked(wrapHosted(store, makeUiStore(), e(ProfileCenter, { inlineDialog: true })))
    const row = host.querySelector('[role="listitem"]')
    const select = row?.querySelector<HTMLButtonElement>('button[aria-pressed]')
    const copy = row?.querySelector<HTMLButtonElement>('button[aria-label="Copy"]')
    assert.ok(select && copy)
    assert.equal(select.querySelector('code')?.textContent, template.id)
    assert.equal(select.contains(copy), false)

    const write = vi.spyOn(window.navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    try {
      await act(async () => select.focus())
      await actKey(select, 'ArrowRight')
      assert.ok(document.activeElement === copy)
      await actClick(copy)
      assert.deepEqual(write.mock.calls, [[template.id]])
      assert.equal(select.getAttribute('aria-pressed'), 'false')
      await actKey(copy, 'ArrowLeft')
      assert.ok(document.activeElement === select)
      await actClick(select)
      assert.equal(select.getAttribute('aria-pressed'), 'true')
      assert.deepEqual(store.getNavSlice().primaryTarget, { ...target, templateId: template.id })
    } finally {
      write.mockRestore()
    }
  })

  test('ModelCenter, SkillCenter, and NodeCenter persist filter pills (local) and query (session) with split isolation', async () => {
    const modelStore = makeAppStore({ primaryTarget: { kind: 'models' }, rightTarget: { kind: 'models' } })
    const providers = [{ id: 'openai', name: 'OpenAI', configured: true, modelsCount: 2 }, { id: 'anthropic', name: 'Anthropic', configured: false, modelsCount: 0 }]
    await assertCenterPersistence((ui, isSplit) => wrapHosted(modelStore, ui, e(ModelCenter, { isSplit, inlineDialog: true, providers })), 'Configured', 'OpenAI')

    const skills: SkillSummary[] = [
      { id: 'builtin-skill', name: 'Builtin Skill', description: 'Built-in helper', source: 'data', references: [] },
      { id: 'core-skill', name: 'Core Skill', description: 'Core tool', managedByPlugin: 'core:conversation', references: [] },
    ]
    const skillStore = makeAppStore({ skills, primaryTarget: { kind: 'skills' }, rightTarget: { kind: 'skills' } })
    await assertCenterPersistence((ui, isSplit) => wrapHosted(skillStore, ui, e(SkillCenter, { isSplit, inlineDialog: true, kitsTransport: { listKits: async () => ({ kits: [] }) } })), 'Built-in', 'helper')

    const nodes: NodeInfo[] = [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: false }]
    const nodeStore = makeAppStore({ nodes, primaryTarget: { kind: 'nodes' }, rightTarget: { kind: 'nodes' } })
    await assertCenterPersistence((ui, isSplit) => wrapHosted(nodeStore, ui, e(NodeCenter, { isSplit, inlineDialog: true })), 'Remote', 'gpu')
  })

  test('PluginCenter persists statusFilter & coreFilter (local) and query & coreQuery (session) with primary/split isolation', async () => {
    const local = createMemoryStorage(), session = createMemoryStorage()
    const plugins: PluginSummary[] = [
      { id: 'builtin:notes', name: 'Notes', enabled: true, status: 'active', hooks: [], actions: [], tools: [] },
      { id: 'builtin:demo', name: 'Demo', enabled: false, status: 'disabled', hooks: [], actions: [], tools: [] },
    ]
    const pStore = makeAppStore({ plugins, primaryTarget: { kind: 'plugins' }, rightTarget: { kind: 'plugins' } })
    const cStore = makeAppStore({ plugins, primaryTarget: { kind: 'plugins', tab: 'core' }, rightTarget: { kind: 'plugins', tab: 'core' } })
    const render = (uiStore: UiStateStore, store = pStore, isSplit = false) => wrapHosted(store, uiStore, e(PluginCenter, { isSplit, inlineDialog: true }))

    const uiStore1 = makeUiStore(local, session)
    const m1 = await mountTracked(render(uiStore1, pStore))
    await selectPillAndSearch(m1.host, 'Disabled', 'Demo')
    m1.unmount()
    const mCore = await mountTracked(render(uiStore1, cStore))
    await selectPillAndSearch(mCore.host, 'Managed skills', 'core-search')
    mCore.unmount()

    const mSplit = await mountTracked(render(uiStore1, pStore, true))
    assert.ok(activeTabText(mSplit.host).includes('All') && searchInputValue(mSplit.host) === '')
    mSplit.unmount()

    const uiRef = makeUiStore(local, session)
    for (const [store, pill, q] of [[pStore, 'Disabled', 'Demo'], [cStore, 'Managed skills', 'core-search']] as const) {
      const m = await mountTracked(render(uiRef, store))
      assert.ok(activeTabText(m.host).includes(pill) && searchInputValue(m.host) === q)
      m.unmount()
    }
    const uiCold = makeUiStore(local, createMemoryStorage())
    for (const [store, pill] of [[pStore, 'Disabled'], [cStore, 'Managed skills']] as const) {
      const m = await mountTracked(render(uiCold, store))
      assert.ok(activeTabText(m.host).includes(pill) && searchInputValue(m.host) === '')
      m.unmount()
    }
  })
})
