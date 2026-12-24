/**
 * DOM & integration UI tests for Global Activity Overview:
 * `WorkspaceActivityButton`, `WorkspaceTabBar`,
 * `OmniboxModal` (`activity` scope & Alt+M / Mark all read),
 * `MobileWorkspaceTabControls`, `MobileBottomNav`, and `shellOmniboxModule`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution, Profile } from '@helmx/protocol'
import { actClick, actKey, ensureHappyDom, flushMacrotask, mockMatchMedia, mustQuery, type MockMatchMediaHandle, type MountedDomRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { createEmptyWorkspaceTabsState, type WorkspaceTabsControllerState } from '../src/shell/workspace-tabs-model.js'
import { buildGlobalActivitySummary } from '../src/shell/activity-model.js'
import { shellOmniboxModule } from '../src/shell/omnibox-contributor.js'
import type { HelmxShortcutDetail } from '../src/shell/shortcuts-model.js'
import type { OmniboxDomainBuildContext } from '../src/omnibox/domain-module.js'

ensureHappyDom()
const { ScreenFrame } = await import('@helmx/ui')
const { mountStoreRoot } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { useActiveModal } = await import('../src/lib/store-context.js')
const { WorkspaceActivityButton } = await import('../src/shell/WorkspaceActivityButton.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { MobileBottomNav } = await import('../src/shell/MobileBottomNav.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')

const origInnerWidth = window.innerWidth
let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | undefined
let mmHandle: MockMatchMediaHandle | undefined

function setViewport(width: number, coarse = width <= 860): void {
  mmHandle?.restore()
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  mmHandle = mockMatchMedia((q) => {
    const max = /\(max-width:\s*(\d+)px\)/.exec(q)
    if (max) return width <= Number(max[1])
    const min = /\(min-width:\s*(\d+)px\)/.exec(q)
    if (min) return width >= Number(min[1])
    return q.includes('pointer: coarse') ? coarse : false
  })
}

async function mountWithStore(store: HelmxExternalStore, el: React.ReactElement, tooltip = false): Promise<HTMLElement> {
  mounted?.unmount()
  activeStore = store
  mounted = await mountStoreRoot(store, el, { tooltip })
  return mounted.container
}

const DEFAULT_PROFILES: Profile[] = [
  { id: 'assistant', name: 'Personal Assistant', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
  { id: 'coder', name: 'Coder', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
]
const WORKFLOW_UI: PluginUiContribution[] = [{
  pluginId: 'builtin:workflow', surface: 'screen',
  spec: {
    id: 'library', label: { en: 'Workflows', 'zh-CN': '工作流' }, icon: 'git-branch',
    activity: { doc: 'runs-signal', itemsField: 'activityItems', itemParam: 'run', defaultParams: { tab: 'runs' }, quietNotify: false, markRead: { actionId: 'mark_read', itemIdParam: 'runId', tones: ['done', 'failed'] } },
  },
} as unknown as PluginUiContribution]

const commitLive = async (store: HelmxExternalStore, patch: Record<string, unknown>) => {
  const internal = store as unknown as { getState(): { live: Record<string, unknown> }; commit(p: Record<string, unknown>): void }
  await act(async () => { internal.commit({ live: { ...internal.getState().live, ...patch } }) })
}

const urlOf = (input: RequestInfo | URL) => typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

describe('global-activity-ui', () => {
  beforeAll(() => mountSharedPluginNamespaces({ realHooks: true }))

  afterEach(() => {
    mounted?.unmount(); mounted = undefined
    activeStore?.dispose(); activeStore = undefined
    mmHandle?.restore(); mmHandle = undefined
    document.body.innerHTML = ''
    Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true })
  })

  test('WorkspaceActivityButton & WorkspaceTabBar icon/dot, Omnibox toggle, and focus mode', async () => {
    setViewport(1280, false)
    const store = makeTestStore({
      localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConversation(1, { title: 'Main chat', updatedAt: 100 })], profiles: DEFAULT_PROFILES,
      plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })], uiContributions: WORKFLOW_UI,
      pluginDocs: { 'builtin:workflow/runs-signal': { activityItems: [] } },
    })

    const host = await mountWithStore(store, <WorkspaceTabBar />, true)
    const trigger = mustQuery<HTMLButtonElement>(host, '[data-testid="workspace-activity-trigger"]')
    assert.ok(trigger.classList.contains('is-quiet') && trigger.getAttribute('data-activity-count') === '0' && trigger.textContent?.trim() === '' && trigger.querySelector('.workspace-activity-status') === null)

    await commitLive(store, {
      conversations: [makeConversation(1, { title: 'Main chat', updatedAt: 100 }), makeConversation(2, { title: 'Need review', status: 'blocked', pendingAskCount: 1, updatedAt: 200 })],
      pluginDocs: { 'builtin:workflow/runs-signal': { activityItems: [{ id: 'run-9', title: 'Deploy prod', statusTone: 'working', statusLabel: 'Running', subtitle: 'Step 3/5' }] } },
    })
    assert.ok(trigger.classList.contains('is-active') && trigger.getAttribute('data-activity-count') === '2' && trigger.getAttribute('data-status-tone') === 'blocked' && trigger.textContent?.trim() === '' && trigger.querySelector('.workspace-activity-status') !== null)

    await actClick(trigger); assert.deepEqual(store.getActiveModal(), { kind: 'command-palette', initialScope: 'activity' }); assert.ok(trigger.classList.contains('is-open'))
    await actClick(trigger); assert.equal(store.getActiveModal(), null)

    await mountWithStore(store, <WorkspaceActivityButton />, true)
    await actClick(mustQuery<HTMLButtonElement>(document, '[data-testid="workspace-activity-trigger"]'))
    assert.deepEqual(store.getActiveModal(), { kind: 'command-palette', initialScope: 'activity' })

    await act(async () => { store.actions.setActiveModal(null); store.actions.setFocusMode(true) })
    assert.ok((await mountWithStore(store, <WorkspaceTabBar />, true)).querySelector('.workspace-tab-bar') === null)
    await act(async () => { store.actions.setFocusMode(false) })
  })

  test('OmniboxModal activity scope: pill, tree/plugin preview, single-Esc, persisted pref, Alt+Shift+A, anchor stability & Alt+M dismiss', async () => {
    setViewport(1280, false)
    const fetchedUrls: string[] = []
    const patches: Array<{ url: string; body: Record<string, unknown> }> = []
    const actions: Array<{ url: string; body: Record<string, unknown> }> = []
    let failNextPatch = false

    await withFetchStub(async (input, init) => {
      const url = urlOf(input); const method = (init?.method ?? 'GET').toUpperCase()
      fetchedUrls.push(url)
      if (method === 'PATCH' && url.includes('/api/conversations/')) {
        patches.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
        if (failNextPatch) { failNextPatch = false; return jsonOk({ error: { code: 'cas_conflict', message: 'CAS conflict' } }, 409) }
        return jsonOk({ ok: true })
      }
      if (method === 'POST' && url.includes('/api/actions/')) { actions.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> }); return jsonOk({ cleared: 1 }) }
      if (url.includes('/api/conversations/20?limit=8')) return jsonOk({ entries: [{ id: 1, kind: 'pi.user', data: { text: 'Run integration checks' } }, { id: 2, kind: 'pi.assistant', model: [{ content: 'Blocked awaiting approval for schema drop.' }] }] })
      if (url.includes('/api/conversations/30?limit=8')) return jsonOk({ entries: [{ id: 1, kind: 'pi.assistant', model: [{ content: 'Child #30 crashed during build' }] }] })
      return jsonOk({ items: [], failedPlugins: [], entries: [] })
    }, async () => {
      let closes = 0
      const openOmni = async (s: HelmxExternalStore, initialScope?: 'activity', waitMs = 0) => {
        await mountWithStore(s, <OmniboxModal {...(initialScope ? { initialScope } : {})} onClose={() => { closes += 1 }} />, true)
        if (waitMs > 0) await flushMacrotask(waitMs)
      }

      // 1) Quiet store at 0 count
      const quietStore = makeTestStore({ localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 }, conversations: [makeConversation(1, { title: 'Main chat', updatedAt: 100 })], profiles: DEFAULT_PROFILES })
      await openOmni(quietStore)
      const qTab = mustQuery<HTMLElement>(document, '[data-omnibox-scope="activity"]')
      assert.ok(qTab.querySelector('.omnibox-scope-status-dot') === null && qTab.textContent?.includes('0'))
      await openOmni(quietStore, 'activity')
      assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]') === null && document.body.textContent?.includes('All quiet') && document.body.textContent?.includes('Overview'))
      quietStore.dispose()

      // 2) Active store: split preview, Mod+K Tab single-column, anchor stability, Esc, Alt+P, Alt+Shift+A
      const baseConvs = [
        makeConversation(1, { title: 'Main chat', updatedAt: 100 }),
        makeConversation(2, { title: 'Root migration task', updatedAt: 200 }),
        makeConversation(20, { title: 'Child worker', parentConversationId: 2, status: 'blocked', pendingAskCount: 1, updatedAt: 250, profileId: 'coder', cwd: '/repo/app' }),
      ]
      const store = makeTestStore({
        localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 }, conversations: baseConvs, profiles: DEFAULT_PROFILES,
        plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })], uiContributions: WORKFLOW_UI,
        pluginDocs: { 'builtin:workflow/runs-signal': { activityItems: [{ id: 'run-9', title: 'Deploy prod', statusTone: 'working', statusLabel: 'Running', subtitle: 'Step 3/5: Smoke tests' }] } },
      })

      closes = 0
      await openOmni(store, 'activity', 20)
      assert.ok(mustQuery(document, '[data-omnibox-scope="activity"]').querySelector('.omnibox-scope-status-dot') !== null)
      const prev = mustQuery<HTMLElement>(document, '[data-testid="omnibox-item-preview"]')
      assert.ok(prev.querySelector('[data-testid="omnibox-preview-activity-banner"]') !== null && prev.textContent?.includes('Focused sub-conversation #20') && prev.textContent?.includes('Blocked awaiting approval for schema drop.') && prev.querySelector('.omnibox-preview-turn.is-latest') !== null && fetchedUrls.some((u) => u.includes('/api/conversations/20?limit=8')))

      await openOmni(store)
      assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]') === null)
      await actKey(mustQuery<HTMLInputElement>(document, '.palette-search-box input'), 'Tab'); await flushMacrotask(0)
      assert.ok(document.querySelector('[data-omnibox-scope="activity"]')?.getAttribute('data-state') === 'active' && document.querySelector('[data-testid="omnibox-item-preview"]') === null)

      await openOmni(store, 'activity', 20)
      assert.ok(document.querySelector('[data-omnibox-directory-btn="true"]')?.textContent?.includes('Overview'))
      await commitLive(store, { conversations: [...baseConvs, makeConversation(3, { title: 'Urgent crash', status: 'error', updatedAt: 500 })] })
      await flushMacrotask(10)
      assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]')?.textContent?.includes('Root migration task'))

      const input = mustQuery<HTMLInputElement>(document, '.palette-search-box input')
      await actKey(input, 'ArrowDown'); await flushMacrotask(10)
      const pCard = mustQuery<HTMLElement>(document, '[data-testid="omnibox-item-preview"]')
      assert.ok(pCard.querySelector('[data-testid="omnibox-preview-activity-card"]') !== null && pCard.textContent?.includes('Deploy prod') && pCard.textContent?.includes('Step 3/5: Smoke tests') && pCard.textContent?.includes('Workflows'))

      await actKey(input, 'Escape'); await flushMacrotask(0); assert.equal(closes, 1)
      await openOmni(store, 'activity', 10); assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]') !== null)
      const input2 = mustQuery<HTMLInputElement>(document, '.palette-search-box input')
      await actKey(input2, 'p', { code: 'KeyP', altKey: true }); await flushMacrotask(0)
      assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]') === null)
      await actKey(input2, 'A', { code: 'KeyA', altKey: true, shiftKey: true }); await flushMacrotask(0); assert.equal(closes, 2)

      await openOmni(store)
      await actKey(mustQuery<HTMLInputElement>(document, '.palette-search-box input'), 'A', { code: 'KeyA', altKey: true, shiftKey: true }); await flushMacrotask(0)
      assert.ok(document.querySelector('[data-omnibox-scope="activity"]')?.getAttribute('data-state') === 'active' && document.querySelector('[data-testid="omnibox-item-preview"]') === null)
      store.dispose()

      // 3) Alt+M dismiss on errored child #30, Mark all read on Completed, and 409 rollback
      const pfUi = { pluginId: 'builtin:port-forward', surface: 'screen', spec: { id: 'manager', label: { en: 'Port Forward', 'zh-CN': '端口转发' }, icon: 'network', activity: { doc: 'activity', itemsField: 'items', itemParam: 'edit', quietNotify: false } } } as unknown as PluginUiContribution
      const dStore = makeTestStore({
        localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
        conversations: [
          makeConversation(1, { title: 'Main chat', updatedAt: 100 }),
          makeConversation(3, { title: 'Tree with errored child', updatedAt: 300, stateChangeSeq: 5 }),
          makeConversation(30, { title: 'Failing worker', parentConversationId: 3, status: 'error', lastError: 'Build failed', updatedAt: 350, stateChangeSeq: 9 }),
          makeConversation(4, { title: 'Finished report', status: 'done', unread: true, updatedAt: 260, stateChangeSeq: 7 }),
          makeConversation(5, { title: 'Second finished report', status: 'done', unread: true, updatedAt: 240, stateChangeSeq: 8 }),
        ],
        profiles: DEFAULT_PROFILES,
        plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' }), makePlugin({ id: 'builtin:port-forward', enabled: true, status: 'active' })],
        uiContributions: [...WORKFLOW_UI, pfUi],
        pluginDocs: {
          'builtin:workflow/runs-signal': { activityItems: [{ id: 'wf-fail-1', title: 'Failed workflow', statusTone: 'failed', statusLabel: 'Failed', subtitle: 'Exit 1' }, { id: 'wf-done-1', title: 'Done workflow', statusTone: 'done', statusLabel: 'Completed', subtitle: 'All passed' }, { id: 'wf-done-2', title: 'Another workflow', statusTone: 'done', statusLabel: 'Completed' }] },
          'builtin:port-forward/activity': { items: [{ id: 'pf-1', title: 'Port 8080', statusTone: 'failed', statusLabel: 'Error', subtitle: 'EADDRINUSE' }] },
        },
      })

      await openOmni(dStore, 'activity', 30)
      const dInput = mustQuery<HTMLInputElement>(document, '.palette-search-box input')
      const dPrev = mustQuery<HTMLElement>(document, '[data-testid="omnibox-item-preview"]')
      assert.ok(dPrev.textContent?.includes('Focused sub-conversation #30') && dPrev.textContent?.includes('Child #30 crashed during build') && dPrev.querySelector('[data-testid="omnibox-preview-dismiss-btn"]')?.textContent?.trim() === 'Dismiss error')

      const altM = await actKey(dInput, 'µ', { code: 'KeyM', altKey: true })
      assert.ok(altM.defaultPrevented && dInput.value === '')
      await flushMacrotask(20)
      assert.ok(patches.length === 1 && patches[0]!.url.includes('/api/conversations/30') && document.querySelector('[data-omnibox-id="activity-scope:conv:3"]') === null)
      assert.deepEqual(patches[0]!.body, { clearError: true, expectedStateSeq: 9 })
      assert.ok(document.querySelector('[data-omnibox-id="activity-scope:plugin:builtin:port-forward/manager:pf-1"]') !== null && document.querySelector('[data-omnibox-id="activity-scope:plugin:builtin:workflow/library:wf-fail-1"]') !== null)

      failNextPatch = true
      await actClick(mustQuery<HTMLButtonElement>(document, '[data-omnibox-section-action="mark-all-done-read"]'))
      await flushMacrotask(30)
      const readPatches = patches.filter((p) => p.body.unread === false)
      assert.ok(readPatches.length === 2 && readPatches.some((p) => p.url.includes('/api/conversations/4') && p.body.expectedStateSeq === 7) && readPatches.some((p) => p.url.includes('/api/conversations/5') && p.body.expectedStateSeq === 8))
      assert.ok(actions.length === 2 && actions.every(({ url }) => url.includes('mark_read') && url.includes('workflow')))
      assert.deepEqual(actions.map(({ body }) => body), [{ input: { runId: 'wf-done-1' } }, { input: { runId: 'wf-done-2' } }])
      const batchFeedback = mustQuery(document, '.palette-status-notice .callout-warn [role="status"]')
      assert.match(batchFeedback.textContent ?? '', /Partially marked updates as read/)
      assert.match(batchFeedback.textContent ?? '', /3 succeeded, 1 failed\nCAS conflict/)
      assert.deepEqual(dStore.getNotices(), [])
      assert.ok(document.querySelector('[data-omnibox-id="activity-scope:conv:4"]') !== null)
      assert.ok(document.querySelector('[data-omnibox-id="activity-scope:conv:5"]') === null)
      assert.ok(document.querySelector('[data-omnibox-id="activity-scope:plugin:builtin:workflow/library:wf-fail-1"]') !== null)

      failNextPatch = true
      await openOmni(dStore, 'activity', 10)
      const fInput = mustQuery<HTMLInputElement>(document, '.palette-search-box input')
      const idx = Number(mustQuery<HTMLElement>(document, '[data-omnibox-id="activity-scope:conv:4"]').getAttribute('data-idx'))
      for (let i = 0; i < idx; i += 1) await actKey(fInput, 'ArrowDown')
      await actKey(fInput, 'm', { code: 'KeyM', altKey: true }); await flushMacrotask(30)
      assert.ok(document.querySelector('[data-omnibox-id="activity-scope:conv:4"]') !== null)
      assert.match(document.querySelector('.palette-status-notice [role="alert"]')?.textContent ?? '', /CAS conflict/)
      assert.deepEqual(dStore.getNotices(), [])
    })
  })

  test('MobileWorkspaceTabControls: 单模式切换器顶栏右侧 PC 同款活动入口先收抽屉再开命令面板活动 Scope; MobileBottomNav; shellOmniboxModule', async () => {
    setViewport(390, true)
    const store = makeTestStore({
      localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConversation(1, { title: 'Chat 1', updatedAt: 100 }), makeConversation(2, { title: 'Blocked job', status: 'blocked', pendingAskCount: 1, updatedAt: 200 })],
      profiles: DEFAULT_PROFILES, plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })], uiContributions: WORKFLOW_UI,
      pluginDocs: { 'builtin:workflow/runs-signal': { activityItems: [{ id: 'r1', title: 'CI Build', statusTone: 'working' }] } },
    })
    function MobileHarness() {
      const [open, setOpen] = React.useState(false)
      const activeModal = useActiveModal()
      return (
        <>
          <MobileWorkspaceTabControls inlineDialog hideTopbarTabCount open={open} onOpenChange={setOpen}>
            <ScreenFrame title="Mobile"><div>content</div></ScreenFrame>
          </MobileWorkspaceTabControls>
          <MobileBottomNav tabSwitcherOpen={open} onOpenTabSwitcher={() => setOpen(true)} />
          {activeModal?.kind === 'command-palette' && (
            <OmniboxModal {...(activeModal.initialScope !== undefined ? { initialScope: activeModal.initialScope } : {})} onClose={() => store.actions.setActiveModal(null)} />
          )}
        </>
      )
    }

    await withFetchStub(async () => jsonOk({ items: [], failedPlugins: [], entries: [] }), async () => {
    const host = await mountWithStore(store, <MobileHarness />, true)
    assert.deepEqual([...host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')].map((b) => b.getAttribute('data-testid')), ['mobile-nav-chats', 'mobile-nav-tabs', 'mobile-nav-new', 'mobile-nav-apps', 'mobile-nav-settings'])
    const tabsBtn = mustQuery<HTMLButtonElement>(host, '[data-testid="mobile-nav-tabs"]')
    assert.ok(tabsBtn.getAttribute('data-tab-count') === '1' && tabsBtn.getAttribute('data-status-tone') === 'blocked')

    await actClick(tabsBtn); await flushMacrotask(0)
    const sw = mustQuery<HTMLElement>(host, '.mobile-workspace-tab-switcher')
    // 顶栏视觉极简：左侧仅活动入口，标题/计数仅留给读屏；右侧无「⋯」菜单时只剩关闭
    assert.ok(sw.querySelector('h2.helmx-tab-switcher-title.sr-only')?.textContent === 'Open tabs' && sw.querySelector('.helmx-tab-switcher-count.sr-only')?.textContent === '1')
    const trigger = mustQuery<HTMLButtonElement>(sw, '.helmx-tab-switcher-leading [data-testid="workspace-activity-trigger"]')
    assert.ok(sw.querySelector('.helmx-tab-switcher-leading')!.childElementCount === 1 && trigger.getAttribute('data-activity-count') === '2' && trigger.getAttribute('data-status-tone') === 'blocked' && trigger.querySelector('.workspace-activity-status') !== null)
    assert.deepEqual([...sw.querySelectorAll('.helmx-mobile-sheet-header-actions button')].map((b) => b.getAttribute('aria-label')), ['Close'])

    // 点击活动入口：抽屉先收起，再打开命令面板「活动」Scope，焦点落在面板输入框
    await actClick(trigger); await flushMacrotask(0)
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null)
    assert.deepEqual(store.getActiveModal(), { kind: 'command-palette', initialScope: 'activity' })
    const palette = mustQuery<HTMLElement>(document, '.palette-modal')
    assert.ok(palette.querySelector('[data-omnibox-scope="activity"][data-state="active"]') !== null && palette.querySelector('[data-omnibox-id="activity-scope:conv:2"]') !== null)
    assert.ok(document.activeElement === palette.querySelector('.palette-search-box input'))

    await actKey(palette, 'Escape'); await flushMacrotask(0)
    assert.equal(store.getActiveModal(), null)

    // 0 个标签页但仍有后台活动：切换器照常可开，活动入口不丢
    await act(async () => { ;(store as unknown as { commit(p: { workspaceTabs: WorkspaceTabsControllerState }): void }).commit({ workspaceTabs: createEmptyWorkspaceTabsState() }) })
    await actClick(tabsBtn); await flushMacrotask(0)
    const emptySw = mustQuery<HTMLElement>(host, '.mobile-workspace-tab-switcher')
    assert.ok(emptySw.textContent?.includes('No open tabs') === true && emptySw.querySelector('.helmx-tab-switcher-count')?.textContent === '0')
    await actClick(mustQuery<HTMLButtonElement>(emptySw, '[data-testid="workspace-activity-trigger"]')); await flushMacrotask(0)
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null && store.getActiveModal()?.kind === 'command-palette' && document.querySelector('.palette-modal [data-omnibox-scope="activity"][data-state="active"]') !== null)
    await act(async () => { store.actions.setActiveModal(null) })
    await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 1 }) })
    })

    // shellOmniboxModule
    const t = createWebTranslator('en')
    const summary = buildGlobalActivitySummary({
      conversations: [], background: new Map(), profiles: DEFAULT_PROFILES, plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      screens: [{ pluginId: 'builtin:workflow', spec: WORKFLOW_UI[0]!.spec as never }],
      pluginDocs: { 'builtin:workflow/runs-signal': { activityItems: [{ id: 'run-7', title: 'Release pipeline', statusTone: 'failed', subtitle: 'Exit 1' }] } },
      locale: 'en', t,
    })
    const ctx = {
      activeTarget: { kind: 'overview' }, activePanel: 'primary', activeSurface: { kind: 'overview' },
      workbenchOpen: false, rightOpen: false, sidebarCollapsed: false, themePreference: 'system', localePref: 'en', quietNotifyEnabled: false,
      conversations: [], background: new Map(), profiles: DEFAULT_PROFILES, templates: [], providers: [], credentials: [], models: [], skills: [], nodes: [], plugins: [],
      enabledPluginIds: new Set<string>(), actions: [], pluginConfigCatalog: [], scopedPluginCommands: [], globalActivity: summary, locale: 'en', t,
      groupedUi: { screens: [], sidebarItems: [], workbenchPanels: [], commands: [], composerCompleters: [], toolViews: [], timelineRenderers: [], markdownCodeBlocks: [], settingsPanels: [], slotComponents: [] },
      setWorkbenchOpen: () => {}, closeRightStage: () => {}, onInvokePluginCommand: () => {}, openTargetRaw: () => {}, openShortcuts: () => {}, toggleTheme: () => {}, setLocale: () => {}, setQuietNotify: async () => {},
    } as unknown as OmniboxDomainBuildContext

    const pageItems = shellOmniboxModule.buildPageItems!(ctx)
    assert.ok(pageItems.length === 1 && pageItems[0]!.id === 'activity:plugin:builtin:workflow/library:run-7')
    const openAct = shellOmniboxModule.buildCommandItems!(ctx).find((c) => c.id === 'builtin:open-activity')!
    assert.deepEqual(openAct.statusBadge, { label: '1', tone: 'warn' })
    const events: HelmxShortcutDetail[] = []
    const listener = (ev: Event) => events.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    window.addEventListener('helmx:shortcut', listener)
    try {
      assert.ok(openAct.intent.type === 'run' && openAct.intent.skipCloseAutoFocus === true)
      if (openAct.intent.type === 'run') openAct.intent.run()
      assert.ok(events.length === 1 && events[0]!.action === 'toggle-activity')
    } finally { window.removeEventListener('helmx:shortcut', listener) }
  })
})
