/**
 * DOM & integration UI tests for Global Activity Overview:
 * `WorkspaceActivityButton`, `WorkspaceTabBar`,
 * `OmniboxModal` (`activity` scope & Alt+M / Mark all read),
 * `MobileWorkspaceTabControls`, `MobileBottomNav`, and `shellOmniboxModule`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { clickAndFlush } from './helpers/shell-interactions.js'
import { shellProfiles } from './helpers/shell-catalog.js'
import { createViewport } from './helpers/shell-viewport.js'
import { afterEach, beforeAll, beforeEach, describe, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { type PluginUiContribution, type ScreenSpec, type WorkbenchPanelSpec } from '@helmx/protocol/browser'
import { actClick, actKey, actType, ensureHappyDom, flushMacrotask, mustQuery, waitForCondition } from './helpers/dom-harness.js'
import { jsonOk, withFetchJson, withFetchStub, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeAsk, makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { createEmptyWorkspaceTabsState } from '../src/shell/workspace-tabs-model.js'
import { buildGlobalActivitySummary } from '../src/shell/activity-model.js'
import { shellOmniboxModule } from '../src/shell/omnibox-contributor.js'
import { withShortcutListener } from './helpers/shortcuts-harness.js'
import { applyEventFrame, applySnapshot, type LiveState } from '../src/lib/live-state.js'
import { useGlobalActivity } from '../src/shell/use-global-activity.js'
import { useGlobalAttention } from '../src/shell/use-attention-indicator.js'
import { openActivityConversation } from '../src/shell/task-locations.js'
import { useActivityItems } from '../src/shell/use-activity-items.js'
import { makeDomainCtx } from './helpers/omnibox-context.js'

ensureHappyDom()
const { createShellRoot } = await import('./helpers/shell-root.js')
const { ScreenFrame } = await import('@helmx/ui')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { WorkspaceActivityButton } = await import('../src/shell/WorkspaceActivityButton.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { MobileBottomNav } = await import('../src/shell/MobileBottomNav.js')
const { TaskView } = await import('../src/shell/TaskView.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')

const { set: setViewport, restore } = createViewport()
const { render: mountWithStore, dispose } = createShellRoot()

const DEFAULT_PROFILES = shellProfiles()
const WORKFLOW_UI = [{
  pluginId: 'builtin:workflow', surface: 'screen',
  spec: {
    id: 'library', label: { en: 'Workflows', 'zh-CN': '工作流' }, icon: 'git-branch',
    activity: { doc: 'runs-signal', itemsField: 'activityItems', itemParam: 'run', defaultParams: { tab: 'runs' }, quietNotify: false, markRead: { actionId: 'mark_read', itemIdParam: 'runId', tones: ['done', 'failed'] } },
  } satisfies ScreenSpec,
} satisfies PluginUiContribution]

const commitLive = (store: HelmxExternalStore, patch: Partial<LiveState>) =>
  act(async () => store.commit({ live: { ...store.getState().live, ...patch } }))

const urlOf = (input: RequestInfo | URL) => typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

describe('global-activity-ui', () => {
  beforeAll(() => mountSharedPluginNamespaces({ realHooks: true }))

  afterEach(() => {
    dispose()
    restore()
    document.body.innerHTML = ''
  })

  test('sparse activity keeps approval and error targets, hydrates approval sources outside the working set, and batch reads the unread set', async () => {
    const pluginId = 'builtin:workflow'
    const root = makeConversation(10, { status: 'idle' })
    const failed = makeConversation(11, { status: 'error', parentConversationId: 10, stateChangeSeq: 5, lastEntryId: 111, lastError: 'Worker failed' })
    const approval = makeConversation(12, { status: 'idle', parentConversationId: 10, title: 'Pending worker' })
    const done = makeConversation(20, { status: 'done', unread: true, stateChangeSeq: 8 })
    const target = makeConversation(30, { status: 'idle', title: 'Review changes' })
    const linked = makeConversation(40, { status: 'idle' })
    const cold = new Map([approval, target, linked].map(c => [c.id, c]))
    const store = makeTestStore({ authenticated: true, primaryTarget: { kind: 'overview' } })
    const snapshot = { bootId: 'sparse-activity', seq: 1, conversationCoverage: 'sparse' as const, conversations: [root, failed, done],
      pendingAsks: [makeAsk({ id: 'review-changes', conversationId: target.id })], plugins: [makePlugin({ id: pluginId })], ui: WORKFLOW_UI, pluginDocs: [
        { pluginId, name: 'runs-signal', value: { activityItems: [
          { id: 'linked', statusTone: 'done', title: 'Represented by a conversation', conversationId: linked.id },
          { id: 'standalone', statusTone: 'done', title: 'Standalone run', conversationId: 41 },
        ] } },
      ] }
    store.updateLive(live => applySnapshot(live, snapshot))
    const apply = (event: Parameters<typeof applyEventFrame>[1]['event']) => act(async () => store.updateLive(live => applyEventFrame(live, { seq: live.seq + 1, event })))
    const reads = new Set<number>()
    const patches: Array<{ path: string; body: unknown }> = []
    let activity!: ReturnType<typeof useGlobalActivity>
    let attention!: ReturnType<typeof useGlobalAttention>['indicator']
    let items!: ReturnType<typeof useActivityItems>
    const row = (id: number) => items.activityItems.find(item => item.activity?.rootConversationId === id)
    function Probe() {
      activity = useGlobalActivity()
      attention = useGlobalAttention().indicator
      items = useActivityItems(activity, store.pushNotice)
      return null
    }
    await withFetchStub(async (input, init) => {
      const url = new URL(urlOf(input), 'http://localhost')
      if (url.pathname === '/api/conversations') {
        assert.equal(url.searchParams.get('withWatermark'), 'true')
        const ids: number[] = JSON.parse(url.searchParams.get('conversationIds')!)
        for (const id of ids) reads.add(id)
        return jsonOk({ conversations: ids.flatMap(id => cold.get(id) ?? []), watermark: { bootId: snapshot.bootId, seq: 2 } })
      }
      assert.ok(init?.method === 'PATCH' || init?.method === 'POST')
      patches.push({ path: url.pathname, body: JSON.parse(String(init?.body)) })
      return jsonOk({ ok: true })
    }, async () => {
      await mountWithStore(store, <Probe />)
      await waitForCondition(() => row(30)?.activity?.statusTone === 'blocked' && activity.counts.unreadDone === 2)
      assert.deepEqual(activity.counts, { total: 4, needsAttention: 2, unreadDone: 2, running: 0 })
      assert.equal(attention.tone, 'failed')
      assert.deepEqual(row(10)?.activity?.errors?.map(c => c.id), [11])
      assert.equal(row(10)?.conv?.id, 11)
      await act(async () => { openActivityConversation(store, row(10)!, true) })
      assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 11, entryId: 111 })
      assert.equal(row(30)?.conv?.title, target.title)
      assert.deepEqual([...reads].sort((a, b) => a - b), [30, 40, 41])

      await apply({ type: 'ask.upsert', ask: makeAsk({ id: 'child', conversationId: 12 }) })
      await waitForCondition(() => row(10)?.conv?.id === 12)
      assert.deepEqual(row(10)?.intent, { type: 'navigate', target: { kind: 'conversation', conversationId: 12 } })
      await act(async () => { openActivityConversation(store, row(10)!) })
      assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 12, id: 'child' })
      await act(async () => store.actions.openTarget({ kind: 'overview' }))
      await apply({ type: 'conversation.upsert', conversation: { ...failed, status: 'idle' } })
      assert.equal(attention.tone, 'blocked')
      await apply({ type: 'ask.resolved', askId: 'review-changes', status: 'superseded', answers: {} })
      assert.equal(row(30), undefined)

      await act(async () => items.markAllDoneActivityReadFromOmnibox())
      assert.equal(patches.length, 2)
      assert.deepEqual(patches.find(patch => patch.path === '/api/conversations/20')?.body, { unread: false, expectedStateSeq: 8 })
      assert.deepEqual(patches.find(patch => patch.path.includes('mark_read'))?.body, { input: { runId: 'standalone' } })
      assert.equal(items.activityItems.some(item => item.activity?.bucket === 'unread_done'), false)
      await apply({ type: 'conversation.upsert', conversation: { ...done, status: 'error', stateChangeSeq: 9 } })
      assert.equal(row(20)?.activity?.statusTone, 'failed')
      await act(async () => items.dismissItemIndicatorFromOmnibox(row(20)!))
      assert.equal(row(20), undefined)
      await apply({ type: 'conversation.upsert', conversation: { ...done, stateChangeSeq: 10 } })
      assert.equal(row(20)?.activity?.bucket, 'unread_done')
      const previous = row(20)!
      const previousBatch = items.markAllDoneActivityReadFromOmnibox
      await apply({ type: 'conversation.upsert', conversation: { ...done, stateChangeSeq: 11, lastEntryId: 112 } })
      await act(async () => items.dismissItemIndicatorFromOmnibox(previous))
      await act(async () => previousBatch())
      assert.deepEqual(patches.slice(-2).map(p => p.body), Array(2).fill({ unread: false, expectedStateSeq: 10 }))
      assert.equal(row(20)?.conv?.stateChangeSeq, 11)
      await apply({ type: 'conversation.upsert', conversation: { ...done, quiet: true, status: 'working', stateChangeSeq: 12 } })
      assert.equal(row(20)?.activity?.statusTone, 'working')
      assert.deepEqual(store.getConversationWorkingSet().map(c => c.id).sort((a, b) => a - b), [10, 11, 20])
    })
  })

  test('sparse activity discovers cold scoped workbench badges from doc events alone', async () => {
    const pluginId = 'builtin:workflow'
    const plugin = makePlugin({ id: pluginId })
    const panels: WorkbenchPanelSpec[] = [{
      id: 'scoped', label: 'Tagged jobs', scope: { profileIds: ['coder'], tags: ['jobs'], ownedBy: 'human', topLevelOnly: true },
      badge: { doc: 'scoped', byConversationField: 'jobs', countField: 'total', toneField: 'tone' },
    }, {
      id: 'explicit', label: 'Selected jobs', scope: { conversationIds: [14, 15] },
      badge: { doc: 'explicit', byConversationField: 'jobs', countField: 'total', toneField: 'tone' },
    }]
    const quiet = { status: 'idle', quiet: true, profileId: 'coder' } as const
    const members = [
      makeConversation(10, { ...quiet, tags: ['jobs'], title: 'Cold job' }),
      makeConversation(11, { ...quiet, title: 'Outside the scope' }),
      makeConversation(14, { ...quiet, title: 'Fallback job' }),
      makeConversation(16, { ...quiet, tags: ['jobs'], title: 'Unlisted scope member' }),
    ]
    const store = makeTestStore({ authenticated: true, locale: 'en', primaryTarget: { kind: 'overview' } })
    const bootId = 'badge-sparse'
    store.updateLive(live => applySnapshot(live, { bootId, seq: 1, conversationCoverage: 'sparse',
      conversations: [makeConversation(1)], pendingAsks: [], plugins: [plugin],
      ui: panels.map(spec => ({ pluginId, surface: 'workbench.panel', spec })),
    }))
    const docEvent = (name: string, value: unknown) => act(async () => store.updateLive(live => applyEventFrame(live, {
      seq: live.seq + 1, event: { type: 'plugin.doc.updated', doc: { pluginId, name, value } },
    })))
    let activity!: ReturnType<typeof useGlobalActivity>
    let attention!: ReturnType<typeof useGlobalAttention>
    function Probe() {
      activity = useGlobalActivity()
      attention = useGlobalAttention()
      return null
    }
    const reads: number[] = []
    await withFetchJson([
      { match: '/api/plugins/builtin%3Aworkflow/docs/scoped', respond: { name: 'scoped', value: { jobs: {} } } },
      { match: '/api/plugins/builtin%3Aworkflow/docs/explicit', respond: { name: 'explicit', value: { jobs: {} } } },
      { match: '/api/conversations', respond: (call: RecordedFetchCall) => {
        const params = new URLSearchParams(call.search)
        assert.equal(params.get('withWatermark'), 'true')
        const ids: number[] = JSON.parse(params.get('conversationIds')!)
        reads.push(...ids)
        return { conversations: members.filter(c => ids.includes(c.id)), watermark: { bootId, seq: store.getLiveState().seq } }
      } },
    ], async (stub) => {
      await mountWithStore(store, <Probe />)
      await waitForCondition(() => panels.every(({ id }) => store.hasPluginDoc(`${pluginId}/${id}`)))
      assert.equal(store.getState().conversationBackground.badgeDocs.length, 0)
      assert.equal(stub.calls.length, 2)
      assert.deepEqual(reads, [])

      await docEvent('scoped', { total: 1, tone: 'accent', jobs: {
        '013': { count: 1, tone: 'accent' },
        10: { count: 0, tone: 'accent', footerText: { en: 'Planning', 'zh-CN': '规划中' } },
        11: { count: 1, tone: 'accent' },
        12: { count: 1, tone: 'neutral' },
      } })
      await waitForCondition(() => activity.items.some(item => item.id === 'conv:10'))
      assert.deepEqual(activity.items.map(item => [item.id, item.statusTone, item.detail]), [['conv:10', 'working', 'Planning']])
      assert.equal(attention.indicator.tone, 'working')
      assert.equal(attention.background.has(11), false)
      assert.deepEqual(reads, [10, 11])
      await act(async () => store.setLocale('zh-CN'))
      assert.equal(activity.items[0]?.detail, '规划中')

      await docEvent('explicit', { total: 1, tone: 'accent', jobs: { 15: { count: 1, tone: 'neutral' } } })
      await waitForCondition(() => activity.counts.running === 2)
      assert.deepEqual(reads, [10, 11, 14])
      assert.deepEqual(attention.background.get(14), { active: true, summary: '' })
      assert.equal(attention.background.has(16), false)
      assert.deepEqual(store.getConversationWorkingSet().map(c => c.id), [1])

      await docEvent('scoped', { jobs: {} })
      await waitForCondition(() => activity.items.length === 1 && activity.items[0]?.id === 'conv:14')
      await act(async () => store.updateLive(live => applyEventFrame(live, { seq: live.seq + 1,
        event: { type: 'plugin.changed', plugin: { ...plugin, enabled: false }, ui: [] },
      })))
      assert.equal(activity.counts.running, 0)
      assert.equal(attention.indicator.tone, null)
    })
  })

  describe('long activity lists', () => {
    beforeEach(() => {
      // happy-dom has no layout engine. Give the shared virtualizer a short viewport and measurable rows.
      const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(240)
      const rowHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(46)
      const style = document.createElement('style')
      style.textContent = '.palette-body, .helmx-mobile-sheet-body { overflow-y: auto }'
      document.head.append(style)
      return () => { style.remove(); rowHeight.mockRestore(); height.mockRestore() }
    })

    function activityStore() {
      return makeTestStore({
        localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 }, profiles: DEFAULT_PROFILES,
        conversations: [makeConversation(1), ...Array.from({ length: 130 }, (_, i) => makeConversation(i + 2, {
          title: `Report ${i + 2}`, createdAt: 1000 - i, updatedAt: 2000 + i,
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
        const conversations = store.getConversationWorkingSet()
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
        assert.ok(sheet.querySelectorAll('.helmx-tab-switcher-row').length < 60)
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
  })

  test('WorkspaceActivityButton & WorkspaceTabBar icon/dot, and Omnibox toggle', async () => {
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
      if (url.includes('/api/conversations/20?turns=4&view=dialogue')) return jsonOk({ entries: [
        { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'Run integration checks' } },
        { id: 2, kind: 'helmx.input', data: { origin: 'agent', text: 'A worker report' } },
        { id: 3, kind: 'helmx.input', data: { origin: 'trigger', text: '<external_event id="test" source="cron:checks" untrusted="true">\nScheduled checks\n</external_event>' } },
        { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', content: 'Blocked awaiting approval for schema drop.' }] },
      ] })
      if (url.includes('/api/conversations/30?turns=4&view=dialogue')) return jsonOk({ entries: [{ id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', content: 'Child #30 crashed during build' }] }] })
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
      assert.ok(prev.querySelector('[data-testid="omnibox-preview-activity-banner"]') !== null && prev.textContent?.includes('Focused sub-conversation #20') && prev.textContent?.includes('Blocked awaiting approval for schema drop.') && prev.querySelector('.omnibox-preview-turn.is-latest') !== null && fetchedUrls.some((u) => u.includes('/api/conversations/20?turns=4&view=dialogue')))

      assert.deepEqual([...prev.querySelectorAll('.omnibox-preview-turn [role="img"]')].map(node => node.getAttribute('aria-label')), ['User', 'Agent message', 'cron:checks', 'Assistant'])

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

      // 3) Alt+M dismiss on errored child #30, Mark all read on Completed, and 409 rollback
      const pfUi = { pluginId: 'builtin:port-forward', surface: 'screen', spec: { id: 'manager', label: { en: 'Port Forward', 'zh-CN': '端口转发' }, icon: 'network', activity: { doc: 'activity', itemsField: 'items', itemParam: 'edit', quietNotify: false } } } satisfies PluginUiContribution
      const dStore = makeTestStore({
        localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
        conversations: [
          makeConversation(1, { title: 'Main chat', updatedAt: 100 }),
          makeConversation(3, { title: 'Tree with errored child', updatedAt: 300, stateChangeSeq: 5 }),
          makeConversation(30, { title: 'Failing worker', parentConversationId: 3, status: 'error', lastError: 'Build failed', updatedAt: 350, stateChangeSeq: 9 }),
          makeConversation(4, { title: 'Finished report', status: 'done', unread: true, createdAt: 220, updatedAt: 230, stateChangeSeq: 7 }),
          makeConversation(5, { title: 'Second finished report', status: 'done', unread: true, createdAt: 210, updatedAt: 240, stateChangeSeq: 8 }),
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
      const closeTasks = vi.fn()
      const tasks = await mountWithStore(dStore, <TaskView inline onClose={closeTasks} />, true)
      await flushMacrotask(20)
      assert.deepEqual([...patches], [])
      assert.deepEqual([...actions], [])
      assert.ok(tasks.textContent?.includes('Finished report'))
      assert.ok(tasks.textContent?.includes('Failed workflow'))
      const done = mustQuery<HTMLElement>(tasks, '[data-tab-key="activity-scope:conv:4"]')
      const read = mustQuery<HTMLButtonElement>(done, '.task-read')
      assert.equal((await actKey(read, 'Enter')).defaultPrevented, false)
      await actClick(read)
      assert.equal(closeTasks.mock.calls.length, 0)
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
      const nav = host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')
      assert.deepEqual([...nav].map(button => button.dataset.testid), ['mobile-nav-chats', 'mobile-nav-tabs', 'mobile-nav-new', 'mobile-nav-apps', 'mobile-nav-settings'])
      const tabs = mustQuery<HTMLButtonElement>(host, '[data-testid="mobile-nav-tabs"]')
      assert.deepEqual([tabs.dataset.tabCount, tabs.dataset.statusTone], ['1', 'blocked'])
      // 0 个标签页但仍有后台活动：切换器照常可开，活动入口不丢
      for (const empty of [false, true]) {
        if (empty) await act(async () => store.commit({ workspaceTabs: createEmptyWorkspaceTabsState() }))
        await clickAndFlush(tabs)
        const sheet = mustQuery<HTMLElement>(host, '.task-view')
        assert.equal(sheet.dataset.mode, 'open')
        if (empty) assert.ok(sheet.textContent?.includes('No open tabs'))
        await clickAndFlush(mustQuery(sheet, '[data-task-scope="activity"]'))
        assert.ok(host.querySelector('.task-view') === sheet && store.getActiveModal() === null)
        assert.equal(sheet.dataset.mode, 'activity')
        assert.ok(sheet.textContent?.includes('CI Build'))
        assert.equal(sheet.querySelectorAll('.helmx-tab-switcher-row').length, 2)
        if (!empty) {
          await actKey(sheet, 'Escape')
          await flushMacrotask(0)
          assert.ok(!host.querySelector('.task-view'))
        }
      }
      await act(async () => { store.actions.setActiveModal(null) })
      await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 1 }) })
    })

    // shellOmniboxModule
    const t = createWebTranslator('en')
    const summary = buildGlobalActivitySummary({
      conversations: [], background: new Map(), profiles: DEFAULT_PROFILES, plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      screens: [{ pluginId: 'builtin:workflow', spec: WORKFLOW_UI[0]!.spec }],
      pluginDocs: { 'builtin:workflow/runs-signal': { activityItems: [{ id: 'run-7', title: 'Release pipeline', statusTone: 'failed', subtitle: 'Exit 1' }] } },
      locale: 'en', t,
    })
    const ctx = makeDomainCtx({ profiles: DEFAULT_PROFILES, localePref: 'en', globalActivity: summary, t })

    const pageItems = shellOmniboxModule.buildPageItems!(ctx)
    assert.ok(pageItems.length === 1 && pageItems[0]!.id === 'activity:plugin:builtin:workflow/library:run-7')
    const openAct = shellOmniboxModule.buildCommandItems!(ctx).find((c) => c.id === 'builtin:open-activity')!
    assert.deepEqual(openAct.statusBadge, { label: '1', tone: 'warn' })
    await withShortcutListener(events => {
      assert.ok(openAct.intent.type === 'run' && openAct.intent.skipCloseAutoFocus === true)
      if (openAct.intent.type === 'run') openAct.intent.run()
      assert.ok(events.length === 1 && events[0]!.action === 'toggle-activity')
    })
  })
})
