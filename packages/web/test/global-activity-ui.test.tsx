/**
 * DOM & integration UI tests for Global Activity Overview:
 * `WorkspaceActivityButton`, `WorkspaceTabBar`,
 * `OmniboxModal` (`activity` scope & Alt+M / Mark all read),
 * `MobileWorkspaceTabControls`, `MobileBottomNav`, and `shellOmniboxModule`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution, Profile } from '@helmx/protocol'
import { actClick, actKey, actType, ensureHappyDom, flushMacrotask, mockMatchMedia, mustQuery, waitForCondition, type MockMatchMediaHandle, type MountedDomRoot } from './helpers/dom-harness.js'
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
const { WorkspaceActivityButton } = await import('../src/shell/WorkspaceActivityButton.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { MobileBottomNav } = await import('../src/shell/MobileBottomNav.js')
const { TaskView } = await import('../src/shell/TaskView.js')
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

  describe('long activity lists', () => {
    beforeEach(() => {
      // happy-dom has no layout engine. Give the shared virtualizer a short viewport and measurable rows.
      const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(240)
      const rowHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(46)
      const style = document.createElement('style')
      style.textContent = '.task-view-items, .palette-body, .helmx-mobile-sheet-body { overflow-y: auto } .task-view-items { --task-columns: 3 }'
      document.head.append(style)
      return () => { style.remove(); rowHeight.mockRestore(); height.mockRestore() }
    })

    function activityStore() {
      return makeTestStore({
        localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 }, profiles: DEFAULT_PROFILES,
        conversations: [makeConversation(1), ...Array.from({ length: 130 }, (_, i) => makeConversation(i + 2, {
          title: `Report ${i + 2}`, updatedAt: 1000 - i,
          ...(i < 4 ? { status: 'blocked' as const, pendingAskCount: 1 } : { status: 'done' as const, unread: true }),
        }))],
      })
    }

    test('Omnibox preserves the 24/100 limits and pins the active option and rename draft independently', async () => {
      setViewport(1280)
      await withFetchStub(async () => jsonOk({ entries: [], items: [], failedPlugins: [] }), async () => {
        const store = activityStore()
        await mountWithStore(store, <OmniboxModal initialScope="activity" onClose={() => {}} />, true)
        const input = mustQuery<HTMLInputElement>(document, '.palette-search-box input')
        assert.equal(document.querySelectorAll('.omnibox-row').length, 24)
        await actKey(input, 'End')
        assert.ok(document.getElementById(input.getAttribute('aria-activedescendant')!)?.hasAttribute('data-omnibox-load-more'))
        await actKey(input, 'Enter')
        assert.ok(document.querySelectorAll('.omnibox-row').length < 60)
        assert.ok(!document.querySelector('[data-idx="99"]'))
        await actKey(input, 'End')
        const last = mustQuery<HTMLElement>(document, '[data-idx="99"]')
        assert.equal(last.dataset.omniboxId, 'activity-scope:conv:101')
        assert.deepEqual([last.getAttribute('aria-posinset'), last.getAttribute('aria-setsize')], ['100', '100'])
        assert.equal(input.getAttribute('aria-activedescendant'), last.id)
        await actKey(input, 'ArrowDown')
        assert.ok(document.querySelector('[data-idx="0"][aria-selected="true"]'))
        await actKey(input, 'ArrowUp')
        await actKey(input, 'F2')
        const editor = mustQuery<HTMLInputElement>(document, '[data-idx="99"] .omnibox-rename-form input')
        await waitForCondition(() => document.activeElement === editor)
        await actType(editor, 'Keep this draft')
        await act(async () => { mustQuery(document, '[data-idx="0"]').dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 10 })) })
        assert.ok(document.querySelector('[data-idx="0"][aria-selected="true"]'))
        assert.ok(editor.isConnected && document.activeElement === editor && editor.value === 'Keep this draft')
        const conversations = store.getConversations()
        const subset = conversations.filter(c => c.id <= 59 || c.id === 101 || c.id === 131)
        await commitLive(store, { conversations: subset })
        const remounted = mustQuery<HTMLInputElement>(document, '.omnibox-rename-form input')
        assert.equal(remounted.value, 'Keep this draft')
        await actKey(remounted, 'Escape')
        assert.ok(document.activeElement === input)
        await actType(input, 'Report 131')
        assert.ok(document.querySelector('[data-omnibox-id="activity-scope:conv:131"]'))
      })
    })

    test('compact switcher navigates across groups and marks the entire unread group through a filter', async () => {
      setViewport(390)
      const patches: string[] = []
      await withFetchStub(async (request, init) => {
        if (init?.method === 'PATCH') patches.push(urlOf(request))
        return jsonOk({ ok: true })
      }, async () => {
        const host = await mountWithStore(activityStore(), <TaskView inline onClose={() => {}} />, true)
        const sheet = mustQuery(host, '.helmx-mobile-sheet.helmx-tab-switcher')
        const input = mustQuery<HTMLInputElement>(sheet, '.helmx-tab-switcher-search input')
        assert.ok(sheet.querySelectorAll('.helmx-tab-switcher-row').length < 60 && !sheet.querySelector('.task-grid'))
        assert.equal(mustQuery(sheet, '[data-group-id="unread_done"] .helmx-tab-switcher-group-count').textContent, '126')
        assert.ok(!sheet.querySelector('[data-tab-key="activity-scope:conv:131"]'))
        const body = mustQuery<HTMLElement>(sheet, '.helmx-mobile-sheet-body')
        const scroll = (top: number) => act(async () => {
          body.scrollTop = top
          body.dispatchEvent(new Event('scroll'))
        })
        const middle = '[data-tab-key="activity-scope:conv:65"]'
        assert.ok(!sheet.querySelector(middle))
        await scroll(2800)
        assert.ok(sheet.querySelector(middle) && !sheet.querySelector('[data-tab-key="activity-scope:conv:6"]'))
        await scroll(0)
        assert.ok(!sheet.querySelector(middle))
        await act(async () => input.focus())
        await actKey(input, 'ArrowUp')
        const last = mustQuery(sheet, '[data-tab-key="activity-scope:conv:131"][data-highlighted]')
        assert.equal(input.getAttribute('aria-activedescendant'), last.id)
        assert.deepEqual([last.getAttribute('aria-posinset'), last.getAttribute('aria-setsize')], ['126', '126'])
        assert.ok(document.activeElement === input)
        await actKey(input, 'ArrowDown')
        assert.ok(sheet.querySelector('[data-tab-key="activity-scope:conv:2"][data-highlighted]'))
        await actType(input, 'Report 131')
        assert.equal(sheet.querySelectorAll('.helmx-tab-switcher-row').length, 1)
        await actClick(mustQuery(sheet, '[data-task-scope="open"]'))
        await actClick(mustQuery(sheet, '[data-task-scope="activity"]'))
        assert.equal(mustQuery<HTMLInputElement>(sheet, '.helmx-tab-switcher-search input').value, 'Report 131')
        await actClick(mustQuery(sheet, '.task-read-all'))
        await waitForCondition(() => patches.length === 126)
        assert.ok(patches.some((url) => url.endsWith('/6')) && patches.some((url) => url.endsWith('/131')))
      })
    })

    test('desktop grid and list move focus beyond the mounted cards, and search includes the tail', async () => {
      setViewport(1280)
      const host = await mountWithStore(activityStore(), <TaskView inline onClose={() => {}} />, true)
      const items = mustQuery(host, '.task-view-items')
      for (const stride of [3, 1]) {
        if (stride === 1) await actClick(mustQuery(host, 'button[aria-label="List view"]'))
        const rows = items.querySelectorAll<HTMLElement>('section:last-child [data-virtual-index]')
        assert.ok(rows.length > 0 && rows.length < 40)
        assert.equal(rows[0]!.querySelectorAll('.task-open').length, stride)
        const last = mustQuery<HTMLButtonElement>(rows[rows.length - 1]!, '.task-open')
        const id = Number(last.closest<HTMLElement>('[data-task-key]')!.dataset.taskKey!.split(':').at(-1))
        const target = `[data-task-key="activity-scope:conv:${id + stride}"] .task-open`
        assert.ok(!items.querySelector(target))
        await act(async () => last.focus())
        await actKey(last, 'ArrowDown')
        assert.ok(document.activeElement === mustQuery(items, target))
      }
      await actType(mustQuery<HTMLInputElement>(host, '.task-toolbar input'), 'Report 131')
      assert.ok(items.querySelector('[data-task-key="activity-scope:conv:131"] .task-open'))
      assert.equal(items.querySelectorAll('.task-open').length, 1)
    })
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

      setViewport(390, true)
      const tasks = await mountWithStore(dStore, <TaskView inline onClose={() => {}} />, true)
      await flushMacrotask(20)
      assert.deepEqual([...patches], [])
      assert.deepEqual([...actions], [])
      assert.ok(tasks.textContent?.includes('Finished report'))
      assert.ok(tasks.textContent?.includes('Failed workflow'))
      const done = mustQuery<HTMLElement>(tasks, '[data-tab-key="activity-scope:conv:4"]')
      await actClick(mustQuery<HTMLButtonElement>(done, '.task-read'))
      await flushMacrotask(20)
      assert.deepEqual(patches.map(({ body }) => body), [{ unread: false, expectedStateSeq: 7 }])
      assert.equal(done.isConnected, false)
      assert.ok(tasks.querySelector('[data-tab-key="activity-scope:conv:5"]') !== null)
      await actClick(mustQuery<HTMLButtonElement>(tasks, '.task-read-all'))
      await flushMacrotask(20)
      assert.equal(patches.filter((patch) => patch.body.unread === false).length, 2)
      assert.deepEqual(actions.map(({ body }) => body), [{ input: { runId: 'wf-done-1' } }, { input: { runId: 'wf-done-2' } }])
      assert.ok(tasks.textContent?.includes('Failed workflow') && tasks.querySelector('.task-read-all') === null)
      assert.equal(dStore.getNotices()[0]?.level, 'success')
      await act(async () => { for (const notice of dStore.getNotices()) dStore.actions.dismissNotice(notice.id) })
      patches.length = 0
      actions.length = 0
      setViewport(1280, false)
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

  test('MobileWorkspaceTabControls: 在同一任务视图切换已打开和活动; MobileBottomNav; shellOmniboxModule', async () => {
    setViewport(390, true)
    const store = makeTestStore({
      localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConversation(1, { title: 'Chat 1', updatedAt: 100 }), makeConversation(2, { title: 'Blocked job', status: 'blocked', pendingAskCount: 1, updatedAt: 200 })],
      profiles: DEFAULT_PROFILES, plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })], uiContributions: WORKFLOW_UI,
      pluginDocs: { 'builtin:workflow/runs-signal': { activityItems: [{ id: 'r1', title: 'CI Build', statusTone: 'working' }] } },
    })
    function MobileHarness() {
      const [open, setOpen] = React.useState(false)
      return (
        <>
          <MobileWorkspaceTabControls inlineDialog hideTopbarTabCount open={open} onOpenChange={setOpen}>
            <ScreenFrame title="Mobile"><div>content</div></ScreenFrame>
          </MobileWorkspaceTabControls>
          <MobileBottomNav tabSwitcherOpen={open} onOpenTabSwitcher={() => setOpen(true)} />
        </>
      )
    }

    await withFetchStub(async () => jsonOk({ items: [], failedPlugins: [], entries: [] }), async () => {
    const host = await mountWithStore(store, <MobileHarness />, true)
    assert.deepEqual([...host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')].map((b) => b.getAttribute('data-testid')), ['mobile-nav-chats', 'mobile-nav-tabs', 'mobile-nav-new', 'mobile-nav-apps', 'mobile-nav-settings'])
    const tabsBtn = mustQuery<HTMLButtonElement>(host, '[data-testid="mobile-nav-tabs"]')
    assert.ok(tabsBtn.getAttribute('data-tab-count') === '1' && tabsBtn.getAttribute('data-status-tone') === 'blocked')

    await actClick(tabsBtn); await flushMacrotask(0)
    const sw = mustQuery<HTMLElement>(host, '.task-view')
    assert.ok(sw.matches('[data-mode="open"]'))
    await actClick(mustQuery<HTMLElement>(sw, '[data-task-scope="activity"]'))
    await flushMacrotask(0)
    assert.ok(host.querySelector('.task-view') === sw && store.getActiveModal() === null)
    assert.ok(sw.matches('[data-mode="activity"]'))
    assert.ok(sw.textContent?.includes('CI Build') && sw.querySelectorAll('.helmx-tab-switcher-row').length === 2)
    await actKey(sw, 'Escape'); await flushMacrotask(0)
    assert.ok(host.querySelector('.task-view') === null)

    // 0 个标签页但仍有后台活动：切换器照常可开，活动入口不丢
    await act(async () => { ;(store as unknown as { commit(p: { workspaceTabs: WorkspaceTabsControllerState }): void }).commit({ workspaceTabs: createEmptyWorkspaceTabsState() }) })
    await actClick(tabsBtn); await flushMacrotask(0)
    const emptySw = mustQuery<HTMLElement>(host, '.task-view')
    assert.ok(emptySw.textContent?.includes('No open tabs'))
    await actClick(mustQuery<HTMLElement>(emptySw, '[data-task-scope="activity"]'))
    await flushMacrotask(0)
    assert.equal(emptySw.querySelectorAll('.helmx-tab-switcher-row').length, 2)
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
