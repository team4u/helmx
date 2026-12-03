/**
 * Host Workspace `<TabStrip>` integration tests (`workspace-tabs-model` + `<WorkspaceTabBar>` + `App`):
 * - Canonical stable tab keys & per-tab `sp.*` / draft-env / center-drawer memory (`screen:<pluginId>/<screenId>`);
 * - VS Code-style preview vs pinned rules (anti-tab-explosion, double-click/menu pin, `working`/`blocked` auto-pin,
 *   `completionSeq`/`updatedAt` advancement auto-pin, standby-to-conversation atomic replacement);
 * - Live conversation status dots (`warn` on blocked/pendingAsk, pulsing `ok` on working, inactive `accent` on unread);
 * - `localStorage` persistence under `helmx:workspace-tabs:v1` (pinned existing tabs only, strict schema validation,
 *   corrupt JSON & storage-throw resilience, zero URL-hash leakage of background tabs);
 * - Automatic pruning on conversation deletion (after catalog load) and plugin disable;
 * - Placement inside `<main className="helmx-main-stage">` directly above `.helmx-panes` (preserving 46px split baseline),
 *   SSR `renderToString` safety, close neighbor navigation without deleting conversations, and `en` / `zh-CN` i18n.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, PluginSummary, Profile } from '@helmx/protocol/browser'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions, type HelmxStoreValue, type ResolvedTarget } from '../src/lib/types.js'
import { formatLocationHash } from '../src/lib/url-hash-model.js'
import {
  WORKSPACE_TABS_STORAGE_KEY,
  activateWorkspaceTab,
  closeAllWorkspaceTabs,
  closeOtherWorkspaceTabs,
  closeWorkspaceTab,
  closeWorkspaceTabsToRight,
  commitWorkspaceStandbyTab,
  createEmptyWorkspaceTabsState,
  isPersistableWorkspaceTabKey,
  loadWorkspaceTabs,
  parsePersistedWorkspaceTabs,
  parseWorkspaceTabKeyToTarget,
  pinWorkspaceTab,
  reconcileWorkspaceTabsCatalog,
  recordStandbyTabCommit,
  resetStandbyTabCommit,
  resolveConversationTabStatus,
  resolveWorkspaceTabTarget,
  saveWorkspaceTabs,
  serializeWorkspaceTabs,
  shouldShowWorkspaceTabBar,
  syncWorkspacePrimaryTarget,
  targetToWorkspaceTabKey,
  type WorkspaceTabsCatalog,
} from '../src/shell/workspace-tabs-model.js'
import { flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import { makeTestStore, HelmxExternalStoreContext } from './helpers/store.js'
import { hangingEventStream } from './helpers/sse-stream.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { TooltipProvider } = await import('@helmx/ui')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { App } = await import('../src/App.js')

const e = React.createElement
const originalFetch = globalThis.fetch

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Topic ${id}`,
    profileId: 'assistant',
    tags: [],
    ownedBy: 'human',
    cwd: '/workspace',
    model: 'test/model',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: id * 100,
    updatedAt: id * 100,
    ...overrides,
  }
}

function makePlugin(id: string, overrides: Partial<PluginSummary> = {}): PluginSummary {
  return {
    id,
    name: id,
    version: '1.0.0',
    enabled: true,
    status: 'active',
    hooks: [],
    actions: [],
    tools: [],
    ...overrides,
  }
}

const NOTES_UI: HelmxStoreValue['uiContributions'] = [
  {
    pluginId: 'builtin:notes',
    surface: 'screen',
    spec: {
      id: 'library',
      label: { en: 'Notes Library', 'zh-CN': '笔记库' },
      icon: 'notebook-pen',
      client: { module: 'client.tsx', export: 'NotesScreen' },
    },
  },
]

const DEFAULT_PROFILES: Profile[] = [
  {
    id: 'assistant',
    name: 'Personal Assistant',
    description: '',
    skills: [],
  },
]

function makeCatalog(overrides: Partial<WorkspaceTabsCatalog> = {}): WorkspaceTabsCatalog {
  const locale = overrides.locale ?? 'en'
  return {
    conversations: [makeConv(1), makeConv(2), makeConv(3)],
    conversationsLoaded: true,
    plugins: [makePlugin('builtin:notes')],
    pluginsLoaded: true,
    groupedUi: groupUiContributions(NOTES_UI),
    profiles: DEFAULT_PROFILES,
    locale,
    t: createWebTranslator(locale),
    ...overrides,
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch
  localStorage.removeItem(WORKSPACE_TABS_STORAGE_KEY)
  resetStandbyTabCommit()
}, { timeout: 60_000 })

describe('workspace-tabs-model (pure controller)', () => {
  test('canonical keys collapse screen sp.* params & center drawers while remembering latest target params', { timeout: 60_000 }, () => {
    const catalog = makeCatalog()
    assert.equal(targetToWorkspaceTabKey({ kind: 'conversation', conversationId: 42 }), 'c/42')
    assert.equal(targetToWorkspaceTabKey({ kind: 'agent', profileId: 'assistant', nodeId: 'dev', cwd: '/repo' }), 'agent:assistant')
    assert.equal(targetToWorkspaceTabKey({ kind: 'overview', params: { bucket: 'running' } }), 'overview')
    assert.equal(
      targetToWorkspaceTabKey({
        kind: 'screen',
        pluginId: 'builtin:notes',
        screenId: 'library',
        params: { note: 'todo.md', folder: 'work' },
      }),
      'screen:builtin:notes/library',
    )
    assert.equal(targetToWorkspaceTabKey({ kind: 'plugins', pluginId: 'builtin:notes' }), 'settings:plugins')
    assert.equal(targetToWorkspaceTabKey({ kind: 'models', tab: 'defaults' }), 'settings:models')

    // Navigating multiple notes inside Notes Library stays within ONE tab and remembers latest sp.* params.
    let state = createEmptyWorkspaceTabsState()
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 1 }, catalog)
    state = pinWorkspaceTab(state, 'c/1')

    state = syncWorkspacePrimaryTarget(
      state,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'first.md' } },
      catalog,
    )
    state = pinWorkspaceTab(state, 'screen:builtin:notes/library')
    state = syncWorkspacePrimaryTarget(
      state,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'second.md', folder: 'ideas' } },
      catalog,
    )

    assert.deepEqual(
      state.strip.tabs.map((t) => t.key),
      ['c/1', 'screen:builtin:notes/library'],
      'navigating sp.* params inside Notes Library must not spawn extra workspace tabs',
    )
    assert.equal(state.strip.tabs[1]?.label, 'Notes Library')

    // Switch to c/1, then resolve Notes Library target -> restores exact remembered sp.* params.
    state = activateWorkspaceTab(state, 'c/1', catalog)
    assert.deepEqual(resolveWorkspaceTabTarget(state, 'screen:builtin:notes/library'), {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { note: 'second.md', folder: 'ideas' },
    })

    // Closing Notes Library drops its stale remembered params.
    state = closeWorkspaceTab(state, 'screen:builtin:notes/library', catalog)
    assert.equal(Object.hasOwn(state.targetByKey, 'screen:builtin:notes/library'), false)
    assert.deepEqual(parseWorkspaceTabKeyToTarget('screen:builtin:notes/library'), {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
    })
  })

  test('preview vs pinned anti-tab-explosion: single preview slot replacement and automatic promotions', { timeout: 60_000 }, () => {
    const catalog = makeCatalog({
      conversations: [
        makeConv(1, { status: 'idle', completionSeq: 2, updatedAt: 100 }),
        makeConv(2, { status: 'idle', completionSeq: 1, updatedAt: 200 }),
        makeConv(3, { status: 'working', completionSeq: 1, updatedAt: 300 }),
        makeConv(4, { status: 'idle', pendingAskCount: 1, completionSeq: 1, updatedAt: 400 }),
      ],
    })

    // 1. Clicking through idle targets reuses the single italic preview slot.
    let state = createEmptyWorkspaceTabsState()
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 1 }, catalog)
    assert.deepEqual(state.strip.tabs.map((t) => [t.key, t.preview]), [['c/1', true]])

    state = syncWorkspacePrimaryTarget(state, { kind: 'overview' }, catalog)
    assert.deepEqual(state.strip.tabs.map((t) => [t.key, t.preview]), [['overview', true]])

    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 2 }, catalog)
    assert.deepEqual(state.strip.tabs.map((t) => [t.key, t.preview]), [['c/2', true]])

    // 2. Metadata-only update (e.g. unread cleared, updatedAt unchanged) keeps preview: true.
    const unreadClearedCatalog = makeCatalog({
      conversations: [
        makeConv(1, { status: 'idle', completionSeq: 2, updatedAt: 100 }),
        makeConv(2, { status: 'done', unread: false, completionSeq: 1, updatedAt: 200 }),
        makeConv(3, { status: 'working', completionSeq: 1, updatedAt: 300 }),
        makeConv(4, { status: 'idle', pendingAskCount: 1, completionSeq: 1, updatedAt: 400 }),
      ],
    })
    state = reconcileWorkspaceTabsCatalog(state, unreadClearedCatalog)
    assert.equal(state.strip.tabs[0]?.preview, true, 'non-turn metadata sync must not auto-pin preview tab')

    // 3. Advancing updatedAt / completionSeq while open (user sent a message) promotes c/2 to pinned!
    const sentCatalog = makeCatalog({
      conversations: [
        makeConv(1, { status: 'idle', completionSeq: 2, updatedAt: 100 }),
        makeConv(2, { status: 'done', completionSeq: 2, updatedAt: 250 }),
        makeConv(3, { status: 'working', completionSeq: 1, updatedAt: 300 }),
        makeConv(4, { status: 'idle', pendingAskCount: 1, completionSeq: 1, updatedAt: 400 }),
      ],
    })
    state = reconcileWorkspaceTabsCatalog(state, sentCatalog)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.preview, false, 'turn progress promotes preview -> pinned')

    // 4. Opening working (c/3) or blocked/pendingAsk (c/4) conversations opens directly as pinned.
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 3 }, sentCatalog)
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 4 }, sentCatalog)
    assert.deepEqual(
      state.strip.tabs.map((t) => [t.key, t.preview]),
      [
        ['c/2', false],
        ['c/3', false],
        ['c/4', false],
      ],
    )

    // 5. Standby commit atomically replaces agent:<profileId> in-place with c/<id> and pins it.
    state = syncWorkspacePrimaryTarget(state, { kind: 'agent', profileId: 'assistant' }, sentCatalog)
    assert.deepEqual(
      state.strip.tabs.map((t) => [t.key, t.preview]),
      [
        ['c/2', false],
        ['c/3', false],
        ['c/4', false],
        ['agent:assistant', true],
      ],
    )
    const withCommittedConv = makeCatalog({
      conversations: [
        ...sentCatalog.conversations,
        makeConv(99, { title: 'Fresh Thread', status: 'working', completionSeq: 0, updatedAt: 999 }),
      ],
    })
    state = commitWorkspaceStandbyTab(state, 'assistant', 99, withCommittedConv)
    assert.deepEqual(
      state.strip.tabs.map((t) => [t.key, t.preview, t.label]),
      [
        ['c/2', false, 'Topic 2'],
        ['c/3', false, 'Topic 3'],
        ['c/4', false, 'Topic 4'],
        ['c/99', false, 'Fresh Thread'],
      ],
    )
    assert.equal(state.strip.activeKey, 'c/99')
  })

  test('live conversation status dots: warn on blocked/ask, pulsing ok on working, accent on inactive unread only', { timeout: 60_000 }, () => {
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'blocked', pendingAskCount: 0 }), true),
      { statusTone: 'warn' },
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'working', pendingAskCount: 2 }), true),
      { statusTone: 'warn' },
      'pendingAskCount > 0 takes warn precedence over working',
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'working', pendingAskCount: 0 }), false),
      { statusTone: 'ok', statusPulse: true },
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'done', unread: true }), false),
      { statusTone: 'accent' },
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'done', unread: true }), true),
      {},
      'active tab suppresses unread accent dot immediately',
    )

    // Verify status dot clears cleanly when transitioning from working -> done/read.
    const workingCatalog = makeCatalog({
      conversations: [
        makeConv(1, { status: 'working' }),
        makeConv(2, { status: 'done', unread: true }),
      ],
    })
    let state = createEmptyWorkspaceTabsState()
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 1 }, workingCatalog)
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 2 }, workingCatalog)
    state = pinWorkspaceTab(state, 'c/2')
    // Active is c/2: c/1 is working (ok + pulse), c/2 is active so unread dot is hidden.
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/1')?.statusTone, 'ok')
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/1')?.statusPulse, true)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.statusTone, undefined)

    // Activate c/1 while c/2 is still unread -> c/2 lights up accent dot!
    state = activateWorkspaceTab(state, 'c/1', workingCatalog)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.statusTone, 'accent')

    // Now c/1 finishes working (idle/done, read) -> statusTone and statusPulse clear completely.
    const settledCatalog = makeCatalog({
      conversations: [
        makeConv(1, { status: 'done', unread: false }),
        makeConv(2, { status: 'done', unread: false }),
      ],
    })
    state = reconcileWorkspaceTabsCatalog(state, settledCatalog)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/1')?.statusTone, undefined)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/1')?.statusPulse, undefined)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.statusTone, undefined)
  })

  test('persistence under helmx:workspace-tabs:v1: pinned-only, excludes agent standby, strict schema & error safety', { timeout: 60_000 }, () => {
    assert.equal(isPersistableWorkspaceTabKey('c/1'), true)
    assert.equal(isPersistableWorkspaceTabKey('overview'), true)
    assert.equal(isPersistableWorkspaceTabKey('screen:builtin:notes/library'), true)
    assert.equal(isPersistableWorkspaceTabKey('settings:plugins'), true)
    assert.equal(isPersistableWorkspaceTabKey('agent:assistant'), false)
    assert.equal(isPersistableWorkspaceTabKey('c/0'), false)
    assert.equal(isPersistableWorkspaceTabKey('c/-5'), false)
    assert.equal(isPersistableWorkspaceTabKey('settings:invalid'), false)
    assert.equal(isPersistableWorkspaceTabKey('__proto__'), false)

    const catalog = makeCatalog()
    let state = createEmptyWorkspaceTabsState()
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 1 }, catalog)
    state = pinWorkspaceTab(state, 'c/1')
    state = syncWorkspacePrimaryTarget(
      state,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } },
      catalog,
    )
    state = pinWorkspaceTab(state, 'screen:builtin:notes/library')
    // Add an explicitly pinned standby tab and an unpinned preview overview tab -> NEITHER may persist!
    state = syncWorkspacePrimaryTarget(state, { kind: 'agent', profileId: 'assistant' }, catalog)
    state = pinWorkspaceTab(state, 'agent:assistant')
    state = syncWorkspacePrimaryTarget(state, { kind: 'overview' }, catalog)

    const serialized = serializeWorkspaceTabs(state)
    assert.deepEqual(serialized, {
      version: 1,
      tabs: [
        { key: 'c/1', label: 'Topic 1' },
        { key: 'screen:builtin:notes/library', label: 'Notes Library' },
      ],
      mru: ['screen:builtin:notes/library', 'c/1'],
    })

    // Save & reload before catalog is loaded -> preserves cached labels and pinned flags.
    const memory = new Map<string, string>()
    const mockStorage = {
      getItem: (k: string) => memory.get(k) ?? null,
      setItem: (k: string, v: string) => { memory.set(k, v) },
      removeItem: (k: string) => { memory.delete(k) },
    }
    saveWorkspaceTabs(state, mockStorage)
    const bootCatalog = makeCatalog({
      conversations: [],
      conversationsLoaded: false,
      plugins: [],
      pluginsLoaded: false,
      groupedUi: groupUiContributions([]),
    })
    const reloaded = loadWorkspaceTabs(bootCatalog, mockStorage)
    assert.deepEqual(
      reloaded.strip.tabs.map((t) => [t.key, t.label, t.preview]),
      [
        ['c/1', 'Topic 1', false],
        ['screen:builtin:notes/library', 'Notes Library', false],
      ],
    )

    // Corrupt JSON, wrong version, malicious entries, and throwing storage never throw.
    assert.equal(parsePersistedWorkspaceTabs('{bad json'), null)
    assert.equal(parsePersistedWorkspaceTabs(JSON.stringify({ version: 2, tabs: [] })), null)
    assert.equal(parsePersistedWorkspaceTabs(JSON.stringify(['c/1'])), null)
    const sanitized = parsePersistedWorkspaceTabs(
      JSON.stringify({
        version: 1,
        tabs: [
          { key: 'agent:assistant', label: 'Transient' },
          { key: 'c/0', label: 'Zero' },
          { key: '__proto__', label: 'Proto' },
          { key: 'c/2', label: 'Valid Conv' },
          { key: 'c/2', label: 'Duplicate' },
          { key: 'settings:models', label: 'Models' },
        ],
      }),
    )
    assert.deepEqual(sanitized?.tabs, [
      { key: 'c/2', label: 'Valid Conv' },
      { key: 'settings:models', label: 'Models' },
    ])

    const throwingStorage = {
      getItem: (): string | null => { throw new Error('SecurityError') },
      setItem: (): void => { throw new Error('QuotaExceededError') },
      removeItem: (): void => { throw new Error('SecurityError') },
    }
    assert.doesNotThrow(() => {
      const fallback = loadWorkspaceTabs(catalog, throwingStorage)
      assert.equal(fallback.strip.tabs.length, 0)
      saveWorkspaceTabs(state, throwingStorage)
      saveWorkspaceTabs(createEmptyWorkspaceTabsState(), throwingStorage)
    })
  })

  test('pruning & visibility: guards cold-boot catalogs, prunes deleted convs & disabled plugins, batch close', { timeout: 60_000 }, () => {
    const bootCatalog = makeCatalog({
      conversations: [],
      conversationsLoaded: false,
      plugins: [],
      pluginsLoaded: false,
      groupedUi: groupUiContributions([]),
    })

    let state = createEmptyWorkspaceTabsState()
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 1 }, bootCatalog)
    assert.equal(
      shouldShowWorkspaceTabBar(state, { sidebarCollapsed: false, homeLandingPending: false }),
      false,
      'single unpinned preview tab with expanded sidebar hides tab bar (0px overhead)',
    )
    assert.equal(
      shouldShowWorkspaceTabBar(state, { sidebarCollapsed: true, homeLandingPending: false }),
      true,
      'collapsed sidebar shows tab bar even with 1 preview tab',
    )

    state = pinWorkspaceTab(state, 'c/1')
    assert.equal(
      shouldShowWorkspaceTabBar(state, { sidebarCollapsed: false, homeLandingPending: false }),
      true,
      'pinning a tab makes tab bar visible immediately',
    )
    assert.equal(
      shouldShowWorkspaceTabBar(state, { sidebarCollapsed: true, homeLandingPending: true }),
      false,
      'homeLandingPending suppresses tab bar',
    )

    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 2 }, bootCatalog)
    state = pinWorkspaceTab(state, 'c/2')
    state = syncWorkspacePrimaryTarget(
      state,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' },
      bootCatalog,
    )
    state = pinWorkspaceTab(state, 'screen:builtin:notes/library')
    state = syncWorkspacePrimaryTarget(state, { kind: 'overview' }, bootCatalog)
    state = pinWorkspaceTab(state, 'overview')

    // Cold boot (conversationsLoaded: false, pluginsLoaded: false) must NOT prune anything.
    state = reconcileWorkspaceTabsCatalog(state, bootCatalog)
    assert.equal(state.strip.tabs.length, 4)

    // Authoritative catalog arrives with conv 2 deleted -> c/2 pruned!
    const afterConvDelete = makeCatalog({
      conversations: [makeConv(1)],
      conversationsLoaded: true,
      plugins: [makePlugin('builtin:notes', { enabled: true, status: 'active' })],
      pluginsLoaded: true,
    })
    state = reconcileWorkspaceTabsCatalog(state, afterConvDelete)
    assert.deepEqual(
      state.strip.tabs.map((t) => t.key),
      ['c/1', 'screen:builtin:notes/library', 'overview'],
    )

    // Plugin builtin:notes disabled -> screen:builtin:notes/library pruned immediately!
    const afterPluginDisable = makeCatalog({
      conversations: [makeConv(1)],
      conversationsLoaded: true,
      plugins: [makePlugin('builtin:notes', { enabled: false, status: 'disabled' })],
      pluginsLoaded: true,
      groupedUi: groupUiContributions([]),
    })
    state = reconcileWorkspaceTabsCatalog(state, afterPluginDisable)
    assert.deepEqual(state.strip.tabs.map((t) => t.key), ['c/1', 'overview'])

    // Batch close helpers (closeTabsToRight, closeOtherTabs, closeAllWorkspaceTabs)
    state = syncWorkspacePrimaryTarget(state, { kind: 'profiles' }, afterPluginDisable)
    state = pinWorkspaceTab(state, 'settings:profiles')
    assert.deepEqual(state.strip.tabs.map((t) => t.key), ['c/1', 'overview', 'settings:profiles'])

    const closedRight = closeWorkspaceTabsToRight(state, 'overview', afterPluginDisable)
    assert.deepEqual(closedRight.strip.tabs.map((t) => t.key), ['c/1', 'overview'])
    assert.equal(closedRight.strip.activeKey, 'overview')

    const closedOthers = closeOtherWorkspaceTabs(state, 'c/1', afterPluginDisable)
    assert.deepEqual(closedOthers.strip.tabs.map((t) => t.key), ['c/1'])
    assert.equal(closedOthers.strip.activeKey, 'c/1')

    const closedAll = closeAllWorkspaceTabs(state, afterPluginDisable)
    assert.equal(closedAll.strip.tabs.length, 0)
  })
})

describe('<WorkspaceTabBar /> & App Stage Integration', () => {
  test('SSR renderToString safety in both single-preview hidden and multi-tab visible states', { timeout: 60_000 }, () => {
    const singleStore = makeTestStore({
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1)],
      sidebarCollapsed: false,
    })
    const hiddenHtml = renderToString(
      e(HelmxExternalStoreContext.Provider, { value: singleStore }, e(WorkspaceTabBar)),
    )
    assert.equal(hiddenHtml, '')

    const collapsedStore = makeTestStore({
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'SSR Active Topic' })],
      sidebarCollapsed: true,
    })
    const visibleHtml = renderToString(
      e(HelmxExternalStoreContext.Provider, { value: collapsedStore }, e(WorkspaceTabBar)),
    )
    assert.match(visibleHtml, /workspace-tab-bar/)
    assert.match(visibleHtml, /role="tablist"/)
    assert.match(visibleHtml, /SSR Active Topic/)
  })

  test('DOM interactions: double-click pin, sp.* param restore, close neighbor nav (never deletes conv), i18n, and pruning', { timeout: 60_000 }, async () => {
    const deleteCalls: number[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if ((init?.method ?? 'GET') === 'DELETE' && url.startsWith('/api/conversations/')) {
        deleteCalls.push(Number(url.split('/').pop()))
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const conv1 = makeConv(1, { title: 'Alpha Session' })
    const conv2 = makeConv(2, { title: 'Beta Session', unread: true, status: 'done' })
    const conv3 = makeConv(3, { title: 'Gamma Running', status: 'working' })

    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [conv1, conv2, conv3],
      plugins: [makePlugin('builtin:notes')],
      uiContributions: NOTES_UI,
      profiles: DEFAULT_PROFILES,
      sidebarCollapsed: false,
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(
          e(
            TooltipProvider,
            null,
            e(HelmxExternalStoreContext.Provider, { value: store }, e(WorkspaceTabBar)),
          ),
        )
      })

      // 1. Cold boot with 1 idle preview tab and expanded sidebar -> hidden.
      assert.ok(host.querySelector('.workspace-tab-bar') === null)

      // 2. Collapse sidebar -> bar appears with 1 preview tab; double-click pins it!
      await act(async () => {
        store.actions.setSidebarCollapsed(true)
      })
      const firstTabItem = host.querySelector<HTMLElement>('[data-tab-key="c/1"]')
      assert.ok(firstTabItem !== null)
      assert.equal(firstTabItem.getAttribute('data-preview'), 'true')

      const firstTrigger = firstTabItem.querySelector<HTMLButtonElement>('[role="tab"]')!
      await act(async () => {
        firstTrigger.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      assert.equal(firstTabItem.getAttribute('data-preview'), null, 'double-click pins preview tab')

      // Re-expanding sidebar keeps bar visible because c/1 is now pinned!
      await act(async () => {
        store.actions.setSidebarCollapsed(false)
      })
      assert.ok(host.querySelector('.workspace-tab-bar') !== null)

      // 3. Navigate to Notes Library with sp.note=one.md, pin it, update to sp.note=two.md -> stays 1 tab!
      await act(async () => {
        store.actions.openTarget({
          kind: 'screen',
          pluginId: 'builtin:notes',
          screenId: 'library',
          params: { note: 'one.md' },
        })
      })
      const notesItem = host.querySelector<HTMLElement>('[data-tab-key="screen:builtin:notes/library"]')
      assert.ok(notesItem !== null)
      await act(async () => {
        notesItem.querySelector<HTMLButtonElement>('[role="tab"]')!.dispatchEvent(
          new MouseEvent('dblclick', { bubbles: true }),
        )
      })
      await act(async () => {
        store.actions.setScreenParams({ note: 'two.md', folder: 'work' })
      })
      assert.equal(
        host.querySelectorAll('[role="tab"]').length,
        2,
        'in-screen sp.* updates keep a single Notes Library workspace tab',
      )

      // URL hash never serializes background tab c/1!
      const formattedHash = formatLocationHash(store.getLocationState())
      assert.equal(formattedHash, '#/views/builtin:notes/library?sp.folder=work&sp.note=two.md')
      assert.equal(formattedHash.includes('c/1'), false)

      // 4. Open conv2 (unread) as preview -> switch back to c/1 -> conv2 shows accent dot; Notes click restores sp.*!
      await act(async () => {
        store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
      })
      assert.equal(host.querySelectorAll('[role="tab"]').length, 3)
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[role="tab"][data-tab-key="c/1"]')!.click()
      })
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
      assert.ok(
        host.querySelector('[data-tab-key="c/2"] .helmx-tab-strip-status-accent') !== null,
        'inactive unread conversation tab renders accent status dot',
      )

      await act(async () => {
        host.querySelector<HTMLButtonElement>('[role="tab"][data-tab-key="screen:builtin:notes/library"]')!.click()
      })
      assert.deepEqual(
        store.getPrimaryTarget(),
        {
          kind: 'screen',
          pluginId: 'builtin:notes',
          screenId: 'library',
          params: { folder: 'work', note: 'two.md' },
        },
        'clicking Notes Library tab restores its last sp.* params',
      )

      // 5. Bilingual en -> zh-CN switch updates screen label, close aria-label, and context menu copy in place!
      await act(async () => {
        store.setLocale('zh-CN')
      })
      assert.equal(
        host.querySelector('[data-tab-key="screen:builtin:notes/library"] .helmx-tab-strip-label')?.textContent,
        '笔记库',
      )
      assert.equal(
        host.querySelector('.workspace-tab-bar [role="tablist"]')?.getAttribute('aria-label'),
        '已打开的工作区标签页',
      )
      const c2Item = host.querySelector<HTMLElement>('[data-tab-key="c/2"]')!
      await act(async () => {
        c2Item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 20 }))
      })
      await flushMicrotasks()
      const menuText = document.body.textContent ?? ''
      assert.ok(menuText.includes('固定标签页'), 'zh-CN context menu renders 固定标签页')
      assert.ok(menuText.includes('关闭其他标签页'), 'zh-CN context menu renders 关闭其他标签页')
      assert.ok(menuText.includes('关闭右侧标签页'), 'zh-CN context menu renders 关闭右侧标签页')
      assert.ok(menuText.includes('全部关闭'), 'zh-CN context menu renders 全部关闭')

      await act(async () => {
        store.setLocale('en')
      })

      // 6. Standby -> conversation commit in DOM replaces agent:assistant in-place with pinned c/99!
      await act(async () => {
        store.actions.openTarget({ kind: 'agent', profileId: 'assistant' })
      })
      assert.ok(host.querySelector('[data-tab-key="agent:assistant"]') !== null)
      const conv99 = makeConv(99, { title: 'Committed Topic', status: 'working' })
      await act(async () => {
        store.updateLive((s) => ({ ...s, conversations: [...s.conversations, conv99] }))
        recordStandbyTabCommit('assistant', 99)
        store.actions.openTarget({ kind: 'conversation', conversationId: 99 }, { history: 'replace' })
      })
      assert.ok(host.querySelector('[data-tab-key="agent:assistant"]') === null, 'standby tab replaced')
      const committedEl = host.querySelector<HTMLElement>('[data-tab-key="c/99"]')
      assert.ok(committedEl !== null, 'committed conversation tab c/99 mounted')
      assert.equal(committedEl.getAttribute('data-preview'), null, 'committed conversation tab is pinned')
      assert.ok(committedEl.querySelector('.helmx-tab-strip-status-ok.is-pulsing') !== null)

      // 7. Closing active tab c/99 navigates to neighbor and NEVER deletes conversation 99!
      const closeBtn99 = committedEl.querySelector<HTMLButtonElement>('.helmx-tab-strip-close')!
      await act(async () => {
        closeBtn99.click()
      })
      assert.ok(host.querySelector('[data-tab-key="c/99"]') === null)
      assert.deepEqual(deleteCalls, [], 'closing a tab must NEVER call conversation delete API')
      assert.ok(store.getConversations().some((c) => c.id === 99), 'conversation 99 remains in store')
      assert.deepEqual(store.getPrimaryTarget(), {
        kind: 'screen',
        pluginId: 'builtin:notes',
        screenId: 'library',
        params: { folder: 'work', note: 'two.md' },
      })

      // 8. Disabling builtin:notes prunes its active tab and falls back cleanly to surviving neighbor c/1!
      await act(async () => {
        store.updateLive((s) => ({
          ...s,
          plugins: [makePlugin('builtin:notes', { enabled: false, status: 'disabled' })],
          uiContributions: [],
        }))
      })
      assert.ok(host.querySelector('[data-tab-key="screen:builtin:notes/library"]') === null)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('App.tsx placement: mounts <WorkspaceTabBar /> inside main.helmx-main-stage directly ABOVE .helmx-panes.has-right', { timeout: 60_000 }, async () => {
    const origMatchMedia = window.matchMedia
    window.matchMedia = ((query: string): MediaQueryList => {
      const matches = query.includes('min-width: 1024px')
      return {
        matches,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }
    }) as typeof window.matchMedia

    const convs = [
      makeConv(1, { title: 'Primary Working', status: 'working' }),
      makeConv(2, { title: 'Second Conv', status: 'idle' }),
    ]
    const encoder = new TextEncoder()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path === '/api/auth/status') {
        return new Response(JSON.stringify({ configured: true, authenticated: true }), { status: 200 })
      }
      if (path === '/api/events') {
        return new Response(
          hangingEventStream(
            (send) => {
              send(
                encoder.encode(
                  `event: snapshot\ndata: ${JSON.stringify({
                    bootId: 'tabs-boot',
                    seq: 1,
                    conversations: convs,
                    pendingAsks: [],
                    plugins: [],
                    ui: [],
                  })}\n\n`,
                ),
              )
            },
            { signal: init?.signal },
          ),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      const detailMatch = /^\/api\/conversations\/(\d+)/.exec(path)
      if (detailMatch && !path.endsWith('/artifacts')) {
        const id = Number(detailMatch[1])
        const found = convs.find((c) => c.id === id) ?? makeConv(id)
        return new Response(JSON.stringify({ ...found, entries: [] }), { status: 200 })
      }
      if (path === '/api/profiles') {
        return new Response(JSON.stringify(DEFAULT_PROFILES), { status: 200 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }) as typeof fetch

    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(e(HelmxStoreProvider, null, e(App)))
      })
      await waitForCondition(
        () =>
          host.querySelector('main.helmx-main-stage > .workspace-tab-bar') !== null &&
          host.querySelector('.helmx-panes.has-right > .helmx-right-pane') !== null,
      )

      const mainStage = host.querySelector<HTMLElement>('main.helmx-main-stage')!
      const tabBar = mainStage.querySelector<HTMLElement>(':scope > .workspace-tab-bar')!
      const panes = mainStage.querySelector<HTMLElement>(':scope > .helmx-panes.has-right')!
      const primaryPane = panes.querySelector<HTMLElement>(':scope > .helmx-primary-pane')!
      const rightPane = panes.querySelector<HTMLElement>(':scope > .helmx-right-pane')!

      assert.ok(tabBar.nextElementSibling === panes, 'WorkspaceTabBar sits immediately above .helmx-panes')
      assert.ok(primaryPane.querySelector('.workspace-tab-bar') === null, 'WorkspaceTabBar must NOT mount inside .helmx-primary-pane')
      assert.ok(rightPane.querySelector('.workspace-tab-bar') === null, 'WorkspaceTabBar must NOT mount inside .helmx-right-pane')
      assert.ok(primaryPane.querySelector('.pane-topbar') !== null, 'primary pane retains its 46px .pane-topbar')
      assert.ok(rightPane.querySelector('[data-right-stage-tabstrip] .right-stage-tab-bar') !== null, 'right pane renders aligned right-stage tab bar header')
    } finally {
      window.matchMedia = origMatchMedia
      window.history.replaceState(null, '', '#/')
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })
})
