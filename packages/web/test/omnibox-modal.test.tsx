/**
 * DOM & integration tests for context-aware OmniboxModal and useSearchFocusAnchor.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { standbyDraftKey } from '../src/conversation/agent-standby/standby-drafts.js'
import { afterEach, beforeEach, describe, test } from 'vitest'
import React, { act } from 'react'
import { ARCHIVED_TAG } from '@helmx/protocol/browser'
import type {
  ActionManifest,
  OmniboxSearchResponse,
  OmniboxSuggestResponse,
  PluginSummary,
  PluginUiContribution,
} from '@helmx/protocol/browser'
import {
  actClick,
  actKey,
  actType,
  ensureHappyDom,
  flushMacrotask,
  mockMatchMedia,
  resetHappyDom,
  waitForCondition,
} from './helpers/dom-harness.js'
import { dispatchWindowKey, modInit } from './helpers/shortcuts-harness.js'
import { actPointerDown } from './helpers/dom-interactions.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makePlugin as makeBasePlugin } from './helpers/fixtures.js'
import { makeConv } from './helpers/omnibox-context.js'
import { makeTestStore, stubStoreActions } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()

const { createShellRoot } = await import('./helpers/shell-root.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { readHostStyles } = await import('./helpers/host-styles.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { clearOmniboxSuggestCache } = await import('../src/omnibox/use-omnibox-search.js')
const { clearOmniboxQueryHistory } = await import('../src/omnibox/query-history.js')
const { useSearchFocusAnchor, SEARCH_FOCUS_HIGHLIGHT_CLASS } = await import('../src/lib/use-search-focus-anchor.js')
const { useGlobalShortcuts } = await import('../src/lib/use-global-shortcuts.js')
const { useActiveModal } = await import('../src/lib/store-context.js')
const { formatLocationHash, parseLocationHash } = await import('../src/lib/url-hash-model.js')
const { OMNIBOX_FRECENCY_STORAGE_KEY } = await import('../src/omnibox/frecency.js')

const makePlugin = (id: string, name: string, enabled = true): PluginSummary =>
  makeBasePlugin({ id, name: { en: name, 'zh-CN': name }, enabled })
const wsCompleter = (pluginId: string, actionId: string): { ui: PluginUiContribution; action: ActionManifest } => ({
  ui: { pluginId, surface: 'composer.completer', spec: { id: 'ws-files', label: 'Workspace Files', trigger: '@', purpose: 'workspace-files', source: { kind: 'action', actionId } } },
  action: { id: actionId, pluginId, description: 'Search files', visibility: 'public', idempotent: true, inputSchema: { type: 'object', properties: { conversationId: { type: 'number' }, query: { type: 'string' } } }, outputSchema: { type: 'object' } },
})
const urlStrOf = (input: RequestInfo | URL) => typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
const getInput = () => { const el = document.querySelector<HTMLInputElement>('.palette-header input'); assert.ok(el); return el }
const getRows = () => [...document.querySelectorAll<HTMLElement>('.palette-listbox [data-idx].nav-item')]
const rowById = (id: string) => getRows().find((r) => r.dataset.omniboxId === id)
const hasRow = (id: string) => rowById(id) !== undefined
const selectedId = () => document.querySelector<HTMLElement>('.palette-listbox [aria-selected="true"]')?.dataset.omniboxId
const isScopeActive = (s: string) => document.querySelector(`[data-omnibox-scope="${s}"][data-state="active"], [data-omnibox-scope="${s}"].is-active`) !== null
const emptySearch = (query: string) => jsonOk({ query, messages: [], pluginItems: [] } satisfies OmniboxSearchResponse)

describe('omnibox-modal', () => {
  const { mount: mountEl, unmount } = createShellRoot()
  let restoreFetch: (() => void) | undefined

  const setFetch = (impl: Parameters<typeof stubFetch>[0]) => { restoreFetch?.(); restoreFetch = stubFetch(impl) }
  const mountModal = (store: HelmxExternalStore, props: Partial<React.ComponentProps<typeof OmniboxModal>> = {}) =>
    mountEl(<HostStoreProviders value={store}><OmniboxModal onClose={() => {}} searchDebounceMs={0} {...props} /></HostStoreProviders>)

  beforeEach(() => { resetHappyDom(); clearOmniboxSuggestCache(); clearOmniboxQueryHistory(); window.localStorage.removeItem(OMNIBOX_FRECENCY_STORAGE_KEY) })
  afterEach(() => { restoreFetch?.(); restoreFetch = undefined; clearOmniboxSuggestCache(); clearOmniboxQueryHistory(); unmount() })

  test('exact ID search opens a conversation absent from the live catalog', async () => {
    const ids: string[] = []
    const cold = makeConv(42, { title: 'Archived design review' })
    setFetch(async input => {
      const url = new URL(urlStrOf(input), 'http://localhost')
      if (url.pathname === '/api/conversations') {
        ids.push(url.searchParams.get('conversationIds') ?? '')
        return jsonOk({ conversations: [cold], watermark: { bootId: 'test', seq: 1 } })
      }
      return emptySearch('')
    })
    const store = makeTestStore({ conversations: [makeConv(1)], primaryTarget: { kind: 'overview' } })
    await mountModal(store)
    await actType(getInput(), '#42')
    await waitForCondition(() => rowById('conv:42')?.textContent?.includes('Archived design review') === true)
    assert.deepEqual(ids, ['[42]'])
    await actKey(getInput(), 'Enter')
    assert.deepEqual(store.getSnapshot().primaryTarget, { kind: 'conversation', conversationId: 42 })
    assert.deepEqual(store.getConversationWorkingSet().map(item => item.id), [1])
    await unmount()
  })

  test.each(['en', 'zh-CN'] as const)('keyword search merges bounded history with the working set and can undo a cold restore after closing (%s)', async locale => {
    let archived = makeConv(42, { title: 'Design archive', tags: ['review', ARCHIVED_TAG], stateChangeSeq: 5 })
    const silent = makeConv(43, { title: 'Design draft' })
    const local = makeConv(1, { title: 'Design live' })
    const queries: URLSearchParams[] = []
    const patches: Record<string, unknown>[] = []
    let summaryReads = 0
    let closeCount = 0
    setFetch(async (input, init) => {
      const url = new URL(urlStrOf(input), 'http://localhost')
      if (url.pathname === '/api/conversations') {
        const ids = url.searchParams.get('conversationIds')
        if (ids) {
          assert.deepEqual(JSON.parse(ids), [42])
          assert.equal(url.searchParams.get('withWatermark'), 'true')
          summaryReads++
          return jsonOk({ conversations: [archived], watermark: { bootId: 'test', seq: 1 } })
        }
        queries.push(url.searchParams)
        assert.equal(url.searchParams.get('q'), 'design')
        assert.equal(url.searchParams.get('withRevision'), 'true')
        return url.searchParams.get('cursor') === 'more'
          ? jsonOk({ conversations: [silent], revision: 'test:1' })
          : jsonOk({ conversations: [archived, { ...local, title: 'Design stale' }], nextCursor: 'more', revision: 'test:1' })
      }
      if (url.pathname === '/api/conversations/42') {
        if (init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as { tags: string[] }
          patches.push(body)
          archived = { ...archived, tags: body.tags, stateChangeSeq: archived.stateChangeSeq + 1 }
          return jsonOk(archived)
        }
        assert.fail('Undo must use its scoped summary read')
      }
      return emptySearch('design')
    })
    const store = makeTestStore({ locale, conversations: [local], primaryTarget: { kind: 'overview' } })
    await mountModal(store, { initialScope: 'conversations', onClose: () => { closeCount++ } })
    assert.equal(queries.length, 0)
    await actType(getInput(), 'design')
    await waitForCondition(() => hasRow('conv:42') && !!document.querySelector('[data-omnibox-load-more="true"]'))
    assert.equal(getRows().filter(row => row.dataset.omniboxId === 'conv:1').length, 1)
    assert.ok(rowById('conv:1')?.textContent?.includes('Design live'))
    await actClick(document.querySelector('[data-omnibox-load-more="true"]'))
    await waitForCondition(() => hasRow('conv:43'))
    assert.deepEqual(queries.map(query => [query.get('limit'), query.get('cursor')]), [['32', null], ['98', 'more']])

    await actPointerDown(rowById('conv:42')?.querySelector('.omnibox-row-more-btn'))
    const restoreLabel = locale === 'en' ? 'Restore' : '恢复'
    await actClick([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent?.trim() === restoreLabel))
    await waitForCondition(() => patches.length === 1)
    archived = { ...archived, tags: ['review', 'added'], stateChangeSeq: archived.stateChangeSeq + 1 }
    await actClick(rowById('conv:43'))
    assert.equal(closeCount, 1)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 43 })
    await unmount()
    await store.getSnapshot().notices.find(notice => notice.action?.label === (locale === 'en' ? 'Undo' : '撤销'))?.action?.onAction()
    assert.deepEqual(patches, [{ tags: ['review'], expectedStateSeq: 5 }, { tags: ['review', 'added', ARCHIVED_TAG], expectedStateSeq: 7 }])
    assert.equal(summaryReads, 1)
    assert.deepEqual(store.getConversationWorkingSet(), [local])
  })

  test('Pinyin, initials and compact title search bring cold history into the ranked rows', async () => {
    const archived = makeConv(42, { title: '重构归档报告', tags: [ARCHIVED_TAG] })
    const silent = makeConv(43, { title: 'API Design Review' })
    const examples = [
      ['chonggou', archived, '重构'], ['cggd', archived, '重构归档'],
      ['adr', silent, 'ADR'], ['dsgn', silent, 'Dsgn'],
    ] as const
    const matches = new Map<string, ReturnType<typeof makeConv>>(examples.map(([q, summary]) => [q, summary]))
    const queries: string[] = []
    setFetch(async input => {
      const url = new URL(urlStrOf(input), 'http://localhost')
      const q = url.searchParams.get('q') ?? ''
      if (url.pathname !== '/api/conversations') return emptySearch(q)
      if (url.searchParams.has('conversationIds')) {
        assert.equal(url.searchParams.get('conversationIds'), '[43]')
        return jsonOk({ conversations: [silent], watermark: { bootId: 'test', seq: 1 } })
      }
      queries.push(q)
      const summary = url.searchParams.get('fuzzy') === 'true' ? matches.get(q) : undefined
      return jsonOk({ conversations: summary ? [summary] : [], revision: 'test:1' })
    })
    const store = makeTestStore({ conversations: [makeConv(1)], primaryTarget: { kind: 'overview' } })
    await mountModal(store, { initialScope: 'conversations' })
    const input = getInput()
    for (const [query, summary, expected] of examples) {
      await actType(input, query)
      const highlights = () => [...(rowById(`conv:${summary.id}`)?.querySelectorAll('.nav-item-label mark') ?? [])]
        .map(mark => mark.textContent).join('')
      await waitForCondition(() => highlights() === expected)
    }
    await actKey(input, 'Enter')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: silent.id })
    assert.deepEqual(queries, examples.map(([q]) => q))
    assert.deepEqual(store.getConversationWorkingSet().map(summary => summary.id), [1])
  })

  test('cold message and plugin hits preserve entry anchors and symbolic conversation targets', async () => {
    const cold = makeConv(77, { title: 'Cold message title', profileId: 'past' })
    const requests: URLSearchParams[] = []
    setFetch(async input => {
      const url = new URL(urlStrOf(input), 'http://localhost')
      if (url.pathname === '/api/conversations') {
        const params = url.searchParams
        requests.push(params)
        if (params.has('conversationIds')) return jsonOk({ conversations: [cold], watermark: { bootId: 'test', seq: 1 } })
        if (params.has('profileId')) {
          assert.equal(params.get('level'), 'top')
          return jsonOk({ conversations: [makeConv(82, { profileId: 'past', pinned: true })] })
        }
        if (params.has('tag') && params.get('pinned') === 'false') return jsonOk({ conversations: [makeConv(83, { tags: ['past'] })] })
        return jsonOk({ conversations: [] })
      }
      if (url.pathname === '/api/omnibox/search') return jsonOk({
        query: 'report', messages: [{ conversationId: cold.id, entryId: 4, snippet: 'report body' }],
        pluginItems: [{ id: 'ext:reports/status', pluginId: 'ext:reports', itemId: 'status', title: 'Report status',
          target: 'conversation:profile:past', secondaryAction: { label: 'Open tagged report', target: 'conversation:tag:past' } },
        { id: 'ext:reports/entry', pluginId: 'ext:reports', itemId: 'entry', title: 'Report entry', target: 'conversation:84?entry=6' }],
      } satisfies OmniboxSearchResponse)
      return jsonOk({})
    })
    const store = makeTestStore({ primaryTarget: { kind: 'overview' }, conversations: [makeConv(1, { profileId: 'past', tags: ['past'] })] })
    const opened: Array<{ target: unknown; opts: unknown }> = []
    stubStoreActions(store, { openTarget: (target, opts) => { opened.push({ target, opts }) } })
    await mountModal(store)
    await actType(getInput(), 'report')
    await waitForCondition(() => rowById('msg:77:4')?.textContent?.includes(cold.title) === true && hasRow('plugin-hit:ext:reports/status'))
    const status = rowById('plugin-hit:ext:reports/status')!
    await actClick(status.querySelector('.omnibox-secondary-btn'))
    await actClick(status)
    await actClick(rowById('plugin-hit:ext:reports/entry'))
    await actClick(rowById('msg:77:4'))
    assert.deepEqual(opened, [
      { target: { kind: 'conversation', conversationId: 83 }, opts: undefined },
      { target: { kind: 'conversation', conversationId: 82 }, opts: undefined },
      { target: { kind: 'conversation', conversationId: 84, entryId: 6 }, opts: undefined },
      { target: { kind: 'conversation', conversationId: 77 }, opts: { highlightEntryId: 4 } },
    ])
    assert.deepEqual(requests.flatMap(params => params.getAll('conversationIds')), ['[77]'])
    assert.ok(requests.every(params => Number(params.get('limit')) > 0))
  })

  test('scope tabs (Tab/Shift+Tab/ArrowLeft/ArrowRight), View all jump, and primary/split/secondary row actions', async () => {
    setFetch(async () => emptySearch('skill'))
    const skills = Array.from({ length: 8 }, (_, idx) => ({ id: `skill-${idx}`, name: `Skill Alpha ${idx}`, description: 'Skill', source: 'data' as const, references: [] }))
    const store = makeTestStore({ activeModal: { kind: 'command-palette' }, skills, conversations: [makeConv(1, { title: 'Skill planning' })], profiles: [{ id: 'coder', name: 'Coder' }], primaryTarget: { kind: 'overview' } })

    await mountModal(store)
    const input = getInput()
    assert.equal(getRows().some((r) => r.textContent?.includes('Skill Alpha 0')), false)
    assert.ok((document.querySelector('.palette-footer-hints')?.textContent ?? '').includes('←→'))

    // ArrowLeft/Right cycles scopes when empty; Shift+ArrowRight ignored
    for (const expected of ['activity', 'tabs', 'conversations']) { await actKey(input, 'ArrowRight'); assert.equal(isScopeActive(expected), true); assert.ok(document.activeElement === input) }
    for (let i = 0; i < 3; i++) await actKey(input, 'ArrowLeft')
    assert.equal(isScopeActive('all'), true)
    await actKey(input, 'ArrowLeft')
    assert.equal(isScopeActive('commands'), true)
    assert.equal((await actKey(input, 'ArrowRight', { shiftKey: true })).defaultPrevented, false)
    await actKey(input, 'Tab')
    assert.equal(isScopeActive('all'), true)

    // Non-empty query preserves ArrowLeft for caret editing; Tab still cycles; View all jumps
    await actType(input, 'Skill Alpha')
    assert.ok((document.querySelector('.palette-footer-hints')?.textContent ?? '').includes('Tab'))
    assert.equal((await actKey(input, 'ArrowLeft')).defaultPrevented, false)
    assert.ok(document.querySelector('.omnibox-view-all-btn')?.textContent?.includes('View all 8'))

    for (const expected of ['activity', 'tabs', 'conversations', 'pages']) { await actKey(input, 'Tab'); assert.equal(isScopeActive(expected), true) }
    assert.equal(getRows().filter((r) => r.textContent?.includes('Skill Alpha')).length, 8)
    for (let i = 0; i < 4; i++) await actKey(input, 'Tab', { shiftKey: true })
    assert.equal(isScopeActive('all'), true)
    await actClick(document.querySelector('.omnibox-view-all-btn'))
    assert.equal(getRows().filter((r) => r.textContent?.includes('Skill Alpha')).length, 8)

    // Alt+Enter, secondary button, and Mod+Enter split on dedup profile row
    const opened: Array<{ target: unknown; opts: unknown }> = []
    const origOpen = store.actions.openTarget
    stubStoreActions(store, { openTarget: (t, o) => { opened.push({ target: t, opts: o }); origOpen(t, o) } })
    let closedCount = 0
    const openCoder = async () => { await mountModal(store, { onClose: () => { closedCount++ } }); const inp = getInput(); await actType(inp, 'coder'); return inp }

    await actKey(await openCoder(), 'Enter', { altKey: true })
    assert.deepEqual([closedCount, opened[0]?.target], [1, { kind: 'profiles', profileId: 'coder' }])
    await openCoder()
    await actClick(document.querySelector('[data-omnibox-id="profile:coder"] .omnibox-secondary-btn'))
    assert.deepEqual([closedCount, opened[1]?.target], [2, { kind: 'profiles', profileId: 'coder' }])
    await actKey(await openCoder(), 'Enter', { ctrlKey: true })
    assert.deepEqual([closedCount, opened[2]?.target, opened[2]?.opts], [3, { kind: 'agent', profileId: 'coder', draftId: standbyDraftKey({ panel: 'primary', profileId: 'coder' }) }, { split: true }])
  })

  const topicOptions = {
    primaryTarget: { kind: 'conversation' as const, conversationId: 2 },
    conversations: [makeConv(1), makeConv(2, { profileId: 'assistant' })],
    profiles: [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }],
  }
  const workbench = { kind: 'workbench', conversationId: 1, tab: 'artifacts' } as const
  const topicRow = () => rowById('builtin:new-conversation')

  test('primary conversation menu searches all conversations for comparison and respects current workbench availability', async t => {
    const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
    let wide = true
    const media = mockMatchMedia(q => wide && q.includes('min-width: 1024px'))
    t.onTestFinished(media.restore)
    const store = makeTestStore({ ...topicOptions, conversationDetails: { 2: { ...topicOptions.conversations[1]!, entries: [] } } })
    function Harness() {
      const modal = useActiveModal()
      return <>
        <ConversationPane conversationId={2} />
        {modal?.kind === 'command-palette' && <OmniboxModal {...modal} onClose={() => store.actions.setActiveModal(null)} />}
      </>
    }
    await mountEl(<HostStoreProviders value={store}><Harness /></HostStoreProviders>)
    const more = document.querySelector<HTMLButtonElement>('button[aria-label="More conversation actions"]')!
    const compare = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === 'Compare with another conversation')
    await actPointerDown(more)
    await actClick(compare())
    assert.ok(isScopeActive('conversations'))
    assert.ok(document.activeElement === getInput())
    await actKey(getInput(), 'Escape')
    await waitForCondition(() => document.activeElement === more)
    await actPointerDown(more)
    await actClick(compare())
    await actType(getInput(), '#1')
    await actKey(getInput(), 'Enter')
    assert.deepEqual(store.getPrimaryTarget(), topicOptions.primaryTarget)
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 1 })
    assert.equal(store.getFocusedPanel(), 'split')
    act(() => store.actions.setRightLocked(true))
    await actPointerDown(more)
    assert.ok(!compare())
    act(() => store.actions.setRightLocked(false))
    assert.ok(compare())
    wide = false
    await act(async () => media.notify())
    assert.ok(!compare())
    wide = true
    await act(async () => media.notify())
    await actClick(compare())
    await actType(getInput(), '#1')
    wide = false
    await act(async () => media.notify())
    await actKey(getInput(), 'Enter')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.ok(!store.getRightOpen())
  })

  test('new topic exposes its split hint and menu and opens the active role in the workbench', async () => {
    const store = makeTestStore(topicOptions)
    await mountModal(store)
    assert.ok(topicRow()?.title.includes('open in workbench'))
    await actPointerDown(topicRow()?.querySelector('.omnibox-row-more-btn'))
    const split = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('Open in workbench'))
    await actClick(split)
    assert.deepEqual(store.getRightTarget(), { kind: 'agent', profileId: 'assistant', draftId: standbyDraftKey({ panel: 'primary', profileId: 'assistant' }) })
    assert.deepEqual(store.getPrimaryTarget(), topicOptions.primaryTarget)
  })

  test('search and new topic share the locked workbench owner', async () => {
    const requests: string[] = []
    setFetch(async url => { requests.push(urlStrOf(url)); return emptySearch('new topic') })
    const store = makeTestStore(topicOptions)
    store.actions.openRightWorkbench({ conversationId: 1, tab: workbench.tab })
    store.actions.setRightLocked(true)
    store.actions.setFocusedPanel('split')
    await mountModal(store)
    await actType(getInput(), 'new topic')
    await waitForCondition(() => requests.some(url => url.includes('/api/omnibox/search')))
    assert.ok(requests.some(url => url.includes('conversationId=1') && url.includes('profileId=coder')))
    await actClick(topicRow())
    assert.deepEqual(store.getRightTarget(), { kind: 'agent', profileId: 'coder', draftId: standbyDraftKey({ panel: 'primary', profileId: 'coder' }) })
    assert.deepEqual(store.getPrimaryTarget(), topicOptions.primaryTarget)
  })

  test('Mod+K on a narrow project deep link opens the right project standby and preserves the left conversation', async () => {
    const { happyDOM } = window as Window & { happyDOM?: { setViewport(size: { width: number; height: number }): void } }
    assert.ok(happyDOM)
    const viewport = { width: window.innerWidth, height: window.innerHeight }
    happyDOM.setViewport({ width: 375, height: 760 })
    try {
      const pluginId = 'builtin:projects'
      const store = makeTestStore({
        ...topicOptions, plugins: [makePlugin(pluginId, 'Projects')],
        uiContributions: [
          { pluginId, surface: 'screen', spec: { id: 'projects', label: 'Projects', workspaceTabs: { keyParams: ['projectId'] } } },
          { pluginId, surface: 'sidebar.item', spec: {
            id: 'projects', label: 'Projects', target: 'screen:builtin:projects/projects',
            conversationGroups: { doc: 'directory', label: 'Project', groupParam: 'projectId' },
          } },
        ],
        pluginDocs: { 'builtin:projects/directory': {
          revision: 1, byConversation: { '2': 'alpha' },
          groups: [{ id: 'alpha', label: 'Alpha' }, { id: 'beta', label: 'Beta', profileId: 'coder' }],
        } },
      })
      store.navActions.applyExternalLocation(parseLocationHash('#/c/2?right=views/builtin:projects/projects&ssp.projectId=beta'))
      assert.equal(store.getFocusedPanel(), 'primary')
      function Palette() {
        useGlobalShortcuts(store)
        return useActiveModal()?.kind === 'command-palette' ? <OmniboxModal onClose={() => store.actions.setActiveModal(null)} /> : null
      }
      await mountEl(<HostStoreProviders value={store}><Palette /></HostStoreProviders>)
      dispatchWindowKey(modInit('k'))
      await actClick(topicRow())
      assert.match(decodeURIComponent(formatLocationHash(store.getLocationState())), /^#\/c\/2\?right=a\/coder\/scope\/builtin:projects\/beta\?draft=[a-f0-9]{32}$/)
    } finally { happyDOM.setViewport(viewport) }
  })

  test('async search: Sync-Upper pinning, surface params, AbortController, safe <mark>, degraded notice, and exact ID skips message search', async () => {
    const requests: Array<{ url: string; signal: AbortSignal | undefined; resolve: (res: Response) => void }> = []
    const history: typeof requests = []
    setFetch((input, init) => new Promise<Response>((resolve) => {
      const url = new URL(urlStrOf(input), 'http://localhost')
      if (url.searchParams.get('conversationIds') === '[99]') {
        resolve(jsonOk({ conversations: [makeConv(99)], watermark: { bootId: 'test', seq: 1 } }))
        return
      }
      const pending = url.pathname === '/api/conversations' && url.searchParams.has('q') ? history : requests
      pending.push({ url: url.href, signal: init?.signal ?? undefined, resolve })
    }))
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' }, primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Active thread' }), makeConv(11, { title: 'Deploy notes' })],
      skills: [{ id: 'deploy-one', name: 'Deploy One', description: 'First', source: 'data', references: [] }, { id: 'deploy-two', name: 'Deploy Two', description: 'Second', source: 'data', references: [] }],
    })
    await mountModal(store, { searchDebounceMs: 25 })
    assert.equal(requests.length, 0)

    const input = getInput()
    await actType(input, 'dep')
    await waitForCondition(() => requests.length === 1 && history.length === 1)
    for (const part of ['/api/omnibox/search', 'surface=conversation', 'conversationId=1', 'profileId=coder']) assert.ok(requests[0]!.url.includes(part))

    await actType(input, 'deploy')
    assert.equal(requests[0]!.signal?.aborted, true)
    assert.equal(history[0]!.signal?.aborted, true)
    await actKey(input, 'ArrowDown')
    assert.equal(selectedId(), 'skill:deploy-one')
    await waitForCondition(() => requests.length === 2 && history.length === 2)

    await act(async () => {
      history[1]!.resolve(jsonOk({ conversations: [] }))
      history[0]!.resolve(jsonOk({ conversations: [makeConv(40, { title: 'Deploy stale result' })] }))
      requests[1]!.resolve(jsonOk({
        query: 'deploy',
        messages: [{ conversationId: 99, entryId: 101, title: '<b>Release</b>', snippet: 'run <script>deploy</script> now', highlights: [{ start: 12, end: 18 }] }],
        pluginItems: [{ id: 'builtin:workflow/wf-1', pluginId: 'builtin:workflow', itemId: 'wf-1', kind: 'resource', title: { en: 'Deploy Pipeline #1', 'zh-CN': '部署流水线 #1' }, target: 'screen:builtin:workflow/runs?runId=wf-1', score: 95 }],
        messagesUnavailable: false, failedPlugins: ['ext:slow'],
      } satisfies OmniboxSearchResponse))
      await Promise.resolve()
    })
    assert.equal(selectedId(), 'skill:deploy-one')
    assert.equal(hasRow('conv:40'), false)
    assert.ok(document.querySelector('.omnibox-zone-divider') && document.querySelectorAll('.palette-listbox script').length === 0)
    assert.deepEqual([...document.querySelectorAll('.palette-hit-snippet mark.palette-highlight')].map((m) => m.textContent), ['deploy'])
    assert.ok(document.querySelector('.palette-status-notice')?.textContent?.includes('ext:slow'))

    await actClick(rowById('plugin-hit:builtin:workflow/wf-1'))
    assert.equal(window.localStorage.getItem(OMNIBOX_FRECENCY_STORAGE_KEY), null)

    const countBefore = requests.length
    await actType(input, '#999')
    await waitForCondition(() => requests.length === countBefore + 1)
    const directRequest = requests[countBefore]!
    const directUrl = new URL(directRequest.url, 'http://localhost')
    assert.equal(directUrl.pathname, '/api/conversations')
    assert.equal(directUrl.searchParams.get('conversationIds'), '[999]')
    await act(async () => directRequest.resolve(jsonOk({ conversations: [], watermark: { bootId: 'test', seq: 1 } })))
    await flushMacrotask(40)
    assert.equal(requests.length, countBefore + 1)
    assert.equal(history.length, 2)
    assert.ok(document.querySelector('.palette-empty')?.textContent?.includes('No matching results'))
  })

  test('SWR suggest cache, revalidation, First-Paint Anchor anti-race, Context Pill, Backspace/Esc, models fallback & regressions', async () => {
    const fetchLog: string[] = []
    let pendingSearch: ((res: Response) => void) | undefined
    let pendingSuggest: (() => void) | undefined
    let deferSuggest = false
    let suggestCount = 0
    let partialCalls = 0
    let tiersCalls = 0
    let tiersEnabled = true
    let fakeNow = 10_000
    let models503 = false
    function suggest(response: () => Response) {
      if (!deferSuggest) return Promise.resolve(response())
      deferSuggest = false
      return new Promise<Response>((resolve) => { pendingSuggest = () => resolve(response()) })
    }

    setFetch((url) => {
      const u = urlStrOf(url)
      fetchLog.push(u)
      if (u.includes('/api/omnibox/suggest')) {
        if (u.includes('surface=models')) {
          if (models503) return Promise.resolve(jsonOk({ error: 'unavailable' }, 503))
          tiersCalls++
          return Promise.resolve(jsonOk({ surface: { kind: 'models' }, items: tiersEnabled ? [{ id: 'builtin:tiers/fast', pluginId: 'builtin:tiers', itemId: 'fast', kind: 'resource', title: 'Fast Tier', target: 'models', score: 90, contextMatch: 'domain' }] : [] } satisfies OmniboxSuggestResponse))
        }
        if (u.includes('pluginId=ext%3Aother')) {
          const mk = () => jsonOk({ surface: { kind: 'screen', pluginId: 'ext:other', screenId: 'board' }, items: [{ id: 'ext:other/board-1', pluginId: 'ext:other', itemId: 'board-1', kind: 'resource', title: 'Other Board Item', target: 'screen:ext:other/board', score: 90, contextMatch: 'primary' }] } satisfies OmniboxSuggestResponse)
          return suggest(mk)
        }
        if (u.includes('screenId=partial')) {
          partialCalls++
          return Promise.resolve(jsonOk(partialCalls === 1
            ? { surface: { kind: 'screen', pluginId: 'ext:notes', screenId: 'partial' }, items: [{ id: 'ext:notes/partial-1', pluginId: 'ext:notes', itemId: 'partial-1', kind: 'resource', title: 'Partial Note', target: 'screen:ext:notes/partial', score: 80, contextMatch: 'primary' }], failedPlugins: ['ext:slow'] }
            : { surface: { kind: 'screen', pluginId: 'ext:notes', screenId: 'partial' }, items: [{ id: 'ext:notes/recovered-2', pluginId: 'ext:notes', itemId: 'recovered-2', kind: 'resource', title: 'Recovered Note', target: 'screen:ext:notes/partial', score: 95, contextMatch: 'primary' }] }))
        }
        const seq = ++suggestCount
        const mk = () => jsonOk({ surface: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { folder: 'work' } }, items: [{ id: `ext:notes/recent-${seq}`, pluginId: 'ext:notes', itemId: `recent-${seq}`, kind: 'resource', title: `Recent Note #${seq}`, target: `screen:ext:notes/library?note=recent-${seq}`, score: 90, contextMatch: 'primary' }] } satisfies OmniboxSuggestResponse)
        return suggest(mk)
      }
      if (u.includes('/api/omnibox/search')) return new Promise<Response>((r) => { pendingSearch = r })
      return Promise.resolve(jsonOk({}))
    })

    let closed = false
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { folder: 'work' } },
      plugins: [makePlugin('ext:notes', 'Notes'), makePlugin('ext:other', 'Other')],
      uiContributions: [
        { pluginId: 'ext:notes', surface: 'screen', spec: { id: 'library', label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'book-open' } },
        { pluginId: 'ext:notes', surface: 'screen', spec: { id: 'partial', label: 'Partial Notes' } },
        { pluginId: 'ext:other', surface: 'screen', spec: { id: 'board', label: 'Other Board' } },
      ],
      skills: [
        { id: 'deploy-skill', name: 'Deploy Skill', description: 'Deploy', source: 'data', references: [] },
        { id: 'beta-skill', name: 'Beta Skill', description: 'Beta', source: 'data', references: [] },
      ],
    })
    const open = (s = store) => mountModal(s, { onClose: () => { closed = true }, suggestNow: () => fakeNow })

    // 1. Fresh SWR hit -> expired SWR stale-while-revalidate
    await open()
    assert.equal(suggestCount, 1)
    assert.ok(document.querySelector('[data-omnibox-section="surface-context"]')?.textContent?.includes('In Notes Library'))
    assert.equal(hasRow('plugin-hit:ext:notes/recent-1'), true)
    fakeNow += 10_000; await open(); assert.equal(suggestCount, 1)
    fakeNow += 35_000; deferSuggest = true; await open()
    assert.deepEqual([suggestCount, hasRow('plugin-hit:ext:notes/recent-1')], [2, true])
    await act(async () => { pendingSuggest!(); await Promise.resolve() })
    assert.equal(hasRow('plugin-hit:ext:notes/recent-2'), true)

    // 2. First-Paint Anchor anti-race on initial & non-prefix edit
    const input = getInput()
    for (const [query, note, title, param] of [
      ['deploy', 'deploy-doc', 'Deploy Note', 'deploy-doc'],
      ['beta', 'note-beta', 'Beta Note', 'beta'],
    ] as const) {
      pendingSearch = undefined
      await actType(input, query)
      const anchor = `skill:${query}-skill`
      if (query === 'beta') assert.equal(hasRow('plugin-hit:ext:notes/deploy-doc'), false)
      assert.equal(selectedId(), anchor)
      await waitForCondition(() => pendingSearch !== undefined)
      assert.equal(selectedId(), anchor)
      const hit = {
        id: `ext:notes/${note}`, pluginId: 'ext:notes', itemId: note, kind: 'resource', title,
        target: `screen:ext:notes/library?note=${param}`, score: 96, contextMatch: 'primary',
      } as const
      await act(async () => pendingSearch!(jsonOk({ query, messages: [], pluginItems: [hit] } satisfies OmniboxSearchResponse)))
      assert.deepEqual([getRows()[0]?.dataset.omniboxId, getRows()[1]?.dataset.omniboxId, selectedId()], [`plugin-hit:${hit.id}`, anchor, anchor])
    }

    // 3. Context Pill UI, > prefix suspend, Backspace clear, Tab + layered Esc
    await actKey(input, 'ArrowUp')
    assert.equal(selectedId(), 'plugin-hit:ext:notes/note-beta')
    await actClick(document.querySelector('[data-omnibox-section-filter="true"]'))
    await waitForCondition(() => !!fetchLog.at(-1)?.includes('contextOnly=true'))
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"]')?.textContent?.includes('In Notes Library'))
    assert.ok(fetchLog.at(-1)!.includes('contextOnly=true') && !hasRow('skill:beta-skill'))
    await actType(input, '> theme')
    assert.equal(document.querySelector<HTMLElement>('[data-omnibox-context-pill="active"]')?.dataset.suspended, 'true')
    await actType(input, '')
    await actKey(input, 'Backspace')
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"]') === null)
    await actClick(document.querySelector('[data-omnibox-context-toggle="true"]'))
    await actKey(input, 'Tab')
    await actKey(input, 'Escape'); assert.ok(document.querySelector('[data-omnibox-context-pill="active"]') === null && !closed)
    await actKey(input, 'Escape'); assert.equal(closed, false)
    await actKey(input, 'Escape'); assert.equal(closed, true)

    // 4. Partial-failure SWR retry + surface switch zero-flash
    unmount()
    store.navActions.applyPrimaryTarget({ kind: 'screen', pluginId: 'ext:notes', screenId: 'partial' })
    await open()
    assert.deepEqual([partialCalls, hasRow('plugin-hit:ext:notes/partial-1')], [1, true])
    fakeNow += 1_000; await open()
    assert.deepEqual([partialCalls, hasRow('plugin-hit:ext:notes/recovered-2')], [2, true])
    deferSuggest = true
    await act(async () => { store.navActions.applyPrimaryTarget({ kind: 'screen', pluginId: 'ext:other', screenId: 'board' }) })
    assert.equal(hasRow('plugin-hit:ext:notes/recovered-2'), false)
    await act(async () => { pendingSuggest!(); await Promise.resolve() })
    assert.equal(hasRow('plugin-hit:ext:other/board-1'), true)

    // 5. Models 503 degraded notice + plugin-disable SWR invalidation
    models503 = true
    await mountModal(makeTestStore({ activeModal: { kind: 'command-palette' }, primaryTarget: { kind: 'models' }, providers: [{ id: 'acme-gw', label: 'Acme Gateway', baseUrl: 'https://acme.example.com/v1', protocol: 'openai', models: ['gpt-5'], enabled: true }], credentials: [{ id: 'acme-gw', configured: true }] }))
    const mIds = getRows().map((r) => r.dataset.omniboxId)
    assert.ok(mIds.includes('builtin:create-model-gateway') && mIds.includes('builtin:open-models-defaults') && mIds.includes('provider:acme-gw'))
    assert.ok(document.querySelector('.palette-status-notice')?.textContent?.includes('Contextual suggestions are temporarily unavailable'))

    models503 = false
    await open(makeTestStore({ activeModal: { kind: 'command-palette' }, primaryTarget: { kind: 'models' }, plugins: [makePlugin('builtin:tiers', 'Model Tiers', true)] }))
    assert.deepEqual([tiersCalls, hasRow('plugin-hit:builtin:tiers/fast')], [1, true])
    fakeNow += 5_000; tiersEnabled = false
    await open(makeTestStore({ activeModal: { kind: 'command-palette' }, primaryTarget: { kind: 'models' }, plugins: [makePlugin('builtin:tiers', 'Model Tiers', false)] }))
    assert.deepEqual([tiersCalls, hasRow('plugin-hit:builtin:tiers/fast')], [2, false])
  })

  test('IME guard, layered Esc, plugin command preview/target, searchFocusAnchor highlight, and OmniboxRow layout/quick menu', async () => {
    setFetch(async () => emptySearch('x'))
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      plugins: [makePlugin('demo:tools', 'Demo Tools'), makePlugin('builtin:memory', 'Memory')],
      uiContributions: [
        { pluginId: 'demo:tools', surface: 'commandPalette', spec: { id: 'inspect', title: 'Inspect Tool', actionId: 'runInspect', client: { module: 'client.js', export: 'InspectView' } } },
        { pluginId: 'demo:tools', surface: 'commandPalette', spec: { id: 'go-archive', title: 'Open Archived Overview', target: 'overview?bucket=archived' } },
      ],
      pluginConfigCatalog: [{ pluginId: 'builtin:memory', pluginName: { en: 'Memory', 'zh-CN': '记忆' }, enabled: true, fields: [{ key: 'retentionDays', path: ['retentionDays'], type: 'number', secret: false, required: false, label: { en: 'Retention Days', 'zh-CN': '保留天数' } }] }],
    })
    let closed = false
    await mountModal(store, { onClose: () => { closed = true }, searchDebounceMs: 25 })
    const input = getInput()
    await actClick(rowById('plugin:demo:tools/inspect'))
    assert.ok(document.querySelector('.palette-preview') && !closed)

    await actKey(input, 'Tab')
    await actType(input, 'inspect')
    await act(async () => { input.dispatchEvent(new Event('compositionstart')); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    assert.ok(document.querySelector('.palette-preview') && input.value === 'inspect' && !closed)
    await act(async () => { input.dispatchEvent(new Event('compositionend')) })

    await actKey(input, 'Escape'); assert.ok(!document.querySelector('.palette-preview') && input.value === 'inspect')
    await actKey(input, 'Escape'); assert.equal(input.value, '')
    await actKey(input, 'Escape'); assert.equal(closed, false)
    await actKey(input, 'Escape'); assert.equal(closed, true)

    closed = false
    await mountModal(store, { onClose: () => { closed = true } })
    await actClick(rowById('plugin:demo:tools/go-archive'))
    assert.deepEqual([closed, store.getPrimaryTarget()], [true, { kind: 'overview', params: { bucket: 'archived' } }])

    // useSearchFocusAnchor landing highlight never serialized to URL hash
    let modalOpen = true
    let scrolled = false
    function LandingView({ showAnchor }: { showAnchor: boolean }) {
      useSearchFocusAnchor()
      return <div>{modalOpen && <OmniboxModal onClose={() => { modalOpen = false }} searchDebounceMs={25} />}{showAnchor && <div data-search-anchor="config:builtin:memory/retentionDays" ref={(el) => { if (el) el.scrollIntoView = () => { scrolled = true } }}>Retention</div>}</div>
    }
    const m = await mountEl(<HostStoreProviders value={store}><LandingView showAnchor={false} /></HostStoreProviders>)
    await actType(getInput(), 'retentionDays')
    await flushMacrotask()
    await actClick(rowById('plugin-config:builtin:memory/retentionDays'))
    assert.deepEqual([store.getPrimaryTarget(), store.getNavSlice().searchFocusAnchor?.anchorId, formatLocationHash({ primaryTarget: store.getPrimaryTarget(), rightFrame: null, activeModal: null })], [{ kind: 'plugins', pluginId: 'builtin:memory' }, 'config:builtin:memory/retentionDays', '#/settings/plugins/builtin:memory'])
    await m.rerender(<HostStoreProviders value={store}><LandingView showAnchor={true} /></HostStoreProviders>)
    await waitForCondition(() => scrolled)
    assert.equal(document.querySelector('[data-search-anchor="config:builtin:memory/retentionDays"]')?.classList.contains(SEARCH_FOCUS_HIGHLIGHT_CLASS), true)

    // P2-2: OmniboxRow title tooltip, breadcrumb shrinks first, quick menu split icon
    const style = document.createElement('style')
    style.textContent = readHostStyles()
    document.head.appendChild(style)
    try {
      const [{ OmniboxRow }, { createWebTranslator }] = await Promise.all([import('../src/omnibox/OmniboxRow.js'), import('../src/i18n/catalog.js')])
      const longTitle = 'Enable Advanced Telemetry Diagnostics Mode'
      const longBc = ['Settings', 'Plugins', 'Built-in Telemetry Extension Group', 'Nested Path']
      await mountEl(<HostStoreProviders value={store}><div style={{ width: '280px' }}><OmniboxRow item={{ id: 'plugin-config:demo/t', kind: 'setting', scope: 'pages', group: 'pages', title: longTitle, breadcrumb: longBc, icon: 'sliders', searchTerms: { primary: [longTitle] }, intent: { type: 'navigate', target: { kind: 'plugins', pluginId: 'demo' } } }} idx={0} isSelected={false} optionId="opt-0" searchText="" navRowTitle="Open" background={new Map()} t={createWebTranslator('en')} onExecute={() => {}} onHover={() => {}} /></div></HostStoreProviders>)
      const label = document.querySelector<HTMLElement>('.omnibox-row-title-line .nav-item-label')!
      const bc = document.querySelector<HTMLElement>('.omnibox-row-title-line .omnibox-breadcrumb')!
      assert.deepEqual([label.getAttribute('title'), bc.textContent, getComputedStyle(label).flexGrow, getComputedStyle(bc).flexGrow, getComputedStyle(bc).textOverflow], [longTitle, longBc.join(' / '), '0', '1', 'ellipsis'])
      await act(async () => { document.querySelector('.omnibox-row-more-btn')!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
      const splitItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Open in workbench'))!
      assert.ok(splitItem.querySelector('svg.lucide-columns-2') && !splitItem.querySelector('svg.lucide-circle'))
    } finally { style.remove() }
  })

  test('keyboard tabs workflow (MRU bounce, Alt+W batch close, dirty-guard dismiss, closed reopen) & Load more + Alt+Up/Down + precision keys', async () => {
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      conversations: [makeConv(1, { title: 'Alpha thread' }), makeConv(2, { title: 'Beta thread' }), makeConv(3, { title: 'Gamma thread' })],
      profiles: [{ id: 'coder', name: 'Coder' }], primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'conversation', conversationId: 3 }, focusedPanel: 'split',
    })
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.openTarget({ kind: 'overview' })
    store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
    store.actions.closeWorkspaceTab('c/3')
    store.actions.openTarget({ kind: 'overview' })
    store.actions.setFocusedPanel('split')

    let closeCount = 0
    await mountModal(store, { onClose: () => { closeCount++ } })
    assert.equal(getRows()[0]?.getAttribute('data-workspace-tab-key'), 'c/2')
    await actKey(getInput(), 'Enter')
    assert.deepEqual([closeCount, store.getPrimaryTarget()], [1, { kind: 'conversation', conversationId: 2 }])

    closeCount = 0
    await mountModal(store, { onClose: () => { closeCount++ } })
    const inp2 = getInput()
    await actKey(inp2, 'Tab'); await actKey(inp2, 'Tab')
    assert.deepEqual(getRows().map((r) => r.getAttribute('data-workspace-tab-key')), ['c/1', 'c/2', 'overview', 'c/3'])
    await actKey(inp2, 'ArrowDown'); await actKey(inp2, 'ArrowDown')
    assert.equal((await actKey(inp2, '∑', { code: 'KeyW', altKey: true })).defaultPrevented, true)
    assert.deepEqual([closeCount, store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'overview'), getRows()[2]?.getAttribute('aria-selected')], [0, false, 'true'])
    await actClick(rowById('closed-tab:c/3'))
    assert.deepEqual([closeCount, store.getPrimaryTarget()], [1, { kind: 'conversation', conversationId: 3 }])

    closeCount = 0; unmount()
    store.actions.openTarget({ kind: 'overview' })
    store.registerWorkspaceTabCloseGuard('c/3', async () => false)
    store.setWorkspaceTabDynamicMeta('c/3', { dirty: true })
    try {
      await mountModal(store, { onClose: () => { closeCount++ } })
      await actKey(getInput(), 'w', { code: 'KeyW', altKey: true })
      assert.deepEqual([closeCount, store.getWorkspaceTabs().strip.activeKey], [1, 'c/3'])
    } finally { store.registerWorkspaceTabCloseGuard('c/3', null) }

    // Load more (limit=100), Overview jump, Alt+Up/Down query recall, Alt+C Kbd, preview focus/Ctrl+Enter, Home/End, selectable View All & Load More
    const requestedUrls: string[] = []
    const invokedActions: Array<{ pluginId: string; actionId: string }> = []
    const openedTargets: Array<{ target: unknown }> = []
    setFetch(async (input) => {
      const url = urlStrOf(input); requestedUrls.push(url)
      const parsedUrl = new URL(url, 'http://localhost')
      if (parsedUrl.pathname === '/api/conversations') {
        const ids = JSON.parse(parsedUrl.searchParams.get('conversationIds') ?? '[]') as number[]
        return jsonOk({ conversations: ids.map(id => makeConv(id)), watermark: { bootId: 'test', seq: 1 } })
      }
      const query = parsedUrl.searchParams.get('q') ?? ''
      if (!query.includes('rate limit')) return emptySearch(query)
      const count = url.includes('limit=100') ? 30 : 20
      return jsonOk({ query, messages: Array.from({ length: count }, (_, i) => ({ conversationId: 200 + i, entryId: i + 1, title: `Incident ${i + 1}`, snippet: `rate limit hit #${i + 1}` })), pluginItems: [] } satisfies OmniboxSearchResponse)
    })
    const kbStore = makeTestStore({
      activeModal: { kind: 'command-palette' }, primaryTarget: { kind: 'skills' },
      skills: Array.from({ length: 8 }, (_, i) => ({ id: `skill-kb-${i}`, name: `Skill Alpha ${i}`, description: 'Alpha', source: 'data', references: [] })),
      profiles: Array.from({ length: 8 }, (_, i) => ({ id: `agent-alpha-${i}`, name: `Agent Alpha ${i}`, tags: [] })),
      conversations: [makeConv(1, { title: 'Rate limit triage' })],
      uiContributions: [{ pluginId: 'demo:tools', surface: 'commandPalette', spec: { id: 'inspect', title: 'Inspect Tool', actionId: 'run-inspect', client: { module: 'inspect.tsx', export: 'InspectPreview' } } }],
      actionOverrides: { invokePluginAction: async (pluginId, actionId) => { invokedActions.push({ pluginId, actionId }); return {} } },
    })
    const origOpenKb = kbStore.actions.openTarget
    stubStoreActions(kbStore, { openTarget: (t, o) => { openedTargets.push({ target: t }); origOpenKb(t, o) } })

    let kbClosed = 0
    await mountModal(kbStore, { onClose: () => { kbClosed++ } })
    const kbIn = getInput()
    assert.ok(document.querySelector('[data-omnibox-context-toggle="true"] kbd'))
    await actKey(kbIn, 'ç', { code: 'KeyC', altKey: true })
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"] kbd'))
    await actKey(kbIn, 'c', { code: 'KeyC', altKey: true })
    assert.ok(!document.querySelector('[data-omnibox-context-pill="active"]'))

    await actType(kbIn, 'Inspect Tool')
    await actClick(rowById('plugin:demo:tools/inspect'))
    const prevEl = document.querySelector<HTMLElement>('.palette-preview')!
    assert.ok(prevEl.contains(document.activeElement))
    assert.equal((await actKey(document.activeElement ?? prevEl, 'Tab')).defaultPrevented, false)
    await actKey(prevEl, 'Escape')
    assert.ok(!document.querySelector('.palette-preview') && document.activeElement === kbIn)
    await actClick(rowById('plugin:demo:tools/inspect'))
    await actKey(document.querySelector('.palette-preview')!, 'Enter', { ctrlKey: true })
    assert.deepEqual([kbClosed, invokedActions], [1, [{ pluginId: 'demo:tools', actionId: 'run-inspect' }]])

    await actType(kbIn, 'Agent Alpha')
    const viewAllOpt = document.querySelector<HTMLButtonElement>('.omnibox-view-all-btn[role="option"]')!
    await actKey(kbIn, 'End')
    assert.equal([...document.querySelectorAll<HTMLElement>('.palette-listbox [role="option"][data-idx]')].at(-1)?.getAttribute('aria-selected'), 'true')
    await actKey(kbIn, 'Home')
    assert.equal(document.querySelector('.palette-listbox [role="option"][data-idx="0"]')?.getAttribute('aria-selected'), 'true')
    for (let i = 0; i < Number(viewAllOpt.dataset.idx); i++) await actKey(kbIn, 'ArrowDown')
    await actKey(kbIn, 'Enter')
    assert.ok(isScopeActive('pages') || isScopeActive('commands'))

    await actClick(document.querySelector('[data-omnibox-scope="conversations"]'))
    await actType(kbIn, '"rate limit"')
    const messageCount = () => document.querySelectorAll('[data-omnibox-kind="message"]').length
    await waitForCondition(() => messageCount() === 20 && !!document.querySelector('[data-omnibox-load-more="true"]'))
    const loadMoreOpt = document.querySelector<HTMLButtonElement>('[data-omnibox-load-more="true"][role="option"]')!
    await actKey(kbIn, 'End')
    assert.equal(loadMoreOpt.getAttribute('aria-selected'), 'true')
    await actKey(kbIn, 'Enter')
    await waitForCondition(() => messageCount() === 30)
    assert.ok(requestedUrls.some((u) => u.includes('limit=100')))
    await actClick(document.querySelector('[data-omnibox-directory-btn="true"]'))
    assert.deepEqual(openedTargets.at(-1)?.target, { kind: 'overview', params: { q: 'rate limit' } })

    // In-memory Alt+Up/Down query recall (never persists to storage)
    await mountModal(kbStore, { onClose: () => {} })
    await actType(getInput(), 'triage'); await actKey(getInput(), 'Enter')
    assert.equal(window.sessionStorage.length, 0)
    await mountModal(kbStore, { onClose: () => {} })
    const in3 = getInput()
    assert.equal(in3.value, '')
    await actKey(in3, 'ArrowUp', { altKey: true }); assert.equal(in3.value, 'triage')
    await actKey(in3, 'ArrowDown', { altKey: true }); assert.equal(in3.value, '')
  })

  test('plugin-action secondaryAction (direct & ConfirmDialog), workspace files (pinyin/preview/capability/cache purge), quick rename/archive & preview isolation', async () => {
    // 1. plugin-action secondaryAction + ConfirmDialog
    const invoked: Array<{ pluginId: string; actionId: string; input: unknown; conversationId: number | undefined }> = []
    const openedTargets: unknown[] = []
    const notices: unknown[] = []
    setFetch(async () => jsonOk({
      query: 'deploy', messages: [],
      pluginItems: [
        { id: 'builtin:workflow/fast', pluginId: 'builtin:workflow', itemId: 'fast', kind: 'resource', title: 'Deploy Staging', target: 'screen:builtin:workflow/library?preset=fast', secondaryAction: { label: '运行', icon: 'play', actionId: 'run', input: { preset: 'fast' } }, score: 98 },
        { id: 'builtin:workflow/prod', pluginId: 'builtin:workflow', itemId: 'prod', kind: 'resource', title: 'Deploy Prod', target: 'screen:builtin:workflow/library?preset=prod', secondaryAction: { label: '运行', icon: 'play', actionId: 'run', input: { preset: 'prod' }, confirm: { title: '确认运行预设', description: '发布生产？', confirmText: '确认运行' } }, score: 96 },
      ],
    } satisfies OmniboxSearchResponse))
    const actStore = makeTestStore({
      locale: 'zh-CN', activeModal: { kind: 'command-palette' }, primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Active chat' })], plugins: [makePlugin('builtin:workflow', 'Workflows')],
      actionOverrides: {
        openTarget: (t) => { openedTargets.push(t) },
        invokePluginAction: async (pluginId, actionId, input, conversationId) => { invoked.push({ pluginId, actionId, input, conversationId }); return { run: { id: 'wf_1' } } },
        pushNotice: (n) => { notices.push(n) },
      },
    })
    let cc = 0
    const openDeploy = async () => {
      await mountModal(actStore, { onClose: () => { cc++ } })
      await actType(getInput(), 'deploy')
      await waitForCondition(() => hasRow('plugin-hit:builtin:workflow/fast'))
    }
    await openDeploy()
    await actClick(rowById('plugin-hit:builtin:workflow/fast')?.querySelector('.omnibox-secondary-btn'))
    assert.deepEqual([cc, openedTargets.length, notices.length, invoked[0]], [1, 0, 0, { pluginId: 'builtin:workflow', actionId: 'run', input: { preset: 'fast' }, conversationId: undefined }])

    await openDeploy()
    await actClick(rowById('plugin-hit:builtin:workflow/prod')?.querySelector('.omnibox-secondary-btn'))
    assert.deepEqual([invoked.length, cc], [1, 1])
    const dlg = document.querySelector<HTMLElement>('[role="alertdialog"]')!
    assert.match(dlg.textContent ?? '', /确认运行预设/)
    await actClick([...dlg.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '确认运行'))
    assert.deepEqual([cc, openedTargets.length, invoked[1]?.input], [2, 0, { preset: 'prod' }])

    // 2. Workspace files: pinyin snapshot cache, joint search + Alt+P preview + openFilePreview, missing capability & disable/logout purge
    const snapReqs: number[] = []
    const actReqs: string[] = []
    const fileOpens: unknown[] = []
    let suggestReqs = 0
    setFetch(async (input, init) => {
      const url = urlStrOf(input)
      if (url.includes('/api/actions/')) {
        actReqs.push(url)
        const { input: { query, conversationId } } = JSON.parse(String(init?.body)) as { input: { query: string; conversationId: number } }
        if (query === '') {
          snapReqs.push(conversationId)
          const files = conversationId === 1 ? ['AGENTS.md', '失败报告.md', '工具手册.md', 'src/omnibox/matcher.ts'] : ['README.md', '工具清单.md']
          return jsonOk({ items: files.map((id) => ({ id, label: id.split('/').pop()!, hint: id, icon: 'file-code' })) })
        }
        return jsonOk({ items: query === 'shibai' ? [{ id: 'server-match.md', label: 'server-match.md' }] : query === 'matcher' ? [{ id: 'src/omnibox/matcher.ts', label: 'matcher.ts', hint: 'src/omnibox/matcher.ts', icon: 'file-code' }] : [] })
      }
      if (url.includes('/api/conversations/1/files/content')) return new Response('export function scoreOmniboxItem() {}\n', { status: 200, headers: { 'Content-Type': 'text/plain', 'x-helmx-resolved-path': encodeURIComponent('/repo/src/omnibox/matcher.ts'), 'x-helmx-workspace-path': encodeURIComponent('src/omnibox/matcher.ts'), 'x-helmx-inside-cwd': '1' } })
      if (url.includes('/api/omnibox/suggest')) { suggestReqs++; return jsonOk({ surface: { kind: 'screen', pluginId: 'custom:notes', screenId: 'home' }, items: [{ id: 'custom:notes/n1', pluginId: 'custom:notes', itemId: 'n1', title: 'Alpha Note', target: 'screen:custom:notes/home?note=n1', score: 90, contextMatch: 'primary' }], failedPlugins: [] } satisfies OmniboxSuggestResponse) }
      if (url.includes('/api/omnibox/search')) return jsonOk({ query: 'matcher', messages: [{ conversationId: 1, entryId: 42, title: 'Omnibox Polish', snippet: 'Updated matcher rules', highlights: [{ start: 8, end: 15 }] }], pluginItems: [] } satisfies OmniboxSearchResponse)
      return jsonOk({})
    })

    // Without capability -> zero workspace requests
    const notesUi: PluginUiContribution = { pluginId: 'custom:notes', surface: 'screen', spec: { id: 'home', label: 'Notes Home' } }
    await mountModal(makeTestStore({ activeModal: { kind: 'command-palette' }, primaryTarget: { kind: 'conversation', conversationId: 1 }, conversations: [makeConv(1, { cwd: '/repo' })], plugins: [makePlugin('custom:notes', 'Notes')], uiContributions: [notesUi] }))
    await actType(getInput(), 'matcher'); await flushMacrotask()
    assert.equal(actReqs.length, 0)

    const ws = wsCompleter('custom:files', 'search_files')
    const wsStore = makeTestStore({
      activeModal: { kind: 'command-palette' }, primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: '处理失败', cwd: '/repo' }), makeConv(2, { title: '工具索引', cwd: '/two' })],
      plugins: [makePlugin('custom:files', 'Files'), makePlugin('custom:notes', 'Notes')],
      uiContributions: [notesUi, ws.ui], actions: [ws.action],
    })
    stubStoreActions(wsStore, { openFilePreview: (o) => { fileOpens.push(o) } })
    let wsClosed = 0
    await mountModal(wsStore, { onClose: () => { wsClosed++ } })
    const wsIn = getInput()
    const wsIds = () => getRows().flatMap((r) => r.dataset.omniboxId?.startsWith('workspace-file:') ? [r.dataset.omniboxId] : []).sort()

    await actType(wsIn, 'shibai'); await waitForCondition(() => hasRow('workspace-file:1:失败报告.md'))
    assert.deepEqual(wsIds(), ['workspace-file:1:server-match.md', 'workspace-file:1:失败报告.md'])
    await actType(wsIn, 'gongju'); await waitForCondition(() => hasRow('workspace-file:1:工具手册.md'))
    assert.deepEqual([wsIds(), snapReqs], [['workspace-file:1:工具手册.md'], [1]])

    // Joint search + Alt+P file preview + Esc + click openFilePreview
    await actType(wsIn, 'matcher')
    await waitForCondition(() => hasRow('msg:1:42') && hasRow('workspace-file:1:src/omnibox/matcher.ts'))
    const fileRow = rowById('workspace-file:1:src/omnibox/matcher.ts')!
    assert.ok(rowById('msg:1:42') && fileRow.querySelector('.omnibox-subtitle mark.palette-highlight')?.textContent?.toLowerCase() === 'matcher')
    for (let i = 0; i < Number(fileRow.dataset.idx); i++) await actKey(wsIn, 'ArrowDown')
    assert.equal((await actKey(wsIn, 'π', { code: 'KeyP', altKey: true })).defaultPrevented, true)
    assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]')?.textContent?.includes('scoreOmniboxItem'))
    await actKey(wsIn, 'Escape')
    assert.ok(!document.querySelector('[data-testid="omnibox-item-preview"]') && wsIn.value === 'matcher' && wsClosed === 0)
    await actClick(fileRow)
    assert.deepEqual([wsClosed, fileOpens[0]], [1, { conversationId: 1, path: 'src/omnibox/matcher.ts' }])

    // Switching conv refreshes snapshot; disabling plugin clears rows; logout purges suggest cache
    await act(async () => { wsStore.actions.openTarget({ kind: 'conversation', conversationId: 2 }) })
    await actType(wsIn, 'gongju'); await waitForCondition(() => hasRow('workspace-file:2:工具清单.md'))
    assert.deepEqual(snapReqs, [1, 2])
    const callsBeforeDisable = actReqs.length
    act(() => wsStore.updateLive((p) => ({ ...p, plugins: p.plugins.map((pl) => pl.id === 'custom:files' ? { ...pl, enabled: false } : pl) })))
    await flushMacrotask()
    assert.deepEqual([hasRow('workspace-file:2:工具清单.md'), actReqs.length], [false, callsBeforeDisable])

    act(() => { wsStore.actions.openTarget({ kind: 'screen', pluginId: 'custom:notes', screenId: 'home' }); wsStore.updateLive((p) => ({ ...p, plugins: p.plugins.map((pl) => pl.id === 'custom:files' ? { ...pl, enabled: true } : pl) })) })
    await actType(wsIn, ''); await flushMacrotask()
    assert.deepEqual([suggestReqs, hasRow('plugin-hit:custom:notes/n1')], [1, true])
    const internal = wsStore as unknown as { patchAuth: (p: { authenticated: boolean }) => void }
    act(() => internal.patchAuth({ authenticated: false })); await flushMacrotask()
    assert.equal(hasRow('plugin-hit:custom:notes/n1'), false)
    act(() => internal.patchAuth({ authenticated: true })); await flushMacrotask()
    assert.equal(suggestReqs, 2)

    // 3. Inline rename (F2/IME/Esc/Alt+R/PATCH), Archive+Undo, closed tab restore, and preview error/unread/revision isolation
    const patches: Array<{ url: string; body: Record<string, unknown> }> = []
    let conv1Fetches = 0
    let liveStore: HelmxExternalStore | null = null
    setFetch(async (input, init) => {
      const url = urlStrOf(input)
      if (url.includes('/api/conversations/') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        patches.push({ url, body })
        const updated = makeConv(2, { title: String(body.title ?? 'Beta thread'), tags: (body.tags as string[]) ?? [] })
        liveStore?.updateLive((p) => ({ ...p, conversations: p.conversations.map((c) => c.id === 2 ? updated : c) }))
        return jsonOk(updated)
      }
      if (url.includes('/api/conversations/1')) {
        conv1Fetches++
        return jsonOk({ conversation: makeConv(1, { title: 'Unread Thread', unread: true }), entries: [{ id: `e-${conv1Fetches}`, kind: 'helmx.input', ts: 1000 * conv1Fetches, data: { text: conv1Fetches === 1 ? 'First message turn' : 'Updated streaming turn' } }] })
      }
      if (url.includes('/api/conversations/2')) return jsonOk({ error: { code: 'not_found', message: 'fail' } }, 404)
      return emptySearch('beta')
    })
    const qaStore = makeTestStore({
      activeModal: { kind: 'command-palette' }, primaryTarget: { kind: 'overview' },
      conversations: [makeConv(1, { title: 'Unread Thread', unread: true, lastEntryId: 10, updatedAt: 1000 }), makeConv(2, { title: 'Beta Thread', unread: false, lastEntryId: 20, updatedAt: 900, tags: [] }), makeConv(3, { title: 'Gamma closed' })],
    })
    liveStore = qaStore
    qaStore.actions.openTarget({ kind: 'conversation', conversationId: 3 })
    qaStore.actions.closeWorkspaceTab('c/3')

    let qaClosed = 0
    await mountModal(qaStore, { onClose: () => { qaClosed++ } })
    assert.ok(hasRow('closed-tab:c/3'))
    const qaIn = getInput()

    // Preview isolation + unread preserved + live revision bump + explicit error on conv 2
    await actType(qaIn, 'Thread')
    assert.equal(selectedId(), 'conv:1')
    await actKey(qaIn, 'p', { code: 'KeyP', altKey: true })
    assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]')?.textContent?.includes('First message turn'))
    assert.equal(patches.length, 0)
    act(() => qaStore.updateLive((p) => ({ ...p, conversations: p.conversations.map((c) => c.id === 1 ? { ...c, lastEntryId: 11, updatedAt: 2000 } : c) })))
    await flushMacrotask()
    assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]')?.textContent?.includes('Updated streaming turn'))
    await actKey(qaIn, 'ArrowDown')
    assert.equal(document.querySelector('[data-testid="omnibox-item-preview"]')?.textContent?.includes('Updated streaming turn'), false)
    await flushMacrotask()
    assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]')?.textContent?.includes('Unable to load preview'))
    await actKey(qaIn, 'Escape')

    // Inline rename F2/IME/Esc + Alt+R submit + Archive + Undo
    unmount()
    qaStore.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    await mountModal(qaStore, { onClose: () => { qaClosed++ } })
    const renIn = getInput()
    await actType(renIn, 'Beta')
    assert.equal(selectedId(), 'conv:2')
    await actKey(renIn, 'F2')
    const rIn = document.querySelector<HTMLInputElement>('.omnibox-rename-form input')!
    await act(async () => { rIn.dispatchEvent(new Event('compositionstart')); rIn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })) })
    assert.ok(document.querySelector('.omnibox-rename-form input'))
    await act(async () => { rIn.dispatchEvent(new Event('compositionend')) })
    await actKey(rIn, 'Escape')
    assert.ok(!document.querySelector('.omnibox-rename-form input') && qaClosed === 0)

    await actKey(renIn, 'r', { code: 'KeyR', altKey: true })
    const rIn2 = document.querySelector<HTMLInputElement>('.omnibox-rename-form input')!
    const form = rIn2.closest('form')!
    const saveTitle = form.querySelector<HTMLButtonElement>('button[type="submit"]')!
    const submit = () => act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    assert.equal(rIn2.getAttribute('aria-label'), 'Rename conversation')
    assert.equal(saveTitle.disabled, true)
    await actType(rIn2, '  Beta Thread  ')
    assert.equal(saveTitle.disabled, true)
    await submit()
    assert.ok(form.isConnected && patches.length === 0)
    await actType(rIn2, 'Beta Renamed')
    assert.equal(saveTitle.disabled, false)
    await submit()
    assert.deepEqual(patches[0]?.body, { title: 'Beta Renamed' })
    assert.match(document.querySelector('.palette-status-notice [role="status"]')?.textContent ?? '', /Conversation renamed/)
    assert.deepEqual(qaStore.getNotices(), [])

    await actKey(renIn, 'p', { code: 'KeyP', altKey: true })
    await actClick([...document.querySelectorAll<HTMLButtonElement>('.omnibox-item-preview-actions button')].find((b) => b.textContent?.trim() === 'Archive'))
    assert.ok((patches[1]?.body.tags as string[]).includes('helmx:archived'))
    assert.match(document.querySelector('.palette-status-notice [role="status"]')?.textContent ?? '', /Conversation #2 archived/)
    assert.deepEqual(qaStore.getNotices(), [])
    const undo = document.querySelector<HTMLButtonElement>('.palette-status-notice button')!
    await act(async () => { renIn.focus() })
    await actKey(renIn, 'Tab')
    assert.ok(document.activeElement === undo)
    assert.equal((await actKey(undo, 'Enter')).defaultPrevented, false)
    await actClick(undo)
    assert.match(document.querySelector('.palette-status-notice [role="status"]')?.textContent ?? '', /Undid archive/)
    assert.equal((patches[2]?.body.tags as string[]).includes('helmx:archived'), false)
    await actClick([...document.querySelectorAll<HTMLButtonElement>('.omnibox-item-preview-actions button')].find((b) => b.textContent?.trim() === 'Archive'))
    assert.ok((patches[3]?.body.tags as string[]).includes('helmx:archived'))
    await act(async () => { unmount() })
    const [pendingUndo] = qaStore.getNotices()
    assert.equal(qaStore.getNotices().length, 1)
    assert.match(pendingUndo?.title ?? '', /Conversation #2 archived/)
    await act(async () => { await pendingUndo?.action?.onAction() })
    assert.equal((patches[4]?.body.tags as string[]).includes('helmx:archived'), false)
  })
})
