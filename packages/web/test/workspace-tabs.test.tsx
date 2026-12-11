/**
 * Host Workspace `<TabStrip>` integration tests (`workspace-tabs-model` + `<WorkspaceTabBar>` + `App`):
 * - Canonical stable tab keys & per-tab `sp.*` / draft-env / center-drawer memory (`screen:<pluginId>/<screenId>`);
 * - VS Code-style preview vs pinned rules (anti-tab-explosion, double-click/menu pin, `working`/`blocked` auto-pin,
 *   `completionSeq`/`updatedAt` advancement auto-pin, standby-to-conversation atomic replacement);
 * - Live conversation status lights (`failed` on error, `blocked` on blocked/pendingAsk, `working` on working, `background` hollow ring on background/compacting, inactive `done` on unread);
 * - Dual-tier persistence via `UiStateStore` (`workspace-scene-model.ts`: `sessionStorage` exact scene +
 *   `localStorage` pinned-only durable baseline, strict schema validation, corrupt JSON & storage-throw resilience);
 * - Automatic pruning on conversation deletion (after catalog load) and plugin disable;
 * - Guard-evaluated batch close (`closeWorkspaceTabSet`: fixed protection, neighbor / `fallbackActiveKey`
 *   activation, `recentlyClosed` LIFO push with companion right stage) and store close-guard veto semantics;
 * - Placement directly inside `main.helmx-main-stage` above `.helmx-panes` (spanning primary & right stage),
 *   SSR `renderToString` safety, close neighbor navigation without deleting conversations, and `en` / `zh-CN` i18n.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, PluginSummary, Profile } from '@helmx/protocol/browser'
import { buildRightStageTabStripItems, resolveRightFrameIcon } from '../src/conversation/right-stage-view-model.js'
import { clearComposerDirty, setComposerDirty } from '../src/conversation/composer-dirty.js'
import { resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } from '../src/conversation/standby-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { rightStageFrameKey, type RememberedTabRightStage } from '../src/lib/right-stage-model.js'
import { groupUiContributions, type HelmxStoreValue, type ResolvedTarget } from '../src/lib/types.js'
import type { ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'
import type { OmniboxDomainBuildContext } from '../src/omnibox/domain-module.js'
import { collectOmniboxDomainCatalog } from '../src/omnibox/domain-registry.js'
import { resolveOmniboxSurfaceContext } from '../src/omnibox/surface-protocol.js'
import {
  MAX_RECENTLY_CLOSED_WORKSPACE_TABS,
  activateWorkspaceTab,
  applyWorkspaceTabDynamicMeta,
  buildWorkspaceTabItem,
  closeWorkspaceTabSet,
  createEmptyWorkspaceTabsState,
  isAutoReplaceableNavTarget,
  isPersistableWorkspaceTabKey,
  parseScreenTabKey,
  parseWorkspaceTabKeyToTarget,
  pinWorkspaceTab,
  reconcileWorkspaceTabsCatalog,
  rekeyPreCatalogScreenTabs,
  reopenClosedWorkspaceTab,
  reopenLastClosedWorkspaceTab,
  reorderWorkspaceTab,
  collectMissingWorkspaceTabStatusDocs,
  replaceWorkspaceTab,
  resolveBackgroundTabsStatusLight,
  resolveConversationTabStatus,
  resolvePrimaryNewTopicProfileId,
  resolveWorkspaceTabTarget,
  screenBaseKey,
  seedSinglePreviewWorkspaceTab,
  shouldShowWorkspaceTabBar,
  syncWorkspacePrimaryTarget,
  targetToWorkspaceTabKey,
  type WorkspaceTabsCatalog,
  type WorkspaceTabsControllerState,
} from '../src/shell/workspace-tabs-model.js'
import { resolveSidebarTabTarget } from '../src/shell/sidebar-model.js'
import { isApplePlatform } from '../src/shell/shortcuts-model.js'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import {
  WORKSPACE_SCENE_ADDRESS,
  hydrateWorkspaceTabsFromScene,
  loadWorkspaceScene,
  parseWorkspaceSceneSnapshot,
  saveWorkspaceScene,
  serializeWorkspaceSceneSnapshot,
} from '../src/lib/workspace-scene-model.js'
import { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { emptyLiveState } from '../src/lib/live-state.js'
import { UiStateStore, type ScreenTabMetaUpdate, type StatusLightTone } from '@helmx/ui'
import { flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import {
  clearWindowUiStateStorage,
  createMemoryUiStateStorage,
  makeTestStore,
  HelmxExternalStoreContext,
} from './helpers/store.js'
import { hangingEventStream } from './helpers/sse-stream.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { TooltipProvider } = await import('@helmx/ui')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { ScreenSidebarSlotProvider } = await import('../src/shell/ScreenSidebarSlotProvider.js')
import { formatLocationHash, parseLocationHash } from '../src/lib/url-hash-model.js'
import { HostStoreProviders } from './helpers/host-store.js'
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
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
  clearWindowUiStateStorage()
  resetStandbyDrafts()
})

describe('workspace-tabs-model (pure controller)', () => {
  test('canonical keys collapse screen sp.* params & center drawers while remembering latest target params', () => {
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
    state = closeWorkspaceTabSet(state, new Set(['screen:builtin:notes/library']), catalog)
    assert.equal(Object.hasOwn(state.targetByKey, 'screen:builtin:notes/library'), false)
    assert.deepEqual(parseWorkspaceTabKeyToTarget('screen:builtin:notes/library'), {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
    })
  })

  test('preview vs pinned object-aware defaults, family-scoped preview replacement, and automatic promotions', () => {
    const catalog = makeCatalog({
      conversations: [
        makeConv(1, { status: 'idle', completionSeq: 2, updatedAt: 100 }),
        makeConv(2, { status: 'idle', completionSeq: 1, updatedAt: 200 }),
        makeConv(3, { status: 'working', completionSeq: 1, updatedAt: 300 }),
        makeConv(4, { status: 'idle', pendingAskCount: 1, completionSeq: 1, updatedAt: 400 }),
      ],
    })

    // 1. Default opening of working targets opens as pinned directly, while settings centers stay in family-scoped preview.
    let state = createEmptyWorkspaceTabsState()
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 1 }, catalog)
    assert.deepEqual(state.strip.tabs.map((t) => [t.key, t.preview]), [['c/1', false]])

    state = syncWorkspacePrimaryTarget(state, { kind: 'profiles' }, catalog)
    state = syncWorkspacePrimaryTarget(state, { kind: 'models' }, catalog)
    assert.deepEqual(
      state.strip.tabs.map((t) => [t.key, t.preview]),
      [
        ['c/1', false],
        ['settings:models', true],
      ],
      'settings centers replace in-place within the settings family without disturbing working tabs',
    )

    // 2. Explicit preview mode (e.g. Alt+Up/Down keyboard browsing) reuses a single working preview slot without disturbing settings preview.
    state = syncWorkspacePrimaryTarget(state, { kind: 'overview' }, catalog, { mode: 'preview' })
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 2 }, catalog, { mode: 'preview' })
    assert.deepEqual(
      state.strip.tabs.map((t) => [t.key, t.preview]),
      [
        ['c/1', false],
        ['settings:models', true],
        ['c/2', true],
      ],
    )

    // 3. Metadata-only update (e.g. unread cleared, updatedAt unchanged) keeps explicit preview: true.
    const unreadClearedCatalog = makeCatalog({
      conversations: [
        makeConv(1, { status: 'idle', completionSeq: 2, updatedAt: 100 }),
        makeConv(2, { status: 'done', unread: false, completionSeq: 1, updatedAt: 200 }),
        makeConv(3, { status: 'working', completionSeq: 1, updatedAt: 300 }),
        makeConv(4, { status: 'idle', pendingAskCount: 1, completionSeq: 1, updatedAt: 400 }),
      ],
    })
    state = reconcileWorkspaceTabsCatalog(state, unreadClearedCatalog)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.preview, true, 'non-turn metadata sync must not auto-pin preview tab')

    // 4. Advancing updatedAt / completionSeq while open (user sent a message) promotes preview c/2 -> pinned!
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

    // 5. Even with explicit mode: 'preview', working (c/3) or blocked/pendingAsk (c/4) conversations auto-pin.
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 3 }, sentCatalog, { mode: 'preview' })
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 4 }, sentCatalog, { mode: 'preview' })
    assert.deepEqual(
      state.strip.tabs.map((t) => [t.key, t.preview]),
      [
        ['c/1', false],
        ['settings:models', true],
        ['c/2', false],
        ['c/3', false],
        ['c/4', false],
      ],
    )

    // 6. Standby commit atomically replaces agent:<profileId> in-place with c/<id> and pins it.
    state = syncWorkspacePrimaryTarget(state, { kind: 'agent', profileId: 'assistant' }, sentCatalog)
    assert.deepEqual(
      state.strip.tabs.map((t) => [t.key, t.preview]),
      [
        ['c/1', false],
        ['settings:models', true],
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
    state = replaceWorkspaceTab(state, 'agent:assistant', { kind: 'conversation', conversationId: 99 }, withCommittedConv, {
      mode: 'pinned',
    })
    assert.deepEqual(
      state.strip.tabs.map((t) => [t.key, t.preview, t.label]),
      [
        ['c/1', false, 'Topic 1'],
        ['settings:models', true, 'Models & credentials'],
        ['c/2', false, 'Topic 2'],
        ['c/3', false, 'Topic 3'],
        ['c/4', false, 'Topic 4'],
        ['c/99', false, 'Fresh Thread'],
      ],
    )
    assert.equal(state.strip.activeKey, 'c/99')
  })

  test('live conversation status lights: failed on error, blocked on blocked/ask, working on working, background hollow ring on background/compacting, done on inactive unread only', () => {
    const enT = createWebTranslator('en')
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'error', pendingAskCount: 2, unread: true }), true),
      { statusTone: 'failed' },
      'error takes precedence over pendingAskCount/blocked/working/unread',
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'blocked', pendingAskCount: 0 }), true),
      { statusTone: 'blocked' },
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'working', pendingAskCount: 2 }), true),
      { statusTone: 'blocked' },
      'pendingAskCount > 0 takes blocked precedence over working',
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'working', pendingAskCount: 0 }), false),
      { statusTone: 'working' },
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'done', unread: true }), false),
      { statusTone: 'done' },
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'done', unread: true }), true),
      {},
      'active tab suppresses unread done dot immediately',
    )

    const bgIndex: ConversationBackgroundIndex = new Map([
      [1, { active: true, summary: '2 running' }],
      [12, { active: true, summary: '1 running' }],
    ])
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'idle' }), false, bgIndex, undefined, enT),
      { statusTone: 'background', statusLabel: 'Idle · background task: 2 running' },
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'done', unread: true }), false, bgIndex, undefined, enT),
      { statusTone: 'background', statusLabel: 'Completed · background task: 2 running' },
      'background hollow ring overrides unread green dot',
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'idle' }), true, bgIndex, undefined, enT),
      { statusTone: 'background', statusLabel: 'Idle · background task: 2 running' },
      'active tab preserves background hollow ring',
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'working', doing: 'Coding' }), false, bgIndex, undefined, enT),
      { statusTone: 'working', statusLabel: 'Running: Coding' },
      'working status remains exclusive even with background activity',
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'blocked' }), false, bgIndex, undefined, enT),
      { statusTone: 'blocked', statusLabel: 'Awaiting confirmation' },
    )
    assert.deepEqual(
      resolveConversationTabStatus(makeConv(1, { status: 'error', lastError: 'boom' }), false, bgIndex, undefined, enT),
      { statusTone: 'failed', statusLabel: 'Error: boom' },
    )
    assert.deepEqual(
      resolveConversationTabStatus(
        makeConv(2, { status: 'idle', contextUsage: { tokens: 1000, compacting: true } }),
        true,
        undefined,
        undefined,
        enT,
      ),
      { statusTone: 'background', statusLabel: 'Idle · background task: Compacting context' },
    )
    const treeConvs = [
      makeConv(10, { status: 'idle' }),
      makeConv(12, { parentConversationId: 10, status: 'idle' }),
    ]
    assert.deepEqual(
      resolveConversationTabStatus(treeConvs[0], false, bgIndex, treeConvs, enT),
      { statusTone: 'background', statusLabel: 'Idle · background task: 1 running' },
      'descendant background activity surfaces onto parent conversation tab',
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
    // Active is c/2: c/1 is working, c/2 is active so unread dot is hidden.
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/1')?.statusTone, 'working')
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.statusTone, undefined)

    // Activate c/1 while c/2 is still unread -> c/2 lights up done (green) dot!
    state = activateWorkspaceTab(state, 'c/1', workingCatalog)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.statusTone, 'done')

    // Right-stage conversation tabs mirror the exact same status semantics (including background hollow ring)
    const rightItems = buildRightStageTabStripItems({
      rightStage: {
        tabs: [
          { kind: 'conversation', conversationId: 1 },
          { kind: 'conversation', conversationId: 2 },
          { kind: 'conversation', conversationId: 3 },
        ],
        activeKey: 'c:2',
        mru: ['c:2', 'c:1', 'c:3'],
      },
      conversations: [
        makeConv(1, { status: 'working' }),
        makeConv(2, { status: 'done', unread: true }),
        makeConv(3, { status: 'idle' }),
      ],
      background: new Map([[3, { active: true, summary: '1 running' }]]),
      primaryConversationId: 99,
      groupedUi: groupUiContributions([]),
      locale: 'en',
      t: enT,
    })
    assert.equal(rightItems.find((i) => i.key === 'c:1')?.statusTone, 'working')
    assert.equal(rightItems.find((i) => i.key === 'c:2')?.statusTone, undefined)
    assert.equal(rightItems.find((i) => i.key === 'c:3')?.statusTone, 'background')
    assert.equal(rightItems.find((i) => i.key === 'c:3')?.statusLabel, 'Idle · background task: 1 running')

    // Now c/1 finishes working (idle/done, read) -> statusTone and statusLabel clear completely.
    const settledCatalog = makeCatalog({
      conversations: [
        makeConv(1, { status: 'done', unread: false }),
        makeConv(2, { status: 'done', unread: false }),
      ],
    })
    state = reconcileWorkspaceTabsCatalog(state, settledCatalog)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/1')?.statusTone, undefined)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/1')?.statusLabel, undefined)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.statusTone, undefined)
  })

  test('persistence via WorkspaceScene + UiStateStore: durable local baseline pinned-only, excludes agent standby, strict schema & error safety', () => {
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
    // Add an explicitly pinned standby tab and an unpinned preview overview tab -> NEITHER persists to durable local baseline!
    state = syncWorkspacePrimaryTarget(state, { kind: 'agent', profileId: 'assistant' }, catalog)
    state = pinWorkspaceTab(state, 'agent:assistant')
    state = syncWorkspacePrimaryTarget(state, { kind: 'overview' }, catalog, { mode: 'preview' })

    const localSerialized = serializeWorkspaceSceneSnapshot(
      {
        workspaceTabs: state,
        tabRightMemory: new Map(),
      },
      'local',
    )
    assert.deepEqual(localSerialized, {
      version: 1,
      activeKey: 'screen:builtin:notes/library',
      tabs: [
        { key: 'c/1', label: 'Topic 1', targetToken: 'c/1' },
        {
          key: 'screen:builtin:notes/library',
          label: 'Notes Library',
          targetToken: 'views/builtin:notes/library?sp.note=a.md',
        },
      ],
      mru: ['screen:builtin:notes/library', 'c/1'],
      recentlyClosed: [],
    })

    // Save & cold-reload from localStorage before catalog is loaded -> preserves cached labels, sp.* params, and pinned flags.
    const sessionMem = createMemoryUiStateStorage()
    const localMem = createMemoryUiStateStorage()
    const uiStateA = new UiStateStore({
      sessionStorage: sessionMem,
      localStorage: localMem,
      autoBindUnload: false,
    })
    saveWorkspaceScene(uiStateA, {
      workspaceTabs: state,
      tabRightMemory: new Map(),
    })
    const bootCatalog = makeCatalog({
      conversations: [],
      conversationsLoaded: false,
      plugins: [],
      pluginsLoaded: false,
      groupedUi: groupUiContributions([]),
    })
    // Cold new browser tab (fresh sessionStorage, shared localStorage) falls back to durable baseline
    const uiStateCold = new UiStateStore({
      sessionStorage: createMemoryUiStateStorage(),
      localStorage: localMem,
      autoBindUnload: false,
    })
    const reloaded = hydrateWorkspaceTabsFromScene(loadWorkspaceScene(uiStateCold), bootCatalog)
    assert.deepEqual(
      reloaded.strip.tabs.map((t) => [t.key, t.label, t.preview]),
      [
        ['c/1', 'Topic 1', false],
        ['screen:builtin:notes/library', 'Notes Library', false],
      ],
    )
    assert.deepEqual(resolveWorkspaceTabTarget(reloaded, 'screen:builtin:notes/library'), {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { note: 'a.md' },
    })

    // Corrupt payloads, wrong version, malicious entries, and throwing storage never throw.
    assert.equal(parseWorkspaceSceneSnapshot(null), undefined)
    assert.equal(parseWorkspaceSceneSnapshot({ version: 2, tabs: [] }), undefined)
    assert.equal(parseWorkspaceSceneSnapshot(['c/1']), undefined)
    const sanitized = parseWorkspaceSceneSnapshot({
      version: 1,
      tabs: [
        { key: 'c/0', label: 'Zero', targetToken: 'c/0' },
        { key: '__proto__', label: 'Proto', targetToken: '__proto__' },
        { key: 'c/2', label: 'Mismatched', targetToken: 'c/3' },
        { key: 'c/2', label: 'Valid Conv', targetToken: 'c/2' },
        { key: 'c/2', label: 'Duplicate', targetToken: 'c/2' },
        { key: 'settings:models', label: 'Models', targetToken: 'settings/models/defaults' },
      ],
    })
    assert.deepEqual(sanitized?.tabs, [
      { key: 'c/2', label: 'Valid Conv', targetToken: 'c/2' },
      { key: 'settings:models', label: 'Models', targetToken: 'settings/models/defaults' },
    ])

    const throwingStorage = {
      getItem: (): string | null => { throw new Error('SecurityError') },
      setItem: (): void => { throw new Error('QuotaExceededError') },
      removeItem: (): void => { throw new Error('SecurityError') },
    }
    const throwingUiState = new UiStateStore({
      sessionStorage: throwingStorage,
      localStorage: throwingStorage,
      autoBindUnload: false,
    })
    assert.doesNotThrow(() => {
      assert.equal(loadWorkspaceScene(throwingUiState), undefined)
      saveWorkspaceScene(throwingUiState, {
        workspaceTabs: state,
        tabRightMemory: new Map(),
      })
    })
    uiStateA.dispose()
    uiStateCold.dispose()
    throwingUiState.dispose()
  })

  test('pruning & visibility: guards cold-boot catalogs, prunes deleted convs & disabled plugins, batch close, sole standby fixed', () => {
    const bootCatalog = makeCatalog({
      conversations: [],
      conversationsLoaded: false,
      plugins: [],
      pluginsLoaded: false,
      groupedUi: groupUiContributions([]),
    })

    let state = createEmptyWorkspaceTabsState()
    assert.equal(
      shouldShowWorkspaceTabBar(state, { isMobileViewport: false, homeLandingPending: false }),
      false,
      'empty tab strip stays hidden on desktop',
    )

    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 1 }, bootCatalog)
    assert.equal(
      shouldShowWorkspaceTabBar(state, { isMobileViewport: false, homeLandingPending: false }),
      true,
      'desktop always shows tab bar even for 1 unpinned preview tab',
    )
    assert.equal(
      shouldShowWorkspaceTabBar(state, { isMobileViewport: true, homeLandingPending: false }),
      false,
      'mobile hides tab bar with only 1 tab',
    )

    state = pinWorkspaceTab(state, 'c/1')
    assert.equal(
      shouldShowWorkspaceTabBar(state, { isMobileViewport: true, homeLandingPending: false }),
      false,
      'mobile keeps tab bar hidden with 1 pinned tab until 2+ tabs exist',
    )
    assert.equal(
      shouldShowWorkspaceTabBar(state, { isMobileViewport: false, homeLandingPending: true }),
      false,
      'homeLandingPending suppresses tab bar on desktop',
    )
    assert.equal(
      shouldShowWorkspaceTabBar(state, { isMobileViewport: false, homeLandingPending: false, rightMaximized: true }),
      false,
      'desktop rightMaximized hides workspace tab bar',
    )

    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 2 }, bootCatalog)
    assert.equal(
      shouldShowWorkspaceTabBar(state, { isMobileViewport: true, homeLandingPending: false }),
      false,
      'mobile always hides workspace tab bar even when 2+ tabs exist',
    )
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

    // Guard-approved batch close with the candidate sets the store hands to closeWorkspaceTabSet:
    // closeTabsToRight(pivot) / closeOtherTabs(keep) pass fallbackActiveKey, closeAllTabs passes every non-fixed key.
    state = syncWorkspacePrimaryTarget(state, { kind: 'profiles' }, afterPluginDisable)
    state = pinWorkspaceTab(state, 'settings:profiles')
    assert.deepEqual(state.strip.tabs.map((t) => t.key), ['c/1', 'overview', 'settings:profiles'])

    const closedRight = closeWorkspaceTabSet(state, new Set(['settings:profiles']), afterPluginDisable, undefined, undefined, 'overview')
    assert.deepEqual(closedRight.strip.tabs.map((t) => t.key), ['c/1', 'overview'])
    assert.equal(closedRight.strip.activeKey, 'overview')

    const closedOthers = closeWorkspaceTabSet(
      state,
      new Set(['overview', 'settings:profiles']),
      afterPluginDisable,
      undefined,
      undefined,
      'c/1',
    )
    assert.deepEqual(closedOthers.strip.tabs.map((t) => t.key), ['c/1'])
    assert.equal(closedOthers.strip.activeKey, 'c/1')
    assert.equal(closedOthers.strip.tabs[0]!.fixed, false, 'sole non-standby tab remains closable')

    const closedAll = closeWorkspaceTabSet(state, new Set(['c/1', 'overview', 'settings:profiles']), afterPluginDisable)
    assert.equal(closedAll.strip.tabs.length, 0)

    // Sole standby tab invariant: fixed: true & preview: false when alone; fixed: false once 2+ tabs exist.
    let standbyOnly = syncWorkspacePrimaryTarget(
      createEmptyWorkspaceTabsState(),
      { kind: 'agent', profileId: 'assistant' },
      afterPluginDisable,
    )
    assert.equal(standbyOnly.strip.tabs.length, 1)
    assert.equal(standbyOnly.strip.tabs[0]!.fixed, true)
    assert.equal(standbyOnly.strip.tabs[0]!.preview, false)
    assert.equal(
      closeWorkspaceTabSet(standbyOnly, new Set(['agent:assistant']), afterPluginDisable),
      standbyOnly,
      'fixed sole standby tab is protected from close',
    )

    // Clean sole standby tab is replaced in-place by opening a conversation (no orphan "New Topic")
    const replacedByConv = syncWorkspacePrimaryTarget(
      standbyOnly,
      { kind: 'conversation', conversationId: 1 },
      afterPluginDisable,
    )
    assert.deepEqual(replacedByConv.strip.tabs.map((t) => t.key), ['c/1'])
    assert.equal(replacedByConv.strip.tabs[0]!.fixed, false)

    // Clean sole standby tab is also replaced in-place by another standby profile (no orphan)
    const replacedByProfile = syncWorkspacePrimaryTarget(
      standbyOnly,
      { kind: 'agent', profileId: 'coder' },
      afterPluginDisable,
    )
    assert.deepEqual(replacedByProfile.strip.tabs.map((t) => t.key), ['agent:coder'])
    assert.equal(replacedByProfile.strip.tabs[0]!.fixed, true)

    // Dirty sole standby tab (carrying unsent draft) stays open and relaxes fixed -> false when a 2nd tab opens
    const withSecondTab = syncWorkspacePrimaryTarget(
      standbyOnly,
      { kind: 'conversation', conversationId: 1 },
      afterPluginDisable,
      { dirtyStandbyTabKeys: new Set(['agent:assistant']) },
    )
    assert.deepEqual(withSecondTab.strip.tabs.map((t) => t.key), ['agent:assistant', 'c/1'])
    assert.equal(withSecondTab.strip.tabs[0]!.fixed, false)
    assert.equal(withSecondTab.strip.tabs[0]!.preview, false)
    assert.equal(withSecondTab.strip.tabs[1]!.fixed, false)

    const backToSoleStandby = closeWorkspaceTabSet(withSecondTab, new Set(['c/1']), afterPluginDisable)
    assert.equal(backToSoleStandby.strip.tabs.length, 1)
    assert.equal(backToSoleStandby.strip.tabs[0]!.key, 'agent:assistant')
    assert.equal(backToSoleStandby.strip.tabs[0]!.fixed, true)
    assert.equal(backToSoleStandby.strip.tabs[0]!.preview, false)

    const seededStandby = seedSinglePreviewWorkspaceTab({ kind: 'agent', profileId: 'assistant' }, afterPluginDisable)
    assert.equal(seededStandby.strip.tabs[0]!.fixed, true)
    assert.equal(seededStandby.strip.tabs[0]!.preview, false)
    const seededConv = seedSinglePreviewWorkspaceTab({ kind: 'conversation', conversationId: 1 }, afterPluginDisable)
    assert.equal(seededConv.strip.tabs[0]!.fixed, false)
    assert.equal(seededConv.strip.tabs[0]!.preview, true)
  })

  test('closeWorkspaceTabSet: fixed/unknown candidates no-op, active close picks neighbor or fallbackActiveKey, recentlyClosed stacks newest-first with companion right stage', () => {
    const catalog = makeCatalog()
    const openThreePinned = (): WorkspaceTabsControllerState => {
      let state = syncWorkspacePrimaryTarget(
        createEmptyWorkspaceTabsState(),
        { kind: 'conversation', conversationId: 1 },
        catalog,
        { mode: 'pinned' },
      )
      state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 2 }, catalog, { mode: 'pinned' })
      return syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 3 }, catalog, { mode: 'pinned' })
    }
    const base = openThreePinned()
    assert.deepEqual(base.strip.tabs.map((t) => t.key), ['c/1', 'c/2', 'c/3'])
    assert.equal(base.strip.activeKey, 'c/3')

    // 1. Nothing closable returns the identical state object: empty set, keys that are not open, and fixed tabs.
    assert.equal(closeWorkspaceTabSet(base, new Set(), catalog), base, 'empty candidate set is a no-op')
    assert.equal(
      closeWorkspaceTabSet(base, new Set(['c/999', 'overview']), catalog),
      base,
      'unknown or not-open keys are a no-op',
    )
    const soleStandby = seedSinglePreviewWorkspaceTab({ kind: 'agent', profileId: 'assistant' }, catalog)
    assert.equal(
      closeWorkspaceTabSet(soleStandby, new Set(['agent:assistant']), catalog),
      soleStandby,
      'fixed tab is never closed',
    )
    // Defensive contract: a fixed key inside a mixed candidate set stays open while the rest close.
    const withFixed: WorkspaceTabsControllerState = {
      ...base,
      strip: {
        ...base.strip,
        tabs: base.strip.tabs.map((tab) => (tab.key === 'c/1' ? { ...tab, fixed: true } : tab)),
      },
    }
    const keptFixed = closeWorkspaceTabSet(withFixed, new Set(['c/1', 'c/2']), catalog)
    assert.deepEqual(keptFixed.strip.tabs.map((t) => t.key), ['c/1', 'c/3'], 'fixed candidate stays open while the closable one closes')
    assert.deepEqual(keptFixed.recentlyClosed.map((entry) => entry.key), ['c/2'], 'fixed tabs never enter recentlyClosed')
    assert.equal(keptFixed.strip.tabs[0]?.fixed, false, 'fixed flag relaxes once the strip holds more than one tab')
    assert.equal(keptFixed.strip.activeKey, 'c/3', 'unclosed active tab stays active')

    // 2. Closing the active tab reconciles to the surviving neighbor, drops its per-tab memory, and pushes recentlyClosed.
    const closedActive = closeWorkspaceTabSet(base, new Set(['c/3']), catalog)
    assert.equal(closedActive.strip.activeKey, 'c/2', 'active close falls back to the left neighbor when no right neighbor survives')
    assert.deepEqual(closedActive.strip.mru, ['c/2', 'c/1'])
    assert.equal(Object.hasOwn(closedActive.targetByKey, 'c/3'), false, 'remembered target params drop with the closed tab')
    assert.equal(
      Object.hasOwn(closedActive.conversationBaselines, 3),
      false,
      'conversation activity baseline drops with the closed tab',
    )
    assert.deepEqual(closedActive.recentlyClosed, [
      { key: 'c/3', target: { kind: 'conversation', conversationId: 3 }, label: 'Topic 3' },
    ])
    const closedInactive = closeWorkspaceTabSet(closedActive, new Set(['c/1']), catalog)
    assert.equal(closedInactive.strip.activeKey, 'c/2', 'closing an inactive tab keeps the active tab')
    assert.deepEqual(
      closedInactive.recentlyClosed.map((entry) => entry.key),
      ['c/1', 'c/3'],
      'newly closed tabs stack newest-first',
    )

    // 3. fallbackActiveKey (closeOtherTabs keep / closeTabsToRight pivot) only applies when the active tab is closed and the fallback survives.
    const fallbackWins = closeWorkspaceTabSet(base, new Set(['c/3']), catalog, undefined, undefined, 'c/1')
    assert.equal(fallbackWins.strip.activeKey, 'c/1', 'surviving fallback key wins over neighbor reconciliation')
    assert.deepEqual(fallbackWins.strip.mru, ['c/1', 'c/2'])
    const fallbackIgnored = closeWorkspaceTabSet(base, new Set(['c/2']), catalog, undefined, undefined, 'c/1')
    assert.equal(fallbackIgnored.strip.activeKey, 'c/3', 'fallback is ignored while the active tab stays open')
    const fallbackClosed = closeWorkspaceTabSet(base, new Set(['c/1', 'c/3']), catalog, undefined, undefined, 'c/3')
    assert.equal(fallbackClosed.strip.activeKey, 'c/2', 'fallback key that was itself closed falls back to neighbor reconciliation')

    // 4. Companion right stages travel into recentlyClosed (omitted when empty) and closing every tab empties the strip.
    const rightC2: RememberedTabRightStage = {
      stage: { tabs: [{ kind: 'conversation', conversationId: 3 }], activeKey: 'c:3', mru: ['c:3'] },
      collapsed: true,
      maximized: false,
    }
    const withRight = closeWorkspaceTabSet(
      base,
      new Set(['c/1', 'c/2']),
      catalog,
      new Map<string, RememberedTabRightStage>([
        ['c/1', { stage: { tabs: [], activeKey: '', mru: [] }, collapsed: false, maximized: false }],
        ['c/2', rightC2],
      ]),
    )
    assert.deepEqual(withRight.recentlyClosed.map((entry) => entry.key), ['c/2', 'c/1'])
    assert.equal(withRight.recentlyClosed[0]?.right, rightC2, 'remembered right stage is carried into recentlyClosed')
    assert.equal(Object.hasOwn(withRight.recentlyClosed[1]!, 'right'), false, 'empty right stage is not remembered')

    const activeFirst = activateWorkspaceTab(base, 'c/1', catalog)
    const closedAll = closeWorkspaceTabSet(activeFirst, new Set(['c/1', 'c/2', 'c/3']), catalog)
    assert.deepEqual(closedAll.strip, { tabs: [], activeKey: '', mru: [] })
    assert.deepEqual(closedAll.targetByKey, {})
    assert.deepEqual(closedAll.conversationBaselines, {})
    assert.deepEqual(
      closedAll.recentlyClosed.map((entry) => entry.key),
      ['c/1', 'c/3', 'c/2'],
      'formerly active tab lands at the reopen head, then LIFO',
    )
  })

  test('resolvePrimaryNewTopicProfileId prefers active human-selectable profile and falls back cleanly', () => {
    const profiles: Profile[] = [
      { id: 'assistant', name: 'Personal Assistant', description: '', skills: [] },
      { id: 'coder', name: 'Coder', description: '', skills: [] },
      { id: 'plugin-bot', name: 'Plugin Bot', description: '', skills: [], managedByPlugin: 'builtin:bot' },
    ]
    const activePlugins = [makePlugin('builtin:bot', { enabled: true, status: 'active' })]
    const disabledPlugins = [makePlugin('builtin:bot', { enabled: false, status: 'disabled' })]
    const conversations = [
      makeConv(1, { profileId: 'coder' }),
      makeConv(2, { profileId: 'plugin-bot' }),
    ]

    assert.equal(
      resolvePrimaryNewTopicProfileId({
        primaryTarget: { kind: 'conversation', conversationId: 1 },
        conversations,
        profiles,
        plugins: activePlugins,
      }),
      'coder',
    )
    assert.equal(
      resolvePrimaryNewTopicProfileId({
        primaryTarget: { kind: 'agent', profileId: 'plugin-bot' },
        conversations,
        profiles,
        plugins: activePlugins,
      }),
      'plugin-bot',
    )
    assert.equal(
      resolvePrimaryNewTopicProfileId({
        primaryTarget: { kind: 'conversation', conversationId: 2 },
        conversations,
        profiles,
        plugins: disabledPlugins,
      }),
      'assistant',
      'falls back to first human-selectable profile when current profile plugin is disabled',
    )
    assert.equal(
      resolvePrimaryNewTopicProfileId({
        primaryTarget: { kind: 'overview' },
        conversations,
        profiles,
        plugins: disabledPlugins,
      }),
      'assistant',
    )
    assert.equal(
      resolvePrimaryNewTopicProfileId({
        primaryTarget: { kind: 'overview' },
        conversations,
        profiles: [profiles[2]!],
        plugins: disabledPlugins,
      }),
      null,
      'returns null when no human-selectable profile exists',
    )
  })
})

describe('<WorkspaceTabBar /> & App Stage Integration', () => {
  test('SSR renderToString safety for desktop single-preview and sole standby states', () => {
    const singleConvStore = makeTestStore({
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'SSR Active Topic' })],
      profiles: DEFAULT_PROFILES,
    })
    const convHtml = renderToString(
      e(HelmxExternalStoreContext.Provider, { value: singleConvStore }, e(WorkspaceTabBar)),
    )
    assert.match(convHtml, /workspace-tab-bar/)
    assert.match(convHtml, /role="tablist"/)
    assert.match(convHtml, /SSR Active Topic/)
    assert.match(convHtml, /workspace-tab-add-btn/)

    const soleStandbyStore = makeTestStore({
      primaryTarget: { kind: 'agent', profileId: 'assistant' },
      conversations: [],
      profiles: DEFAULT_PROFILES,
    })
    const standbyHtml = renderToString(
      e(HelmxExternalStoreContext.Provider, { value: soleStandbyStore }, e(WorkspaceTabBar)),
    )
    assert.match(standbyHtml, /workspace-tab-bar/)
    assert.match(standbyHtml, /data-fixed="true"/)
    assert.doesNotMatch(standbyHtml, /helmx-tab-strip-close/, 'sole standby tab omits close button')
    assert.doesNotMatch(standbyHtml, /helmx-tab-strip-menu-btn/, 'fresh sole standby tab without closed history omits tab menu button')
  })

  test('DOM interactions: desktop always-visible vs mobile hidden, double-click pin, sp.* param restore, close neighbor nav, i18n, and pruning', async () => {
    const deleteCalls: number[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if ((init?.method ?? 'GET') === 'DELETE' && url.startsWith('/api/conversations/')) {
        deleteCalls.push(Number(url.split('/').pop()))
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const origMatchMedia = window.matchMedia
    let mobileViewport = false
    const mediaListeners = new Set<() => void>()
    window.matchMedia = ((query: string): MediaQueryList => {
      const matches = query.includes('max-width: 860px') ? mobileViewport : false
      return {
        matches,
        media: query,
        onchange: null,
        addListener: (cb: () => void) => {
          mediaListeners.add(cb)
        },
        removeListener: (cb: () => void) => {
          mediaListeners.delete(cb)
        },
        addEventListener: (_type: string, cb: () => void) => {
          mediaListeners.add(cb)
        },
        removeEventListener: (_type: string, cb: () => void) => {
          mediaListeners.delete(cb)
        },
        dispatchEvent: () => false,
      } as unknown as MediaQueryList
    }) as typeof window.matchMedia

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

      // 1. Desktop cold boot with 1 idle preview tab and expanded sidebar -> ALWAYS visible!
      assert.ok(host.querySelector('.workspace-tab-bar') !== null, 'desktop shows tab bar even for 1 unpinned preview tab')
      assert.ok(
        host.querySelector('.workspace-tab-bar .helmx-tab-strip-after-list .workspace-tab-add-btn') !== null,
        'desktop renders [+] button in afterList immediately after tabs',
      )
      assert.ok(
        host.querySelector('.workspace-tab-bar [role="tablist"] .workspace-tab-add-btn') === null,
        '[+] button must sit outside role="tablist"',
      )
      assert.ok(
        host.querySelector('.workspace-tab-bar .helmx-tab-strip-end .workspace-tab-add-btn') === null,
        '[+] button must not be pushed into far-right end cluster',
      )

      // Mobile viewport with 1 tab -> hidden; switching back to desktop shows it again; double-click pins it.
      mobileViewport = true
      await act(async () => {
        for (const listener of mediaListeners) listener()
      })
      assert.ok(host.querySelector('.workspace-tab-bar') === null, 'mobile hides tab bar when only 1 tab is open')

      mobileViewport = false
      await act(async () => {
        for (const listener of mediaListeners) listener()
      })
      const firstTabItem = host.querySelector<HTMLElement>('[data-tab-key="c/1"]')
      assert.ok(firstTabItem !== null)
      assert.equal(firstTabItem.getAttribute('data-preview'), null, 'working conversation opens pinned by default')

      // Settings center opens as family-scoped preview; double-click pins it!
      await act(async () => {
        store.actions.openTarget({ kind: 'profiles' })
      })
      const settingsTabItem = host.querySelector<HTMLElement>('[data-tab-key="settings:profiles"]')
      assert.ok(settingsTabItem !== null)
      assert.equal(settingsTabItem.getAttribute('data-preview'), 'true')

      const settingsTrigger = settingsTabItem.querySelector<HTMLButtonElement>('[role="tab"]')!
      await act(async () => {
        settingsTrigger.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      assert.equal(settingsTabItem.getAttribute('data-preview'), null, 'double-click pins preview tab')
      await act(async () => {
        store.actions.closeWorkspaceTab('settings:profiles')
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

      // 4. Open conv2 (unread) as preview -> mobile hides bar even with 3 tabs -> desktop shows again -> switch back to c/1 -> conv2 shows ok (green) dot; Notes click restores sp.*!
      await act(async () => {
        store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
      })
      assert.equal(host.querySelectorAll('[role="tab"]').length, 3)
      mobileViewport = true
      await act(async () => {
        for (const listener of mediaListeners) listener()
      })
      assert.ok(host.querySelector('.workspace-tab-bar') === null, 'mobile hides tab bar even when 3 tabs are open')
      mobileViewport = false
      await act(async () => {
        for (const listener of mediaListeners) listener()
      })
      assert.equal(host.querySelectorAll('[role="tab"]').length, 3)
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[role="tab"][data-tab-key="c/1"]')!.click()
      })
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
      assert.ok(
        host.querySelector('[data-tab-key="c/2"] .helmx-status-light-done .status-dot-done') !== null,
        'inactive unread conversation tab renders done (green) status dot',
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

      // 5. Bilingual en -> zh-CN switch updates screen label, close aria-label, active-tab `...` menu, and per-tab right-click context menu in place!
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
      const c2TabBtn = c2Item.querySelector<HTMLButtonElement>('[role="tab"]')!
      const c2Ctx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 20 })
      await act(async () => {
        c2Item.dispatchEvent(c2Ctx)
      })
      await flushMicrotasks()
      assert.equal(c2Ctx.defaultPrevented, true, 'workspace tab right-click opens unified context menu')
      assert.equal(c2Item.getAttribute('data-context-menu-open'), 'true')
      assert.equal(
        store.getWorkspaceTabs().strip.activeKey,
        'screen:builtin:notes/library',
        'right-clicking an inactive workspace tab does not switch active tab',
      )
      const c2CtxMenu = document.body.querySelector<HTMLElement>('[role="menu"]')
      assert.ok(c2CtxMenu !== null, 'workspace tab right-click mounts PointDropdownMenu')
      const c2CtxText = c2CtxMenu.textContent ?? ''
      assert.ok(c2CtxText.includes('关闭'), 'zh-CN context menu renders 关闭')
      assert.ok(c2CtxText.includes('关闭其他标签页'), 'zh-CN context menu renders 关闭其他标签页')
      assert.ok(c2CtxText.includes('全部关闭'), 'zh-CN context menu renders 全部关闭')
      assert.ok(
        c2CtxMenu.querySelector('.helmx-kbd') === null,
        'inactive tab context menu omits active-tab closeShortcut kbd hint',
      )
      await act(async () => {
        c2CtxMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
      assert.equal(c2Item.getAttribute('data-context-menu-open'), null)
      assert.ok(document.activeElement === c2TabBtn, 'Escape restores focus to the originating tab button')

      const c2ShiftCtx = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        shiftKey: true,
        clientX: 40,
        clientY: 20,
      })
      await act(async () => {
        c2Item.dispatchEvent(c2ShiftCtx)
      })
      assert.equal(c2ShiftCtx.defaultPrevented, false, 'Shift+Right-click passes through to native menu')
      assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

      await act(async () => {
        store.actions.openTarget({ kind: 'profiles' })
      })
      const zhMenuBtn = host.querySelector<HTMLButtonElement>('.workspace-tab-bar .helmx-tab-strip-menu-btn')!
      assert.ok(zhMenuBtn !== null)
      await act(async () => {
        zhMenuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      })
      await flushMicrotasks()
      const menuText = document.body.textContent ?? ''
      assert.equal(menuText.includes('在右侧打开'), false, 'zh-CN actions menu omits self-duplicating 在右侧打开')
      assert.ok(menuText.includes('固定标签页'), 'zh-CN actions menu renders 固定标签页')
      assert.ok(menuText.includes('关闭其他标签页'), 'zh-CN actions menu renders 关闭其他标签页')
      assert.ok(menuText.includes('关闭右侧标签页'), 'zh-CN actions menu renders 关闭右侧标签页')
      assert.ok(menuText.includes('全部关闭'), 'zh-CN actions menu renders 全部关闭')

      // Close open actions menu and flush Radix close macrotask before continuing.
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await act(async () => {
        store.actions.closeWorkspaceTab('settings:profiles')
        store.actions.closeWorkspaceTab('c/2')
        store.actions.activateWorkspaceTab('screen:builtin:notes/library')
      })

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
        store.actions.openTarget(
          { kind: 'conversation', conversationId: 99 },
          { history: 'replace', tabMode: 'pinned', replaceTarget: { kind: 'agent', profileId: 'assistant' } },
        )
      })
      assert.ok(host.querySelector('[data-tab-key="agent:assistant"]') === null, 'standby tab replaced')
      const committedEl = host.querySelector<HTMLElement>('[data-tab-key="c/99"]')
      assert.ok(committedEl !== null, 'committed conversation tab c/99 mounted')
      assert.equal(committedEl.getAttribute('data-preview'), null, 'committed conversation tab is pinned')
      assert.ok(committedEl.querySelector('.helmx-status-light-working .status-dot-working') !== null)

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
      window.matchMedia = origMatchMedia
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('DOM interactions: trailing [+] opens #/a/<profile>, sole standby fixed: true, closing sole conv lands on #/a/<profile>, Split right menu', async () => {
    const profiles: Profile[] = [
      { id: 'assistant', name: 'Personal Assistant', description: '', skills: [] },
      { id: 'coder', name: 'Coder', description: '', skills: [] },
    ]
    const conv1 = makeConv(1, { title: 'Coding Thread', profileId: 'coder', status: 'idle' })
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [conv1],
      profiles,
      plugins: [makePlugin('builtin:notes')],
      uiContributions: NOTES_UI,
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

      // 1. Sole conversation tab opens pinned by default (omits redundant Pin tab & self-duplicating Open in right panel); clicking close lands on active profile standby #/a/coder with fixed: true (no close button).
      const convMenuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')
      assert.ok(convMenuBtn !== null, 'sole conversation tab exposes tab menu button')
      await act(async () => {
        convMenuBtn!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      })
      const convMenuLabels = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(
        (el) => el.textContent?.trim(),
      )
      assert.equal(
        convMenuLabels.includes('Open in right panel'),
        false,
        'active primary tab menu omits self-duplicating Open in right panel',
      )
      assert.equal(convMenuLabels.includes('Pin tab'), false, 'already-pinned conversation tab omits Pin tab')
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      const soleConvClose = host.querySelector<HTMLButtonElement>('[data-tab-key="c/1"] .helmx-tab-strip-close')
      assert.ok(soleConvClose !== null, 'sole conversation tab exposes close button')
      await act(async () => {
        soleConvClose!.click()
      })
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
      assert.equal(formatLocationHash(store.getLocationState()), '#/a/coder')

      const standbyTab = host.querySelector<HTMLElement>('[data-tab-key="agent:coder"]')
      assert.ok(standbyTab !== null)
      assert.equal(standbyTab.getAttribute('data-fixed'), 'true', 'sole standby tab is fixed')
      assert.ok(
        standbyTab.querySelector('.helmx-tab-strip-close') === null,
        'sole standby tab omits close button',
      )
      const standbyMenuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')
      assert.ok(
        standbyMenuBtn !== null,
        'sole standby tab with closed c/1 history exposes menu button for reopening closed tab',
      )
      await act(async () => {
        standbyMenuBtn!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      })
      const standbyMenuLabels = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(
        (el) => el.textContent?.trim(),
      )
      assert.ok(standbyMenuLabels.includes('Reopen closed tab'), 'sole standby menu offers Reopen closed tab')
      assert.equal(standbyMenuLabels.includes('Close'), false, 'sole standby menu omits Close')
      assert.equal(standbyMenuLabels.includes('Open in right panel'), false, 'sole standby menu omits Open in right panel')
      const reopenItem = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (el) => el.textContent?.trim() === 'Reopen closed tab',
      )
      assert.ok(reopenItem !== undefined)
      await act(async () => {
        reopenItem!.click()
      })
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
      const reopenedTab = host.querySelector<HTMLElement>('[data-tab-key="c/1"]')
      assert.ok(reopenedTab !== null, 'Reopen closed tab restores c/1')
      assert.equal(reopenedTab.getAttribute('data-preview'), null, 'reopened tab is pinned')

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      // 3. Open Notes Library with sp.* params alongside c/1 -> active-tab `...` menu never offers self-duplicating "Open in right panel", while keeping standard batch/pin actions
      await act(async () => {
        store.actions.openTarget(
          {
            kind: 'screen',
            pluginId: 'builtin:notes',
            screenId: 'library',
            params: { note: 'roadmap.md' },
          },
          { tabMode: 'preview' },
        )
      })
      const notesTab = host.querySelector<HTMLElement>('[data-tab-key="screen:builtin:notes/library"]')!
      assert.ok(notesTab !== null)
      const notesMenuBtn = host.querySelector<HTMLButtonElement>('.workspace-tab-bar .helmx-tab-strip-menu-btn')!
      assert.ok(notesMenuBtn !== null)
      await act(async () => {
        notesMenuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      })
      await flushMicrotasks()
      const notesMenuLabels = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(
        (el) => el.textContent?.trim(),
      )
      assert.equal(
        notesMenuLabels.includes('Open in right panel'),
        false,
        'active primary tab menu omits self-duplicating Open in right panel',
      )
      assert.ok(notesMenuLabels.includes('Pin tab'), 'preview tab menu still offers Pin tab')
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      // 4. Clicking trailing [+] opens #/a/<profile> (preferred profile when conversation is active, else first human-selectable).
      await act(async () => {
        store.actions.closeRightStage()
        store.actions.openTarget({ kind: 'overview' })
      })
      const addBtn = host.querySelector<HTMLButtonElement>('.workspace-tab-add-btn')
      assert.ok(addBtn !== null)
      assert.equal(addBtn.getAttribute('aria-label'), 'New topic')
      await act(async () => {
        addBtn.click()
      })
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
      assert.equal(formatLocationHash(store.getLocationState()), '#/a/assistant')

      // 5. Removing all human-selectable profiles omits the trailing [+] button cleanly.
      await act(async () => {
        store.updateLive((s) => ({ ...s }))
        const catalogOnly = makeTestStore({
          primaryTarget: { kind: 'overview' },
          profiles: [],
        })
        root.render(
          e(
            TooltipProvider,
            null,
            e(HelmxExternalStoreContext.Provider, { value: catalogOnly }, e(WorkspaceTabBar)),
          ),
        )
      })
      assert.ok(host.querySelector('.workspace-tab-add-btn') === null, '[+] omitted when no human-selectable profile exists')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('DOM interactions: Close All from [c/1, agent:coder (active)] settles on sole fixed agent:coder without falling back to c/1 profile', async () => {
    const profiles: Profile[] = [
      { id: 'assistant', name: 'Personal Assistant', description: '', skills: [] },
      { id: 'coder', name: 'Coder', description: '', skills: [] },
    ]
    const conv1 = makeConv(1, { title: 'Assistant Working', profileId: 'assistant', status: 'working' })
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [conv1],
      profiles,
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

      await act(async () => {
        store.actions.openTarget({ kind: 'agent', profileId: 'coder' })
      })

      assert.equal(host.querySelectorAll('[role="tab"]').length, 2)
      assert.ok(host.querySelector('[data-tab-key="c/1"]') !== null)
      const coderTabBefore = host.querySelector<HTMLElement>('[data-tab-key="agent:coder"]')
      assert.ok(coderTabBefore !== null)
      assert.equal(coderTabBefore.getAttribute('data-fixed'), null)

      const stripMenuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')!
      assert.ok(stripMenuBtn !== null)
      await act(async () => {
        stripMenuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      })
      const closeAllItem = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (el) => el.textContent?.trim() === 'Close all',
      )
      assert.ok(closeAllItem !== undefined, 'active-tab menu includes Close all')
      await act(async () => {
        closeAllItem!.click()
      })

      assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
      assert.equal(formatLocationHash(store.getLocationState()), '#/a/coder')
      assert.equal(host.querySelectorAll('[role="tab"]').length, 1)
      assert.ok(host.querySelector('[data-tab-key="c/1"]') === null)
      const coderTabAfter = host.querySelector<HTMLElement>('[data-tab-key="agent:coder"]')
      assert.ok(coderTabAfter !== null)
      assert.equal(coderTabAfter.getAttribute('data-fixed'), 'true')
      assert.ok(coderTabAfter.querySelector('.helmx-tab-strip-close') === null)
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('App.tsx placement: mounts <WorkspaceTabBar /> directly inside main.helmx-main-stage above .helmx-panes', async () => {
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
      const panes = mainStage.querySelector<HTMLElement>(':scope > .helmx-panes.has-right')!
      const primaryPane = panes.querySelector<HTMLElement>(':scope > .helmx-primary-pane')!
      const rightPane = panes.querySelector<HTMLElement>(':scope > .helmx-right-pane')!
      const tabBar = mainStage.querySelector<HTMLElement>(':scope > .workspace-tab-bar')!

      assert.ok(tabBar !== null, 'WorkspaceTabBar mounts directly inside main.helmx-main-stage')
      assert.ok(tabBar.nextElementSibling === panes, 'WorkspaceTabBar sits immediately above .helmx-panes spanning both columns')
      assert.ok(primaryPane.querySelector('.workspace-tab-bar') === null, 'WorkspaceTabBar must NOT mount inside .helmx-primary-pane')
      assert.ok(rightPane.querySelector('.workspace-tab-bar') === null, 'WorkspaceTabBar must NOT mount inside .helmx-right-pane')
      assert.ok(primaryPane.querySelector('.pane-topbar') !== null, 'primary pane retains its 46px .pane-topbar')
      assert.ok(rightPane.querySelector('.right-stage-tab-bar.helmx-tab-strip-panel') !== null, 'right pane renders aligned panel-variant right-stage tab bar header')
    } finally {
      window.matchMedia = origMatchMedia
      window.history.replaceState(null, '', '#/')
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('recentlyClosed LIFO stack caps at 10, excludes standby, prunes deleted/disabled items, and reopens with sp.* params pinned', () => {
    const convs = Array.from({ length: 13 }, (_, idx) => makeConv(idx + 1, { title: `Topic ${idx + 1}` }))
    const catalog = makeCatalog({ conversations: convs })
    let state = createEmptyWorkspaceTabsState()
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 1 }, catalog, { mode: 'pinned' })
    state = syncWorkspacePrimaryTarget(state, { kind: 'agent', profileId: 'assistant' }, catalog)

    for (let id = 2; id <= 12; id++) {
      state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: id }, catalog, { mode: 'pinned' })
    }
    state = syncWorkspacePrimaryTarget(
      state,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'saved.md' } },
      catalog,
      { mode: 'pinned' },
    )

    // Close standby tab first -> never recorded in recentlyClosed
    state = closeWorkspaceTabSet(state, new Set(['agent:assistant']), catalog)
    assert.equal(state.recentlyClosed.some((entry) => entry.key === 'agent:assistant'), false)

    // Close 11 conversations + 1 screen -> recentlyClosed caps at MAX_RECENTLY_CLOSED_WORKSPACE_TABS (10) in LIFO order
    for (let id = 2; id <= 12; id++) {
      state = closeWorkspaceTabSet(state, new Set([`c/${id}`]), catalog)
    }
    state = closeWorkspaceTabSet(state, new Set(['screen:builtin:notes/library']), catalog)

    assert.equal(state.recentlyClosed.length, MAX_RECENTLY_CLOSED_WORKSPACE_TABS)
    assert.equal(state.recentlyClosed[0]?.key, 'screen:builtin:notes/library')
    assert.equal(state.recentlyClosed[1]?.key, 'c/12')

    // Reopen screen -> preserves sp.* params & opens pinned
    const reopenedScreen = reopenLastClosedWorkspaceTab(state, catalog)
    assert.equal(reopenedScreen.reopened?.key, 'screen:builtin:notes/library')
    state = reopenedScreen.state
    assert.equal(state.strip.activeKey, 'screen:builtin:notes/library')
    assert.equal(state.strip.tabs.find((t) => t.key === 'screen:builtin:notes/library')?.preview, false)
    assert.deepEqual(resolveWorkspaceTabTarget(state, 'screen:builtin:notes/library'), {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { note: 'saved.md' },
    })

    // Reopening a specific non-head closed tab preserves other valid `recentlyClosed` entries
    const reopenedOlder = reopenClosedWorkspaceTab(state, catalog, 'c/10')
    assert.equal(reopenedOlder.reopened?.key, 'c/10')
    assert.equal(reopenedOlder.state.strip.activeKey, 'c/10')
    assert.equal(reopenedOlder.state.recentlyClosed.some((entry) => entry.key === 'c/12'), true)
    assert.equal(reopenedOlder.state.recentlyClosed.some((entry) => entry.key === 'c/10'), false)

    // Deleting c/12 or disabling builtin:notes prunes closed entries too
    const prunedCatalog = makeCatalog({
      conversations: convs.filter((c) => c.id !== 12),
      plugins: [makePlugin('builtin:notes', { enabled: false, status: 'disabled' })],
      groupedUi: groupUiContributions([]),
    })
    state = reconcileWorkspaceTabsCatalog(state, prunedCatalog)
    assert.equal(state.recentlyClosed.some((entry) => entry.key === 'c/12'), false)
    // The omnibox reopen entry (recentlyClosed head) and the real reopen both skip pruned c/12 and disabled notes.
    assert.equal(state.recentlyClosed[0]?.key, 'c/11')
    assert.equal(reopenLastClosedWorkspaceTab(state, prunedCatalog).reopened?.key, 'c/11')
  })

  test('store-owned workspaceTabs: composer-dirty auto-pins without TabStrip dirty dot & logout() clears memory + UiStateStore', () => {
    const sessionMem = createMemoryUiStateStorage()
    const localMem = createMemoryUiStateStorage()
    const uiState = new UiStateStore({
      sessionStorage: sessionMem,
      localStorage: localMem,
      autoBindUnload: false,
    })
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Draft Conv' }), makeConv(2, { title: 'Closed Conv' })],
      profiles: DEFAULT_PROFILES,
      uiState,
    })

    // Boot c/1 is pinned; open c/2 via explicit preview (e.g. Alt+Down) to verify composer-dirty auto-pin
    assert.deepEqual(
      store.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
      [['c/1', false]],
    )
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'preview' })
    assert.deepEqual(
      store.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
      [
        ['c/1', false],
        ['c/2', true],
      ],
    )

    try {
      setComposerDirty('composer-2', { hasDraftText: true, editingEntry: false, hasAttachments: false, busy: false }, 2)
      const tabAfterDirty = store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'c/2')
      assert.equal(tabAfterDirty?.preview, false, 'composer dirty auto-pins active preview conversation')
      assert.notEqual(tabAfterDirty?.dirty, true, 'composer dirty must NOT light TabStripItem.dirty dot')
      const persisted = loadWorkspaceScene(
        new UiStateStore({ sessionStorage: createMemoryUiStateStorage(), localStorage: localMem, autoBindUnload: false }),
      )
      assert.ok(persisted !== undefined && persisted.tabs.some((t) => t.key === 'c/2'), 'pinned c/2 persisted to localStorage via UiStateStore')

      clearComposerDirty('composer-2')
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'c/2')?.preview,
        false,
        'tab stays pinned after composer clears draft',
      )

      store.actions.closeWorkspaceTab('c/2')
      assert.deepEqual(
        store.getWorkspaceTabs().recentlyClosed.map((entry) => entry.key),
        ['c/2'],
      )

      // 登出时宿主先复位非 URL 定时器与缓存，再原子清空响应式切片（见 HelmxStoreProvider 的 logout）
      store.prepareLogoutHistoryReset()
      store.finishLogoutStateReset()
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs, [])
      assert.deepEqual(store.getWorkspaceTabs().recentlyClosed, [])
      assert.deepEqual(store.getWorkspaceTabs().targetByKey, {})
      assert.equal(
        loadWorkspaceScene(
          new UiStateStore({ sessionStorage: sessionMem, localStorage: localMem, autoBindUnload: false }),
        ),
        undefined,
        'logout clears persisted workspace scene across session and local tiers',
      )
    } finally {
      clearComposerDirty('composer-1')
    }
  })

  test('store close guards: a fully vetoed candidate set closes nothing and auto-activates the vetoed tab; force close bypasses guards', () => {
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1), makeConv(2), makeConv(3)],
      profiles: DEFAULT_PROFILES,
    })
    try {
      store.actions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'conversation', conversationId: 3 }, { tabMode: 'pinned' })
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['c/1', 'c/2', 'c/3'])
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/3')

      let guardCalls = 0
      for (const key of ['c/1', 'c/2', 'c/3']) {
        store.registerWorkspaceTabCloseGuard(key, () => {
          guardCalls += 1
          return false
        })
      }
      store.actions.closeAllWorkspaceTabs()
      assert.equal(guardCalls, 3, 'every candidate consults its registered guard')
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => t.key),
        ['c/1', 'c/2', 'c/3'],
        'fully vetoed close keeps every tab open',
      )
      assert.deepEqual(store.getWorkspaceTabs().recentlyClosed, [], 'vetoed tabs never enter recentlyClosed')
      assert.equal(
        store.getWorkspaceTabs().strip.activeKey,
        'c/1',
        'first vetoed tab auto-activates so its confirm UI is visible',
      )

      // `force: true` (confirm-discard) skips guard evaluation entirely and lands on the sole fixed standby fallback.
      store.actions.closeAllWorkspaceTabs({ force: true })
      assert.equal(guardCalls, 3, 'force close never calls guards')
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.fixed === true]),
        [['agent:assistant', true]],
      )
      assert.deepEqual(
        store.getWorkspaceTabs().recentlyClosed.map((entry) => entry.key),
        ['c/1', 'c/3', 'c/2'],
        'formerly active tab reopens first',
      )
    } finally {
      store.dispose()
    }
  })

  test('sole non-escapable fallback tab marks fixed: true when profiles: [] and relaxes to fixed: false on 2nd tab or profile load', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input)
      if (path === '/api/profiles') {
        return new Response(JSON.stringify(DEFAULT_PROFILES), { status: 200 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }) as typeof fetch

    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'profiles' },
      conversations: [],
      profiles: [],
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

      // Closing sole settings:profiles when profiles: [] re-seeds settings:profiles with fixed: true, preview: false
      const initialClose = host.querySelector<HTMLButtonElement>('[data-tab-key="settings:profiles"] .helmx-tab-strip-close')
      assert.ok(initialClose !== null)
      await act(async () => {
        initialClose.click()
      })
      const fixedTab = store.getWorkspaceTabs().strip.tabs[0]
      assert.equal(fixedTab?.key, 'settings:profiles')
      assert.equal(fixedTab?.fixed, true)
      assert.equal(fixedTab?.preview, false)
      assert.ok(
        host.querySelector('[data-tab-key="settings:profiles"] .helmx-tab-strip-close') === null,
        'fixed non-escapable fallback tab omits close button',
      )

      // Opening a 2nd tab relaxes sole tab fixed state -> closing models returns to fixed sole settings:profiles again
      await act(async () => {
        store.actions.openTarget({ kind: 'models' })
      })
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.fixed]),
        [
          ['settings:profiles', false],
          ['settings:models', false],
        ],
      )
      await act(async () => {
        store.actions.closeWorkspaceTab('settings:models')
        store.actions.closeWorkspaceTab('settings:profiles')
      })
      assert.equal(store.getWorkspaceTabs().strip.tabs[0]?.fixed, true)

      // Now load human-selectable profiles via refreshAssets -> sole fallback relaxes to fixed: false!
      await act(async () => {
        await store.actions.refreshAssets()
      })
      assert.equal(store.getWorkspaceTabs().strip.tabs[0]?.fixed, false)
      assert.ok(
        host.querySelector('[data-tab-key="settings:profiles"] .helmx-tab-strip-close') !== null,
        'sole fallback tab exposes close button once a selectable profile becomes available',
      )
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('desktop inline rightMaximized hides <WorkspaceTabBar /> and restores it when un-maximized', async () => {
    const origMatchMedia = window.matchMedia
    window.matchMedia = ((query: string): MediaQueryList => ({
      matches: query.includes('min-width: 1024px'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList) as typeof window.matchMedia

    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1), makeConv(2)],
      rightTarget: { kind: 'conversation', conversationId: 2 },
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

      assert.ok(host.querySelector('.workspace-tab-bar') !== null, 'desktop shows tab bar before rightMaximized')

      await act(async () => {
        store.actions.setRightMaximized(true)
      })
      assert.ok(host.querySelector('.workspace-tab-bar') === null, 'desktop inline rightMaximized hides WorkspaceTabBar')

      await act(async () => {
        store.actions.setRightMaximized(false)
      })
      assert.ok(host.querySelector('.workspace-tab-bar') !== null, 'un-maximizing right stage restores WorkspaceTabBar')
    } finally {
      window.matchMedia = origMatchMedia
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('sidebar default pinned working items & preview/explicit-pin nav shells: conversations open pinned, views & settings open preview and replace in-place, and double-click/Ctrl+Click/middle-click pin them', async () => {
    const sidebarUi: HelmxStoreValue['uiContributions'] = [
      ...NOTES_UI,
      {
        pluginId: 'builtin:notes',
        surface: 'sidebar.item',
        spec: {
          id: 'notes-nav',
          label: { en: 'Notes', 'zh-CN': '笔记' },
          icon: 'notebook-pen',
          target: 'screen:builtin:notes/library',
          quickEntry: true,
        },
      },
      {
        pluginId: 'builtin:triggers',
        surface: 'screen',
        spec: {
          id: 'overview',
          label: { en: 'Triggers', 'zh-CN': '触发器' },
          icon: 'clock',
          client: { module: 'client.tsx', export: 'TriggersScreen' },
        },
      },
      {
        pluginId: 'builtin:triggers',
        surface: 'sidebar.item',
        spec: {
          id: 'triggers-nav',
          label: { en: 'Triggers', 'zh-CN': '触发器' },
          icon: 'clock',
          target: 'screen:builtin:triggers/overview',
          order: 10,
        },
      },
      {
        pluginId: 'builtin:workflow',
        surface: 'screen',
        spec: {
          id: 'library',
          label: { en: 'Workflows', 'zh-CN': '工作流' },
          icon: 'workflow',
          client: { module: 'client.tsx', export: 'WorkflowScreen' },
        },
      },
      {
        pluginId: 'builtin:workflow',
        surface: 'sidebar.item',
        spec: {
          id: 'workflow-nav',
          label: { en: 'Workflows', 'zh-CN': '工作流' },
          icon: 'workflow',
          target: 'screen:builtin:workflow/library',
          order: 20,
        },
      },
    ]

    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConv(1, { title: 'Conv One', updatedAt: 400 }),
        makeConv(2, { title: 'Conv Two', updatedAt: 300 }),
        makeConv(3, { title: 'Conv Three', updatedAt: 200 }),
      ],
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin('builtin:notes'), makePlugin('builtin:triggers'), makePlugin('builtin:workflow')],
      uiContributions: sidebarUi,
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(
          e(
            HostStoreProviders,
            { value: store },
            e(TooltipProvider, null, e(Sidebar)),
          ),
        )
      })

      // 1. Plain single-click on Conv Two opens as pinned directly; double-click on Conv Three also opens pinned
      const convTwoBtn = host.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="Conv Two"]')!
      assert.ok(convTwoBtn !== null)
      await act(async () => {
        convTwoBtn.click()
      })
      assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'c/2')?.preview, false)

      const convThreeBtn = host.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="Conv Three"]')!
      assert.ok(convThreeBtn !== null)
      await act(async () => {
        convThreeBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'c/3')?.preview, false)

      // 2. Mod+Click (metaKey on Apple, ctrlKey on non-Apple) on Conv Two remains idempotently pinned
      const modClickInit = isApplePlatform() ? { metaKey: true } : { ctrlKey: true }
      await act(async () => {
        convTwoBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...modClickInit }))
      })
      assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'c/2')?.preview, false)

      // 3. Conversation row menu omits redundant "Open in pinned tab" now that clicks open pinned by default
      const convOneItem = host.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="Conv One"]')!.closest('.sidebar-overview-head')!
      const menuBtn = convOneItem.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!
      assert.ok(menuBtn !== null)
      await act(async () => {
        menuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      })
      await flushMicrotasks()
      const menuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      const menuLabels = menuItems.map((el) =>
        (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent)?.trim(),
      )
      assert.equal(menuLabels.includes('Open in pinned tab'), false, 'row menu omits redundant Open in pinned tab')
      const openSplitItem = menuItems.find(
        (el) => ((el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent)?.trim()) === 'Open in right panel',
      )
      assert.ok(openSplitItem !== undefined, 'row menu retains Open in right panel')
      assert.equal(openSplitItem.querySelector('.helmx-kbd')?.textContent, 'Ctrl+Enter')
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      // 4. ActivityRail quick entry middle-click (auxclick button 1) pins Notes screen
      const quickBtn = host.querySelector<HTMLButtonElement>('button.rail-quick-btn')!
      assert.ok(quickBtn !== null)
      await act(async () => {
        quickBtn.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
      })
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'screen:builtin:notes/library')?.preview,
        false,
      )

      // 5. Switch to Views space -> opens single-page view as family-scoped preview (quickEntry Notes excluded),
      //    single-clicking another view replaces it in-place, and double-click / Ctrl+Click / middle-click pin views (same as Settings)
      await act(async () => {
        store.actions.closeWorkspaceTab('screen:builtin:notes/library')
      })
      const viewsSpaceBtn = host.querySelector<HTMLButtonElement>('button.rail-space-btn[aria-label^="Views space"]')!
      assert.ok(viewsSpaceBtn !== null)
      await act(async () => {
        viewsSpaceBtn.click()
      })
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'screen:builtin:triggers/overview')?.preview,
        true,
        'Views space opens default single-page view as preview tab',
      )
      assert.equal(
        Array.from(host.querySelectorAll<HTMLButtonElement>('.sidebar-views-unpinned .nav-open')).some((btn) =>
          btn.textContent?.includes('Notes'),
        ),
        false,
        'quickEntry Notes is excluded from unpinned views list',
      )
      assert.equal(
        Array.from(
          host.querySelectorAll<HTMLButtonElement>('[data-testid="sidebar-pinned-views-section"] .nav-open'),
        ).some((btn) => btn.textContent?.includes('Notes')),
        true,
        'quickEntry Notes is exposed in pinned views section with split entry',
      )
      const triggersViewBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('.sidebar-group .nav-open')).find(
        (btn) => btn.textContent?.includes('Triggers'),
      )!
      const workflowViewBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('.sidebar-group .nav-open')).find(
        (btn) => btn.textContent?.includes('Workflows'),
      )!
      assert.ok(triggersViewBtn !== undefined, 'Views space lists regular Triggers screen entry')
      assert.ok(workflowViewBtn !== undefined, 'Views space lists regular Workflows screen entry')

      // Plain single-click on Workflows replaces preview Triggers in-place within the views preview family
      await act(async () => {
        workflowViewBtn.click()
      })
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'screen:builtin:triggers/overview'),
        false,
        'single-clicking another view replaces preview view in-place',
      )
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'screen:builtin:workflow/library')?.preview,
        true,
      )

      // Double-click pins active preview view; then Ctrl+Click / middle-click on Triggers opens Triggers pinned alongside it
      await act(async () => {
        workflowViewBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'screen:builtin:workflow/library')?.preview,
        false,
        'double-click pins preview view tab',
      )
      await act(async () => {
        triggersViewBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
      })
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'screen:builtin:triggers/overview')?.preview,
        false,
        'Ctrl+Click opens view pinned without replacing existing pinned view',
      )
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'screen:builtin:workflow/library'),
        true,
      )

      // 6. Switch to Settings space -> default click opens preview while Ctrl+Click & middle-click pin settings centers without disturbing views
      const settingsSpaceBtn = host.querySelector<HTMLButtonElement>('button.rail-space-btn[aria-label^="Settings space"]')!
      assert.ok(settingsSpaceBtn !== null)
      await act(async () => {
        settingsSpaceBtn.click()
      })
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'settings:profiles')?.preview,
        true,
      )
      const modelsBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('.settings-nav .nav-open')).find(
        (btn) => btn.textContent?.includes('Models'),
      )!
      assert.ok(modelsBtn !== undefined)
      await act(async () => {
        modelsBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
      })
      assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'settings:models')?.preview, false)

      const pluginsBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('.settings-nav .nav-open')).find(
        (btn) => btn.textContent?.includes('Plugin Center'),
      )!
      assert.ok(pluginsBtn !== undefined)
      await act(async () => {
        pluginsBtn.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
      })
      assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'settings:plugins')?.preview, false)
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('Omnibox attaches Open badge to open canonical workspace tabs only, exposes Reopen closed tab command, and resolveRightFrameIcon aligns icons', () => {
    const groupedUi = groupUiContributions(NOTES_UI)
    const conv1 = makeConv(1, { title: 'Open Conv', status: 'idle' })
    const conv2 = makeConv(2, { title: 'Working Conv', status: 'working' })
    const ctx: OmniboxDomainBuildContext = {
      activeTarget: { kind: 'conversation', conversationId: 1 },
      activePanel: 'primary',
      activeSurface: resolveOmniboxSurfaceContext({ kind: 'conversation', conversationId: 1 }),
      activeConversation: conv1,
      workbenchOpen: false,
      rightOpen: false,
      sidebarCollapsed: false,
      themePreference: 'dark',
      localePref: 'en',
      quietNotifyEnabled: false,
      conversations: [conv1, conv2],
      background: new Map(),
      profiles: DEFAULT_PROFILES,
      templates: [],
      providers: [],
      credentials: [],
      models: [],
      skills: [],
      nodes: [],
      plugins: [makePlugin('builtin:notes')],
      enabledPluginIds: new Set(['builtin:notes']),
      actions: [],
      pluginConfigCatalog: [],
      groupedUi,
      scopedPluginCommands: [],
      openWorkspaceTabKeys: new Set(['c/1', 'overview', 'screen:builtin:notes/library', 'settings:models']),
      reopenableWorkspaceTab: { key: 'c/3', label: 'Closed Conv 3' },
      locale: 'en',
      t: createWebTranslator('en'),
      setWorkbenchOpen: () => {},
      closeRightStage: () => {},
      reopenLastClosedWorkspaceTab: () => {},
      onInvokePluginCommand: () => {},
      openTargetRaw: () => {},
      openShortcuts: () => {},
      toggleTheme: () => {},
      setLocale: () => {},
      setQuietNotify: async () => {},
    }

    const catalog = collectOmniboxDomainCatalog(ctx)
    const openConvItem = catalog.conversationItems.find((item) => item.id === 'conv:1')
    assert.deepEqual(openConvItem?.statusBadge, { label: 'Open', tone: 'neutral' })

    const closedConvItem = catalog.conversationItems.find((item) => item.id === 'conv:2')
    assert.equal(closedConvItem?.statusBadge, undefined, 'unopened conversation must not carry Open badge')

    const overviewItem = catalog.pageItems.find((item) => item.id === 'builtin:open-overview')
    assert.deepEqual(overviewItem?.statusBadge, { label: 'Open', tone: 'neutral' })

    const overviewArchivedItem = catalog.pageItems.find((item) => item.id === 'builtin:overview-archived')
    assert.equal(overviewArchivedItem?.statusBadge, undefined, 'filtered overview bucket must not carry Open badge')

    const notesScreenItem = catalog.pageItems.find((item) => item.id === 'view:builtin:notes/library')
    assert.deepEqual(notesScreenItem?.statusBadge, { label: 'Open', tone: 'neutral' })

    const modelsPageItem = catalog.pageItems.find((item) => item.id === 'builtin:open-provider-auth')
    assert.deepEqual(modelsPageItem?.statusBadge, { label: 'Open', tone: 'neutral' })

    const modelsDefaultsItem = catalog.pageItems.find((item) => item.id === 'builtin:open-models-defaults')
    assert.equal(modelsDefaultsItem?.statusBadge, undefined, 'models sub-tab must not carry Open badge')

    const assistantStandbyItem = catalog.pageItems.find(
      (item) => item.intent.type === 'navigate' && item.intent.target.kind === 'agent',
    )
    assert.equal(assistantStandbyItem?.statusBadge, undefined, 'agent standby must never carry Open badge')

    // Existing statusBadge on an open canonical item must NEVER be overwritten with "Open".
    const preservedCatalog = collectOmniboxDomainCatalog(ctx, [
      {
        id: 'test-badge-preserve',
        buildPageItems: () => [
          {
            id: 'test:overview-custom-badge',
            kind: 'page',
            scope: 'pages',
            group: 'pages',
            title: 'Custom Overview',
            statusBadge: { label: 'Custom', tone: 'warn' },
            searchTerms: { primary: ['Custom Overview'] },
            intent: { type: 'navigate', target: { kind: 'overview' } },
          },
        ],
      },
    ])
    assert.deepEqual(
      preservedCatalog.pageItems[0]?.statusBadge,
      { label: 'Custom', tone: 'warn' },
      'existing statusBadge must not be overwritten',
    )

    const reopenCmd = catalog.commandItems.find((item) => item.id === 'builtin:reopen-closed-tab')
    assert.ok(reopenCmd !== undefined, 'builtin:reopen-closed-tab exposed when reopenableWorkspaceTab exists')
    assert.equal(reopenCmd?.subtitle, 'Closed Conv 3')

    const withoutClosed = collectOmniboxDomainCatalog({ ...ctx, reopenableWorkspaceTab: null })
    assert.equal(
      withoutClosed.commandItems.some((item) => item.id === 'builtin:reopen-closed-tab'),
      false,
      'builtin:reopen-closed-tab omitted when no reopenable closed tab exists',
    )

    assert.equal(resolveRightFrameIcon({ kind: 'overview' }, groupedUi), 'activity')
    assert.equal(
      resolveRightFrameIcon({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' }, groupedUi),
      'notebook-pen',
    )
    assert.equal(
      resolveRightFrameIcon({ kind: 'screen', pluginId: 'builtin:unknown', screenId: 'missing' }, groupedUi),
      'layout-grid',
    )
    const wbGroupedUi = {
      ...groupedUi,
      workbenchPanels: [
        {
          pluginId: 'builtin:changes',
          spec: { id: 'changes', label: 'Changes', icon: 'file-diff' },
        },
        {
          pluginId: 'sample',
          spec: { id: 'plain', label: 'Plain' },
        },
      ],
    }
    assert.equal(resolveRightFrameIcon({ kind: 'workbench', tab: 'artifacts' }, wbGroupedUi), 'paperclip')
    assert.equal(
      resolveRightFrameIcon({ kind: 'workbench', tab: 'plugin:builtin:changes/changes' }, wbGroupedUi),
      'file-diff',
    )
    assert.equal(
      resolveRightFrameIcon({ kind: 'workbench', tab: 'plugin:sample/plain' }, wbGroupedUi),
      'layers',
    )
  })

  test('async standby commit before SSE delivers new conversation never bounces primaryTarget back and replaces agent tab in-place once SSE arrives', () => {
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Existing Conv' })],
      profiles: DEFAULT_PROFILES,
    })

    // Pin c/1 then open standby [c/1 (pinned), agent:assistant].
    store.actions.pinWorkspaceTab('c/1')
    store.actions.openTarget({ kind: 'agent', profileId: 'assistant' })
    assert.deepEqual(
      store.getWorkspaceTabs().strip.tabs.map((t) => t.key),
      ['c/1', 'agent:assistant'],
    )

    // First send commits conversation #9 BEFORE SSE delivers it in `conversations`.
    store.actions.openTarget(
      { kind: 'conversation', conversationId: 9 },
      { history: 'replace', tabMode: 'pinned', replaceTarget: { kind: 'agent', profileId: 'assistant' } },
    )
    assert.deepEqual(
      store.getPrimaryTarget(),
      { kind: 'conversation', conversationId: 9 },
      'navigating to committed conv #9 before SSE must never bounce back',
    )

    // When SSE delivers conv #9, deferred standby replacement replaces agent:assistant in-place with pinned c/9!
    store.updateLive((s) => ({
      ...s,
      conversations: [...s.conversations, makeConv(9, { title: 'Async Committed', status: 'working' })],
    }))
    const tabs = store.getWorkspaceTabs().strip.tabs
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/9')
    assert.equal(tabs.some((t) => t.key === 'agent:assistant'), false, 'agent:assistant replaced in-place')
    const conv9Tab = tabs.find((t) => t.key === 'c/9')
    assert.ok(conv9Tab !== undefined, 'c/9 mounted after SSE arrival')
    assert.equal(conv9Tab.preview, false, 'committed c/9 is pinned')
  })

  test('WorkspaceTabBar & RightStageTabBar live-sync hollow blue background ring from pluginDocs and contextUsage.compacting', async () => {
    const workflowPanel = {
      pluginId: 'builtin:workflow',
      surface: 'workbench.panel' as const,
      spec: {
        id: 'tasks',
        label: 'Tasks',
        badge: { doc: 'run-badges', byConversationField: 'byConversation' },
      },
    }
    const conv1 = makeConv(1, { title: 'Primary Idle', status: 'idle' })
    const conv2 = makeConv(2, { title: 'Split Idle', status: 'idle' })
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightStage: {
        tabs: [{ kind: 'conversation', conversationId: 2 }],
        activeKey: 'c:2',
        mru: ['c:2'],
      },
      rightCollapsed: false,
      conversations: [conv1, conv2],
      uiContributions: [workflowPanel],
      pluginDocs: {},
      profiles: DEFAULT_PROFILES,
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(
          e(
            HostStoreProviders,
            { value: store },
            e(
              React.Fragment,
              null,
              e(WorkspaceTabBar),
              e(RightStageShell, {
                inline: true,
                activeConversationId: 1,
                renderTargetPane: () => null,
              }),
            ),
          ),
        )
      })

      assert.ok(host.querySelector('[data-tab-key="c/1"] .helmx-status-light-background') === null)
      assert.ok(host.querySelector('[data-tab-key="c:2"] .helmx-status-light-background') === null)

      // Update ONLY pluginDocs (conversations unchanged) -> both workspace tab and right-stage tab light up hollow blue!
      await act(async () => {
        store.updateLive((s) => ({
          ...s,
          pluginDocs: {
            ...s.pluginDocs,
            'builtin:workflow/run-badges': {
              byConversation: {
                '1': { count: 2, tone: 'accent', footerText: '2 running' },
                '2': { count: 1, tone: 'accent', footerText: '1 running' },
              },
            },
          },
        }))
      })

      const wsLight = host.querySelector<HTMLElement>('[data-tab-key="c/1"] .helmx-status-light-background')
      assert.ok(wsLight !== null, 'active workspace tab renders hollow blue background light')
      assert.ok(wsLight.querySelector('.status-dot-background') !== null)
      assert.equal(wsLight.getAttribute('title'), 'Idle · background task: 2 running')

      const rsLight = host.querySelector<HTMLElement>('[data-tab-key="c:2"] .helmx-status-light-background')
      assert.ok(rsLight !== null, 'right-stage tab renders hollow blue background light')
      assert.ok(rsLight.querySelector('.status-dot-background') !== null)
      assert.equal(rsLight.getAttribute('title'), 'Idle · background task: 1 running')

      // Settling badge to neutral clears hollow blue ring on both tab bars immediately.
      await act(async () => {
        store.updateLive((s) => ({
          ...s,
          pluginDocs: {
            ...s.pluginDocs,
            'builtin:workflow/run-badges': {
              byConversation: {
                '1': { count: 2, tone: 'neutral' },
                '2': { count: 1, tone: 'neutral' },
              },
            },
          },
        }))
      })
      assert.ok(host.querySelector('[data-tab-key="c/1"] .helmx-status-light-background') === null)
      assert.ok(host.querySelector('[data-tab-key="c:2"] .helmx-status-light-background') === null)

      // Flipping contextUsage.compacting -> true lights hollow blue ring on workspace tab immediately.
      await act(async () => {
        store.updateLive((s) => ({
          ...s,
          conversations: [
            { ...conv1, contextUsage: { tokens: 2500, compacting: true } },
            conv2,
          ],
        }))
      })
      const compactingLight = host.querySelector<HTMLElement>('[data-tab-key="c/1"] .helmx-status-light-background')
      assert.ok(compactingLight !== null, 'compacting conversation lights hollow blue ring on workspace tab')
      assert.ok(compactingLight.querySelector('.status-dot-background') !== null)
      assert.equal(compactingLight.getAttribute('title'), 'Idle · background task: Compacting context')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('multi-doc screen workspaceTabs: canonical keys, lossless parse, cold-boot re-keying, sidebar MRU restore, and host port openTarget/closeTarget', () => {
    const multiDocUi: HelmxStoreValue['uiContributions'] = [
      {
        pluginId: 'builtin:notes',
        surface: 'screen',
        spec: {
          id: 'library',
          label: { en: 'Notes', 'zh-CN': '笔记' },
          icon: 'book-open',
          workspaceTabs: {
            keyParams: ['vault', 'path'],
            requiredKeyParams: ['path'],
            itemIcon: 'file-text',
            titleParam: 'path',
          },
          client: { module: 'client.tsx', export: 'NotesScreen' },
        },
      },
    ]
    const groupedUi = groupUiContributions(multiDocUi)
    const screens = groupedUi.screens

    // Base vs doc key canonicalization (lexicographic key order, lossless encoding)
    assert.equal(
      targetToWorkspaceTabKey({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { vault: 'work' } }, screens),
      'screen:builtin:notes/library',
      'missing requiredKeyParams falls back to base screen tab key',
    )
    const docTarget: ResolvedTarget = {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { vault: 'my vault', path: 'inbox/hello world.md', extra: 'ignored' },
    }
    const docKey = targetToWorkspaceTabKey(docTarget, screens)
    assert.equal(docKey, 'screen:builtin:notes/library?path=inbox%2Fhello%20world.md&vault=my%20vault')
    assert.equal(screenBaseKey('builtin:notes', 'library'), 'screen:builtin:notes/library')
    assert.equal(isPersistableWorkspaceTabKey(docKey), true)
    assert.deepEqual(parseScreenTabKey(docKey), {
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { path: 'inbox/hello world.md', vault: 'my vault' },
    })
    assert.deepEqual(parseWorkspaceTabKeyToTarget(docKey), {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { path: 'inbox/hello world.md', vault: 'my vault' },
    })
    assert.equal(parseScreenTabKey('screen:builtin:notes/library?'), null, 'trailing empty query is rejected')

    const catalog: WorkspaceTabsCatalog = {
      conversations: [makeConv(1)],
      conversationsLoaded: true,
      plugins: [makePlugin('builtin:notes')],
      pluginsLoaded: true,
      groupedUi,
      profiles: DEFAULT_PROFILES,
      locale: 'en',
      t: createWebTranslator('en'),
    }

    // Fallback label/icon uses titleParam basename & itemIcon; persistedLabel overrides basename for doc tabs
    const itemFromBasename = buildWorkspaceTabItem(docKey, catalog, true)
    assert.equal(itemFromBasename.label, 'hello world.md')
    assert.equal(itemFromBasename.icon, 'file-text')
    const itemFromPersisted = buildWorkspaceTabItem(docKey, catalog, true, 'Hello World')
    assert.equal(itemFromPersisted.label, 'Hello World')
    const itemFromDynamic = buildWorkspaceTabItem(docKey, catalog, true, 'Hello World', {
      title: 'Live Title',
      icon: 'sparkles',
      dirty: true,
    })
    assert.equal(itemFromDynamic.label, 'Live Title')
    assert.equal(itemFromDynamic.icon, 'sparkles')
    assert.equal(itemFromDynamic.dirty, true)

    // Pre-catalog cold deep-link re-keying once screens catalog arrives
    const preCatalog: WorkspaceTabsCatalog = {
      ...catalog,
      pluginsLoaded: false,
      groupedUi: { screens: [], sidebarItems: [] },
    }
    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), docTarget, preCatalog, { mode: 'pinned' })
    assert.equal(state.strip.activeKey, 'screen:builtin:notes/library')
    const rekeyed = rekeyPreCatalogScreenTabs(state, screens)
    assert.equal(rekeyed.rekeyed.get('screen:builtin:notes/library'), docKey)
    assert.equal(rekeyed.state.strip.activeKey, docKey)
    // 真实事件顺序：先 rekey（并迁移侧表），再以重键后的状态对目录做 reconcile
    state = reconcileWorkspaceTabsCatalog(rekeyed.state, catalog)
    assert.deepEqual(state.strip.tabs.map((t) => t.key), [docKey])
    assert.equal(state.strip.activeKey, docKey)

    // resolveSidebarTabTarget prefers MRU open doc tab for a quickEntry screen
    const noteATarget: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'a.md' } }
    const noteBTarget: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'b.md' } }
    let tabState = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), noteATarget, catalog, { mode: 'pinned' })
    tabState = syncWorkspacePrimaryTarget(tabState, noteBTarget, catalog, { mode: 'pinned' })
    const resolvedRail = resolveSidebarTabTarget(
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' },
      tabState,
      screens,
    )
    assert.deepEqual(resolvedRail, noteBTarget, 'sidebar rail click restores MRU open multi-doc tab')

    // Host port forwards openTarget({ tabMode, history }) and closeTarget({ force })
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1)],
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin('builtin:notes')],
      uiContributions: multiDocUi,
    })
    const hostPort = createPluginClientHostPort(store)
    hostPort.openTarget('screen:builtin:notes/library?vault=default&path=a.md', {
      tabMode: 'pinned',
      history: 'push',
    })
    const noteAKey = 'screen:builtin:notes/library?path=a.md&vault=default'
    assert.equal(store.getWorkspaceTabs().strip.activeKey, noteAKey)
    assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === noteAKey)?.preview, false)
    assert.equal(store.pendingHistoryMode, 'push')

    hostPort.closeTarget?.('screen:builtin:notes/library?vault=default&path=a.md', { force: true })
    assert.equal(
      store.getWorkspaceTabs().strip.tabs.some((t) => t.key === noteAKey),
      false,
      'hostPort.closeTarget closes matching multi-doc workspace tab',
    )
    store.dispose()
  })

  test('Activity Rail uses WorkspaceTabs MRU exclusively: restores pinned tabs by MRU and falls back cleanly when tabs are closed or preview-replaced', () => {
    const multiDocUi: HelmxStoreValue['uiContributions'] = [
      {
        pluginId: 'builtin:notes',
        surface: 'sidebar.item',
        spec: {
          id: 'notes-library',
          label: 'Notes Library',
          icon: 'book-open',
          target: 'screen:builtin:notes/library',
          quickEntry: true,
        },
      },
      {
        pluginId: 'builtin:notes',
        surface: 'screen',
        spec: {
          id: 'library',
          label: 'Notes Library',
          icon: 'book-open',
          workspaceTabs: {
            keyParams: ['vault', 'path'],
            requiredKeyParams: ['path'],
            titleParam: 'path',
            itemIcon: 'file-text',
          },
          client: { module: 'client.tsx', export: 'NotesLibraryScreen' },
        },
      },
    ]
    const baseEntry: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' }
    const noteATarget: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'a.md' } }
    const noteBTarget: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'b.md' } }
    const noteCTarget: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'c.md' } }

    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1), makeConv(2)],
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin('builtin:notes')],
      uiContributions: multiDocUi,
    })
    try {
      const screens = store.getGroupedUi().screens
      const resolveNotesEntry = () =>
        resolveSidebarTabTarget(baseEntry, store.getWorkspaceTabs(), screens)

      // 1. Open Note A and Note B (both pinned); MRU returns Note B, closing Note B falls back to surviving Note A
      store.actions.openTarget(noteATarget, { tabMode: 'pinned' })
      store.actions.openTarget(noteBTarget, { tabMode: 'pinned' })
      assert.deepEqual(resolveNotesEntry(), noteBTarget)

      store.actions.closeWorkspaceTab('screen:builtin:notes/library?path=b.md')
      assert.deepEqual(resolveNotesEntry(), noteATarget)

      // 2. Closing all workspace tabs -> clicking Notes rail lands cleanly on All Notes base view
      store.actions.closeAllWorkspaceTabs()
      assert.deepEqual(
        resolveNotesEntry(),
        baseEntry,
        'clicking sidebar Notes entry after closing all tabs opens clean All Notes list instead of last closed note',
      )

      // 3. Explicit preview Note C replaced by explicit preview c/1 -> clicking Notes rail opens clean All Notes base view
      store.actions.openTarget(noteCTarget, { tabMode: 'preview' })
      assert.deepEqual(resolveNotesEntry(), noteCTarget)
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'preview' })
      assert.deepEqual(
        resolveNotesEntry(),
        baseEntry,
        'once explicit preview Note C is replaced, clicking Notes rail opens clean base view',
      )

      // 4. Pinned Note C closed in background while viewing pinned c/1 -> clicking Notes rail opens clean base view
      store.actions.openTarget(noteCTarget, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'pinned' })
      store.actions.closeWorkspaceTab('screen:builtin:notes/library?path=c.md')
      assert.deepEqual(resolveNotesEntry(), baseEntry)

      // 5. Conversations space Rail follows the same WorkspaceTabs MRU contract
      store.actions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'profiles' }, { tabMode: 'pinned' })
      store.actions.openSpace('conversations')
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 }, 'restores MRU pinned conversation c/2')

      // Closing c/2 and returning from settings falls back to surviving pinned c/1
      store.actions.closeWorkspaceTab('c/2')
      store.actions.openSpace('settings')
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'profiles' })
      store.actions.openSpace('conversations')
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 }, 'falls back to surviving pinned conversation c/1')

      // Closing all conversation tabs while in settings -> openSpace('conversations') lands on clean agent standby
      store.actions.openSpace('settings')
      store.actions.closeWorkspaceTab('c/1')
      store.actions.openSpace('conversations')
      assert.deepEqual(
        store.getPrimaryTarget(),
        { kind: 'agent', profileId: 'assistant' },
        'after closing all conversation tabs, clicking conversations rail opens clean standby default',
      )
    } finally {
      store.dispose()
    }
  })

  test('screen dynamic statusTone/statusLabel maps cleanly onto WorkspaceTabs and RightStageShell tabs (including null clear & hidden Activity updates)', async () => {
    const multiDocUi = [
      {
        pluginId: 'ext:term',
        surface: 'screen' as const,
        spec: {
          id: 'workspace',
          label: { en: 'Terminal', 'zh-CN': '终端' },
          icon: 'terminal',
          workspaceTabs: {
            keyParams: ['session'],
            requiredKeyParams: ['session'],
            itemIcon: 'terminal',
            titleParam: 'session',
          },
          client: { module: 'client.tsx', export: 'TerminalScreen' },
        },
      },
    ]
    const groupedUi = groupUiContributions(multiDocUi)
    const catalog: WorkspaceTabsCatalog = {
      conversations: [],
      conversationsLoaded: true,
      plugins: [makePlugin('ext:term')],
      pluginsLoaded: true,
      groupedUi,
      profiles: DEFAULT_PROFILES,
      locale: 'zh-CN',
      t: createWebTranslator('zh-CN'),
    }

    const tabKey = 'screen:ext:term/workspace?session=s1'

    // 1. Pure buildWorkspaceTabItem & applyWorkspaceTabDynamicMeta
    const workingItem = buildWorkspaceTabItem(tabKey, catalog, false, undefined, {
      title: 'bash',
      statusTone: 'working',
      statusLabel: '工作中',
    })
    assert.equal(workingItem.statusTone, 'working')
    assert.equal(workingItem.statusLabel, '工作中')

    const clearedItem = buildWorkspaceTabItem(tabKey, catalog, false, undefined, {
      title: 'bash',
      statusTone: null,
      statusLabel: '工作中',
    })
    assert.equal(clearedItem.statusTone, undefined)
    assert.equal(clearedItem.statusLabel, undefined)

    let state = syncWorkspacePrimaryTarget(
      createEmptyWorkspaceTabsState(),
      { kind: 'screen', pluginId: 'ext:term', screenId: 'workspace', params: { session: 's1' } },
      catalog,
      { mode: 'pinned' },
    )
    state = applyWorkspaceTabDynamicMeta(
      state,
      tabKey,
      { title: 'bash', statusTone: 'working', statusLabel: '工作中' },
      catalog,
    )
    assert.equal(state.strip.tabs[0]?.statusTone, 'working')
    assert.equal(state.strip.tabs[0]?.statusLabel, '工作中')

    state = applyWorkspaceTabDynamicMeta(
      state,
      tabKey,
      { title: 'bash', statusTone: null },
      catalog,
    )
    assert.equal(state.strip.tabs[0]?.statusTone, undefined, 'null statusTone clears existing TabStripItem.statusTone')
    assert.equal(state.strip.tabs[0]?.statusLabel, undefined)

    // 2. Pure buildRightStageTabStripItems for screen frames
    const rightScreenFrame = {
      kind: 'screen' as const,
      pluginId: 'ext:term',
      screenId: 'workspace',
      params: { session: 's1' },
    }
    const rightScreenKey = 'views:ext:term/workspace'
    const rightMetaMap = new Map<string, ScreenTabMetaUpdate>([
      [rightScreenKey, { title: 'zsh', statusTone: 'blocked', statusLabel: '等待输入' }],
    ])
    const rightItems = buildRightStageTabStripItems({
      rightStage: { tabs: [rightScreenFrame], activeKey: rightScreenKey, mru: [rightScreenKey] },
      conversations: [],
      dynamicMetaByKey: rightMetaMap,
      groupedUi,
      locale: 'zh-CN',
      t: createWebTranslator('zh-CN'),
    })
    assert.equal(rightItems[0]?.label, 'zsh')
    assert.equal(rightItems[0]?.statusTone, 'blocked')
    assert.equal(rightItems[0]?.statusLabel, '等待输入')

    rightMetaMap.set(rightScreenKey, { title: 'zsh', statusTone: null })
    const clearedRightItems = buildRightStageTabStripItems({
      rightStage: { tabs: [rightScreenFrame], activeKey: rightScreenKey, mru: [rightScreenKey] },
      conversations: [],
      dynamicMetaByKey: rightMetaMap,
      groupedUi,
      locale: 'zh-CN',
      t: createWebTranslator('zh-CN'),
    })
    assert.equal(clearedRightItems[0]?.statusTone, undefined)
    assert.equal(clearedRightItems[0]?.statusLabel, undefined)

    // 3. RightStageShell DOM integration: preserves & updates screen tab statusTone across <Activity mode="hidden">
    let pushRightMeta: ((meta: ScreenTabMetaUpdate) => void) | null = null
    const store = makeTestStore({
      localePreference: 'zh-CN',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1)],
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin('ext:term')],
      uiContributions: multiDocUi,
      rightStage: {
        tabs: [
          rightScreenFrame,
          { kind: 'overview' },
        ],
        activeKey: rightScreenKey,
        mru: [rightScreenKey, 'overview'],
      },
      rightCollapsed: false,
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(
          e(
            HostStoreProviders,
            { value: store },
            e(
              TooltipProvider,
              null,
              e(RightStageShell, {
                inline: true,
                activeConversationId: 1,
                renderTargetPane: (target, options) => {
                  if (target.kind === 'screen') {
                    pushRightMeta = options?.onTabMetaChange ?? null
                  }
                  return e('div', { 'data-right-pane': target.kind }, target.kind)
                },
              }),
            ),
          ),
        )
      })
      await flushMicrotasks()

      const rightTab = () =>
        host.querySelector<HTMLElement>(`.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="${rightScreenKey}"]`)

      await act(async () => {
        pushRightMeta?.({ title: 'zsh', statusTone: 'working' as StatusLightTone, statusLabel: '工作中' })
      })
      assert.ok(rightTab()?.querySelector('.helmx-tab-strip-status[data-tone="working"]') !== null)
      assert.equal(rightTab()?.querySelector('.helmx-tab-strip-status')?.getAttribute('title'), '工作中')

      // Switch right-stage active tab to overview (screen enters <Activity mode="hidden">)
      await act(async () => {
        store.actions.activateRightTab('overview')
      })
      assert.ok(
        rightTab()?.querySelector('.helmx-tab-strip-status[data-tone="working"]') !== null,
        'right-stage screen statusTone survives <Activity mode="hidden">',
      )

      // Update while hidden -> done, then null -> cleared
      await act(async () => {
        pushRightMeta?.({ title: 'zsh', statusTone: 'done', statusLabel: '已完成' })
      })
      assert.ok(rightTab()?.querySelector('.helmx-tab-strip-status[data-tone="done"]') !== null)

      await act(async () => {
        pushRightMeta?.({ title: 'zsh', statusTone: null })
      })
      assert.ok(
        rightTab()?.querySelector('.helmx-tab-strip-status') === null,
        'null statusTone clears right-stage tab StatusLight dot',
      )
    } finally {
      act(() => root.unmount())
      host.remove()
      store.dispose()
    }
  })

  test('declarative workspaceTabs.itemStatus projects live SSE pluginDocs status lights onto unvisited/background tabs, suppresses done when active, and avoids redundant scene persistence', async () => {
    const TERMINAL_ITEM_STATUS_UI: typeof NOTES_UI = [
      {
        pluginId: 'ext:runner',
        surface: 'screen',
        spec: {
          id: 'workspace',
          label: { en: 'Runner', 'zh-CN': '运行器' },
          icon: 'terminal',
          workspaceTabs: {
            keyParams: ['id'],
            requiredKeyParams: ['id'],
            itemIcon: 'terminal',
            titleParam: 'id',
            itemStatus: {
              doc: 'summary',
              itemsField: 'terminals',
              keyParam: 'id',
            },
          },
        },
      },
    ]

    const conv1 = makeConv(1, { title: 'Main Chat' })
    const store = makeTestStore({
      locale: 'zh-CN',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [conv1],
      plugins: [makePlugin('ext:runner')],
      uiContributions: TERMINAL_ITEM_STATUS_UI,
      profiles: DEFAULT_PROFILES,
      pluginDocs: {
        'ext:runner/summary': {
          terminals: [
            { id: 'job-1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
          ],
        },
      },
    })

    const pushSummaryDoc = (terminals: ReadonlyArray<Record<string, unknown>>): void => {
      store.updateLive((s) => ({
        ...s,
        pluginDocs: {
          ...s.pluginDocs,
          'ext:runner/summary': { terminals },
        },
      }))
    }

    try {
      // Open doc tab job-1 as pinned, then immediately return to c/1 (simulate unvisited/background tab with zero dynamicMeta!)
      store.actions.openTarget(
        { kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace', params: { id: 'job-1' } },
        { tabMode: 'pinned' },
      )
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })

      const tabKey = 'screen:ext:runner/workspace?id=job-1'
      const getTab = () => store.getWorkspaceTabs().strip.tabs.find((t) => t.key === tabKey)

      // 1. Background tab reflects live doc statusTone='working' without any mounted <Screen> reporting dynamicMeta!
      assert.equal(getTab()?.statusTone, 'working')
      assert.equal(getTab()?.statusLabel, '工作中')

      // Even if stale dynamicMeta.statusTone exists from an earlier visit, loaded doc status is authoritative
      store.setWorkspaceTabDynamicMeta(tabKey, { title: 'Build Job', statusTone: 'failed', statusLabel: '旧异常' })
      assert.equal(getTab()?.label, 'Build Job')
      assert.equal(getTab()?.statusTone, 'working', 'live itemStatus doc wins over stale dynamicMeta.statusTone')

      // 2. Live pluginDocs update transitions background tab from working -> done without clicking into it!
      pushSummaryDoc([
        { id: 'job-1', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } },
      ])
      assert.equal(getTab()?.statusTone, 'done')
      assert.equal(getTab()?.statusLabel, '已完成')

      // 3. Clicking into job-1 (isActive === true) suppresses green 'done' dot immediately (matches Conversation tabs!)
      store.actions.openTarget({
        kind: 'screen',
        pluginId: 'ext:runner',
        screenId: 'workspace',
        params: { id: 'job-1' },
      })
      assert.equal(getTab()?.statusTone, undefined, 'active tab suppresses done dot immediately')
      assert.equal(getTab()?.statusLabel, undefined)

      // 4. While active, 'blocked' / 'working' / 'failed' STILL show cleanly!
      pushSummaryDoc([
        { id: 'job-1', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
      ])
      assert.equal(getTab()?.statusTone, 'blocked')
      assert.equal(getTab()?.statusLabel, '待确认')

      // 5. Transition to calm (statusTone: null) clears status light completely
      pushSummaryDoc([{ id: 'job-1', statusTone: null }])
      assert.equal(getTab()?.statusTone, undefined)
      assert.equal(getTab()?.statusLabel, undefined)
    } finally {
      store.dispose()
    }
  })

  test('directory base tab aggregates workspaceTabs.itemStatus excluding viewed doc item, and single-page screen tab projects sidebarItem.badge onto [N] TabCountButton', async () => {
    const MIXED_SCREEN_UI: typeof NOTES_UI = [
      {
        pluginId: 'ext:runner',
        surface: 'sidebar.item',
        spec: {
          id: 'runner',
          label: { en: 'Runner', 'zh-CN': '运行器' },
          icon: 'terminal',
          target: 'screen:ext:runner/workspace',
          quickEntry: true,
        },
      },
      {
        pluginId: 'ext:runner',
        surface: 'screen',
        spec: {
          id: 'workspace',
          label: { en: 'Runner', 'zh-CN': '运行器' },
          icon: 'terminal',
          workspaceTabs: {
            keyParams: ['id'],
            requiredKeyParams: ['id'],
            itemIcon: 'terminal',
            titleParam: 'id',
            itemStatus: {
              doc: 'summary',
              itemsField: 'terminals',
              keyParam: 'id',
            },
          },
        },
      },
      {
        pluginId: 'ext:monitor',
        surface: 'sidebar.item',
        spec: {
          id: 'monitor',
          label: { en: 'Monitor', 'zh-CN': '监控' },
          icon: 'activity',
          target: 'screen:ext:monitor/dashboard',
          badge: {
            doc: 'alerts',
            countField: 'count',
            toneField: 'tone',
            dotField: 'running',
            summaryField: 'summary',
          },
        },
      },
      {
        pluginId: 'ext:monitor',
        surface: 'screen',
        spec: {
          id: 'dashboard',
          label: { en: 'Monitor', 'zh-CN': '监控' },
          icon: 'activity',
        },
      },
    ]

    const conv1 = makeConv(1, { title: 'Main Chat' })
    const store = makeTestStore({
      locale: 'zh-CN',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [conv1],
      plugins: [makePlugin('ext:runner'), makePlugin('ext:monitor')],
      uiContributions: MIXED_SCREEN_UI,
      profiles: DEFAULT_PROFILES,
      pluginDocs: {
        'ext:runner/summary': {
          terminals: [
            { id: 'job-1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
            { id: 'job-2', statusTone: 'idle', statusLabel: { en: 'Offline', 'zh-CN': '离线' } },
          ],
        },
        'ext:monitor/alerts': { count: 0, running: false },
      },
    })

    const pushDoc = (docKey: string, value: unknown): void => {
      store.updateLive((s) => ({
        ...s,
        pluginDocs: { ...s.pluginDocs, [docKey]: value },
      }))
    }

    try {
      // Pin the multi-doc directory root tab alongside c/1, then return to c/1
      store.actions.openTarget(
        { kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace' },
        { tabMode: 'pinned' },
      )
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })

      const dirKey = 'screen:ext:runner/workspace'
      const getTab = (k: string) => store.getWorkspaceTabs().strip.tabs.find((t) => t.key === k)

      // 1. Background directory tab aggregates highest-priority live itemStatus ('working'), ignoring 'idle'
      assert.equal(getTab(dirKey)?.statusTone, 'working')
      assert.equal(getTab(dirKey)?.statusLabel, '工作中')
      assert.equal(
        resolveBackgroundTabsStatusLight(
          store.getWorkspaceTabs().strip.tabs,
          store.getWorkspaceTabs().strip.activeKey,
        )?.statusTone,
        'working',
        'mobile [N] TabCountButton surfaces background directory tab status',
      )

      // 2. Open job-1 as active doc tab -> background directory tab excludes job-1 (now calm!)
      store.actions.openTarget(
        { kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace', params: { id: 'job-1' } },
        { tabMode: 'pinned' },
      )
      assert.equal(getTab(dirKey)?.statusTone, undefined, 'background directory tab excludes currently active doc item')
      assert.equal(
        resolveBackgroundTabsStatusLight(
          store.getWorkspaceTabs().strip.tabs,
          store.getWorkspaceTabs().strip.activeKey,
        ),
        null,
        'mobile [N] stays calm when the only working item is the active tab',
      )

      // 3. Another unviewed item job-2 becomes blocked -> background directory tab + [N] both light blocked!
      pushDoc('ext:runner/summary', {
        terminals: [
          { id: 'job-1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
          { id: 'job-2', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
        ],
      })
      assert.equal(getTab(dirKey)?.statusTone, 'blocked')
      assert.equal(
        resolveBackgroundTabsStatusLight(
          store.getWorkspaceTabs().strip.tabs,
          store.getWorkspaceTabs().strip.activeKey,
        )?.statusTone,
        'blocked',
      )

      // 4. Active directory root tab suppresses green 'done' while still showing non-done states
      pushDoc('ext:runner/summary', {
        terminals: [{ id: 'job-2', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } }],
      })
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace' })
      assert.equal(getTab(dirKey)?.statusTone, undefined, 'active directory tab suppresses green done dot')

      // 5. Single-page plugin screen tab projects sidebarItem.badge reactively on SSE pluginDocs update
      const monitorKey = 'screen:ext:monitor/dashboard'
      store.actions.openTarget(
        { kind: 'screen', pluginId: 'ext:monitor', screenId: 'dashboard' },
        { tabMode: 'pinned' },
      )
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
      assert.equal(getTab(monitorKey)?.statusTone, undefined)

      pushDoc('ext:monitor/alerts', {
        count: 2,
        tone: 'error',
        summary: { en: '2 alerts', 'zh-CN': '2 条告警' },
      })
      assert.equal(getTab(monitorKey)?.statusTone, 'failed')
      assert.equal(getTab(monitorKey)?.statusLabel, '2 条告警')
      assert.equal(
        resolveBackgroundTabsStatusLight(
          store.getWorkspaceTabs().strip.tabs,
          store.getWorkspaceTabs().strip.activeKey,
        )?.statusTone,
        'failed',
        'single-page badge error outranks background directory done on [N]',
      )

      // 6. Missing doc discovery covers both directory base tabs and single-page badge tabs
      const missingDocs = collectMissingWorkspaceTabStatusDocs(
        store.getWorkspaceTabs().strip.tabs,
        store.getGroupedUi().screens,
        {},
        store.getGroupedUi().sidebarItems,
      )
      assert.deepEqual(
        missingDocs.map((ref) => `${ref.pluginId}/${ref.doc}`).sort(),
        ['ext:monitor/alerts', 'ext:runner/summary'],
      )
    } finally {
      store.dispose()
    }
  })

  test('desktop multi-doc base directory turns into pinned child doc in-place, respects explicit directory pin, and Activity Rail returns to directory only when sidebar is expanded', async () => {
    const MULTI_DOC_NOTES_UI: HelmxStoreValue['uiContributions'] = [
      {
        pluginId: 'builtin:notes',
        surface: 'sidebar.item',
        spec: {
          id: 'notes-entry',
          label: { en: 'Notes Library', 'zh-CN': '笔记库' },
          icon: 'book-open',
          target: 'screen:builtin:notes/library',
          quickEntry: true,
        },
      },
      {
        pluginId: 'builtin:notes',
        surface: 'screen',
        spec: {
          id: 'library',
          label: { en: 'Notes Library', 'zh-CN': '笔记库' },
          icon: 'book-open',
          workspaceTabs: {
            keyParams: ['vault', 'path'],
            requiredKeyParams: ['path'],
            itemIcon: 'file-text',
            titleParam: 'path',
          },
          client: { module: 'client.tsx', export: 'NotesScreen' },
        },
      },
    ]
    const conv1 = makeConv(1, { title: 'Main Chat' })
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [conv1],
      plugins: [makePlugin('builtin:notes')],
      uiContributions: MULTI_DOC_NOTES_UI,
      profiles: DEFAULT_PROFILES,
    })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      // Pin c/1 first so subsequent preview opens open alongside c/1
      store.actions.pinWorkspaceTab('c/1')

      // 1. Desktop: open Notes base directory (preview), then open a child note with explicit tabMode='pinned'
      store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' })
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => t.key),
        ['c/1', 'screen:builtin:notes/library'],
      )
      store.actions.openTarget(
        {
          kind: 'screen',
          pluginId: 'builtin:notes',
          screenId: 'library',
          params: { vault: 'default', path: 'guide/intro.md' },
        },
        { tabMode: 'pinned' },
      )
      const introKey = 'screen:builtin:notes/library?path=guide%2Fintro.md&vault=default'
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => t.key),
        ['c/1', introKey],
        'unpinned multi-doc base directory is replaced in-place even when child opens pinned',
      )
      assert.equal(store.getWorkspaceTabs().strip.tabs[1]?.preview, false)

      // 2. If user explicitly pins the base directory, drilling into a child keeps the pinned directory tab open
      store.actions.openTarget(
        { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' },
        { tabMode: 'pinned' },
      )
      store.actions.openTarget(
        {
          kind: 'screen',
          pluginId: 'builtin:notes',
          screenId: 'library',
          params: { vault: 'default', path: 'guide/second.md' },
        },
        { tabMode: 'pinned' },
      )
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'screen:builtin:notes/library'),
        true,
        'explicitly pinned base directory stays open',
      )

      // 3. Sidebar Activity Rail quickEntry:
      //    - When sidebar is collapsed and user is on a child doc, clicking rail icon expands sidebar without navigating away;
      //    - When sidebar is expanded and user is on a child doc, clicking rail icon returns to the base directory!
      store.actions.setSidebarCollapsed(true)
      await act(async () => {
        root.render(
          <HostStoreProviders value={store}>
            <TooltipProvider>
              <ScreenSidebarSlotProvider>
                <Sidebar
                  drawerMode={false}
                  drawerOpen={false}
                  onClose={() => {}}
                />
                <WorkspaceTabBar />
              </ScreenSidebarSlotProvider>
            </TooltipProvider>
          </HostStoreProviders>,
        )
      })

      const notesRailBtn = host.querySelector<HTMLButtonElement>('.rail-quick-btn')!
      assert.ok(notesRailBtn !== null)
      // Clicking while collapsed does not navigate away (when no plugin sidebar claim is mounted, expands only if claimed; still stays on child doc!)
      const beforeTarget = store.getLocationState().primaryTarget
      await act(async () => {
        notesRailBtn.click()
      })
      assert.deepEqual(store.getLocationState().primaryTarget, beforeTarget)

      // Expand sidebar -> clicking Notes rail icon while on a child doc returns to base directory!
      await act(async () => {
        store.actions.setSidebarCollapsed(false)
      })
      await act(async () => {
        notesRailBtn.click()
      })
      assert.deepEqual(store.getLocationState().primaryTarget, {
        kind: 'screen',
        pluginId: 'builtin:notes',
        screenId: 'library',
      })
    } finally {
      act(() => root.unmount())
      host.remove()
      store.dispose()
    }
  })

  test('replaceWorkspaceTab invariants: reflexive target update, preview/pinned preservation, dedupe merge, and never pollutes recentlyClosed', () => {
    const notesScreen = {
      pluginId: 'builtin:notes',
      surface: 'screen' as const,
      spec: {
        id: 'library',
        label: 'Notes',
        workspaceTabs: { keyParams: ['path'], requiredKeyParams: ['path'], titleParam: 'path' },
      },
    }
    const catalog = makeCatalog({
      conversations: [makeConv(1, { title: 'Pinned Conv', status: 'idle' })],
      plugins: [{ id: 'builtin:notes', enabled: true, status: 'active' } as PluginSummary],
      groupedUi: { screens: [notesScreen], sidebarItems: [] },
    })

    // 1. Multi-tab preview slot replaced with clean target stays preview
    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), { kind: 'conversation', conversationId: 1 }, catalog, { mode: 'pinned' })
    state = syncWorkspacePrimaryTarget(state, { kind: 'agent', profileId: 'assistant' }, catalog)
    assert.deepEqual(state.strip.tabs.map((t) => [t.key, t.preview]), [['c/1', false], ['agent:assistant', true]])

    state = replaceWorkspaceTab(state, 'agent:assistant', { kind: 'agent', profileId: 'coder' }, catalog)
    assert.deepEqual(
      state.strip.tabs.map((t) => [t.key, t.preview]),
      [['c/1', false], ['agent:coder', true]],
      'replacing clean preview standby keeps preview: true',
    )

    // 2. Reflexive replacement (fromKey === toKey) updates targetByKey params without deleting the entry
    state = replaceWorkspaceTab(state, 'agent:coder', { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv' }, catalog)
    assert.deepEqual(state.targetByKey['agent:coder'], { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv' })

    // 3. Pinned slot replaced with another target preserves pinned state and never enters recentlyClosed
    state = syncWorkspacePrimaryTarget(
      state,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'old.md' } },
      catalog,
      { mode: 'pinned' },
    )
    const renamed = replaceWorkspaceTab(
      state,
      'screen:builtin:notes/library?path=old.md',
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'new.md' } },
      catalog,
    )
    assert.equal(renamed.strip.tabs.some((t) => t.key === 'screen:builtin:notes/library?path=old.md'), false)
    const newDocTab = renamed.strip.tabs.find((t) => t.key === 'screen:builtin:notes/library?path=new.md')
    assert.equal(newDocTab?.preview, false, 'inherits pinned state from replaced pinned tab')
    assert.equal(
      renamed.recentlyClosed.some((entry) => entry.key === 'screen:builtin:notes/library?path=old.md'),
      false,
      'in-place identity replacement must never push replaced key into recentlyClosed',
    )

    // 4. Target already open as preview while source is pinned -> closes source and promotes target to pinned
    let mix = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), { kind: 'conversation', conversationId: 1 }, catalog, { mode: 'pinned' })
    mix = syncWorkspacePrimaryTarget(mix, { kind: 'agent', profileId: 'assistant' }, catalog, { mode: 'pinned' })
    mix = syncWorkspacePrimaryTarget(mix, { kind: 'agent', profileId: 'coder' }, catalog)
    assert.deepEqual(mix.strip.tabs.map((t) => [t.key, t.preview]), [['c/1', false], ['agent:assistant', false], ['agent:coder', true]])
    const merged = replaceWorkspaceTab(mix, 'agent:assistant', { kind: 'agent', profileId: 'coder' }, catalog)
    assert.deepEqual(merged.strip.tabs.map((t) => [t.key, t.preview]), [['c/1', false], ['agent:coder', false]])
    assert.equal(merged.strip.activeKey, 'agent:coder')
  })

  test('standby draft auto-pin, sole standby clean replacement vs dirty protection, right-stage migration, and narrow mobile scoped preview', () => {
    const origMatchMedia = window.matchMedia
    let narrowViewport = false
    window.matchMedia = ((query: string): MediaQueryList => ({
      matches: query.includes('max-width') ? narrowViewport : !narrowViewport,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList) as typeof window.matchMedia
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'agent', profileId: 'assistant' },
      conversations: [makeConv(1, { title: 'Existing Conv', status: 'idle' }), makeConv(2, { title: 'Second Conv', status: 'idle' })],
      profiles: DEFAULT_PROFILES,
    })
    try {
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['agent:assistant'])

      // Attach companion right stage to agent:assistant and replace via replaceTarget -> migrates right stage!
      store.actions.openRightConversation(2)
      assert.equal(store.getRightStage().tabs.length, 1)
      store.actions.openTarget(
        { kind: 'agent', profileId: 'coder' },
        { history: 'replace', replaceTarget: { kind: 'agent', profileId: 'assistant' } },
      )
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['agent:coder'])
      assert.equal(store.getRightStage().tabs.length, 1, 'companion right stage migrates to replacement standby tab')

      // Navigating from clean sole agent:coder to existing c/1 (even pinned!) replaces agent:coder with zero orphan
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'pinned' })
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['c/1'])

      // Multi-tab clean preview standby -> typing standby draft immediately auto-pins via subscribeStandbyDrafts
      store.actions.openTarget({ kind: 'agent', profileId: 'assistant' })
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [['c/1', false], ['agent:assistant', true]],
      )
      updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), { text: 'unsent draft' })
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [['c/1', false], ['agent:assistant', false]],
        'typing standby draft auto-pins agent:assistant preview tab',
      )

      // Navigating to c/2 keeps dirty pinned agent:assistant intact
      store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['c/1', 'agent:assistant', 'c/2'])
      store.dispose()

      // 2. Sole standby carrying a draft (or partial-send conversationId anchor) is NEVER wiped when clicking c/1
      resetStandbyDrafts()
      const dirtySoleStore = makeTestStore({
        locale: 'en',
        primaryTarget: { kind: 'agent', profileId: 'assistant' },
        conversations: [makeConv(1, { title: 'Existing Conv', status: 'idle' })],
        profiles: DEFAULT_PROFILES,
      })
      updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), {
        text: '',
        conversationId: 77,
      })
      dirtySoleStore.actions.openTarget({ kind: 'conversation', conversationId: 1 })
      assert.deepEqual(
        dirtySoleStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.fixed, t.preview]),
        [['agent:assistant', false, false], ['c/1', false, false]],
        'dirty sole standby tab is protected and relaxes to pinned when opening c/1',
      )
      dirtySoleStore.dispose()

      // 2b. Desktop multi-doc base directories do not overwrite other plugins' base directories, and
      //     pre-catalog cold boot demotes base directory once screens arrive so child drill-down replaces it cleanly.
      const multiDocTwoPluginsUi: HelmxStoreValue['uiContributions'] = [
        {
          pluginId: 'builtin:notes',
          surface: 'screen',
          spec: {
            id: 'library',
            label: 'Notes',
            icon: 'book-open',
            workspaceTabs: { keyParams: ['path'], requiredKeyParams: ['path'], titleParam: 'path' },
            client: { module: 'client.tsx', export: 'NotesScreen' },
          },
        },
        {
          pluginId: 'builtin:terminal',
          surface: 'screen',
          spec: {
            id: 'main',
            label: 'Terminal',
            icon: 'terminal',
            workspaceTabs: { keyParams: ['id'], requiredKeyParams: ['id'], titleParam: 'id' },
            client: { module: 'client.tsx', export: 'TerminalScreen' },
          },
        },
      ]
      const multiDocStore = makeTestStore({
        locale: 'en',
        primaryTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' },
        conversations: [makeConv(1)],
        profiles: DEFAULT_PROFILES,
        plugins: [makePlugin('builtin:notes'), makePlugin('builtin:terminal')],
        uiContributions: [],
      })
      // Cold boot before screens catalog arrives -> temporarily pinned until catalog arrives
      assert.deepEqual(
        multiDocStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [['screen:builtin:notes/library', false]],
      )
      // Once screens catalog loads, unpinned pre-catalog multi-doc base directory demotes to preview
      multiDocStore.updateLive((s) => ({
        ...s,
        uiContributions: multiDocTwoPluginsUi,
      }))
      assert.deepEqual(
        multiDocStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [['screen:builtin:notes/library', true]],
        'pre-catalog multi-doc base directory demotes to preview once screens catalog arrives',
      )
      // Opening another multi-doc plugin base directory does NOT overwrite Notes base directory
      multiDocStore.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal', screenId: 'main' })
      assert.deepEqual(
        multiDocStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [
          ['screen:builtin:notes/library', true],
          ['screen:builtin:terminal/main', true],
        ],
        'multi-doc base directories never overwrite another plugin base directory',
      )
      // Drilling from Terminal base into a terminal child doc replaces Terminal base in-place
      multiDocStore.actions.openTarget({
        kind: 'screen',
        pluginId: 'builtin:terminal',
        screenId: 'main',
        params: { id: 'term-1' },
      })
      assert.deepEqual(
        multiDocStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [
          ['screen:builtin:notes/library', true],
          ['screen:builtin:terminal/main?id=term-1', false],
        ],
      )
      multiDocStore.dispose()

      // 2c. Cold-boot single-page view demotes to preview once screens catalog arrives, replaces in-place within
      //     the views family without disturbing settings or multi-doc base previews, while quickEntry single-page stays pinned.
      const singlePageViewsUi: HelmxStoreValue['uiContributions'] = [
        {
          pluginId: 'builtin:triggers',
          surface: 'screen',
          spec: {
            id: 'manager',
            label: 'Triggers',
            icon: 'clock',
            client: { module: 'client.tsx', export: 'TriggersScreen' },
          },
        },
        {
          pluginId: 'builtin:workflow',
          surface: 'screen',
          spec: {
            id: 'library',
            label: 'Workflows',
            icon: 'workflow',
            client: { module: 'client.tsx', export: 'WorkflowScreen' },
          },
        },
        {
          pluginId: 'ext:quick',
          surface: 'screen',
          spec: {
            id: 'board',
            label: 'Quick Board',
            icon: 'layout-grid',
            client: { module: 'client.tsx', export: 'QuickBoardScreen' },
          },
        },
        {
          pluginId: 'ext:quick',
          surface: 'sidebar.item',
          spec: {
            id: 'board-nav',
            label: 'Quick Board',
            icon: 'layout-grid',
            target: 'screen:ext:quick/board',
            quickEntry: true,
          },
        },
      ]
      const groupedSinglePage = groupUiContributions(singlePageViewsUi)
      assert.equal(
        isAutoReplaceableNavTarget(
          { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' },
          groupedSinglePage.screens,
          groupedSinglePage.sidebarItems,
        ),
        true,
        'regular single-page view is auto-replaceable preview',
      )
      assert.equal(
        isAutoReplaceableNavTarget(
          { kind: 'screen', pluginId: 'ext:quick', screenId: 'board' },
          groupedSinglePage.screens,
          groupedSinglePage.sidebarItems,
        ),
        false,
        'quickEntry single-page screen stays pinned by default',
      )
      const coldViewStore = makeTestStore({
        locale: 'en',
        primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' },
        conversations: [makeConv(1)],
        profiles: DEFAULT_PROFILES,
        plugins: [makePlugin('builtin:triggers'), makePlugin('builtin:workflow'), makePlugin('ext:quick')],
        uiContributions: [],
      })
      assert.deepEqual(
        coldViewStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [['screen:builtin:triggers/manager', false]],
      )
      coldViewStore.updateLive((s) => ({
        ...s,
        uiContributions: singlePageViewsUi,
      }))
      assert.deepEqual(
        coldViewStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [['screen:builtin:triggers/manager', true]],
        'pre-catalog single-page view demotes to preview once screens catalog arrives',
      )
      coldViewStore.actions.openTarget({ kind: 'profiles' })
      coldViewStore.actions.openTarget({ kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' })
      assert.deepEqual(
        coldViewStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [
          ['screen:builtin:workflow/library', true],
          ['settings:profiles', true],
        ],
        'switching views replaces views preview in-place without disturbing settings preview',
      )
      coldViewStore.actions.openTarget({ kind: 'screen', pluginId: 'ext:quick', screenId: 'board' })
      assert.deepEqual(
        coldViewStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [
          ['screen:builtin:workflow/library', true],
          ['screen:ext:quick/board', false],
          ['settings:profiles', true],
        ],
        'quickEntry single-page app opens pinned without disturbing views or settings previews',
      )
      coldViewStore.dispose()

      // 3. Narrow mobile (<= 860px): agent:* is auto-replaceable; clean standby replaces in-place without accumulating,
      //    while dirty standby stays pinned in [N]
      resetStandbyDrafts()
      assert.equal(isAutoReplaceableNavTarget({ kind: 'agent', profileId: 'assistant' }), true)
      narrowViewport = true
      const mobileStore = makeTestStore({
        locale: 'en',
        primaryTarget: { kind: 'conversation', conversationId: 1 },
        conversations: [makeConv(1, { title: 'Mobile Conv', status: 'idle' }), makeConv(2, { title: 'Mobile Conv 2', status: 'idle' })],
        profiles: DEFAULT_PROFILES,
      })
      mobileStore.actions.openTarget({ kind: 'agent', profileId: 'assistant' })
      assert.deepEqual(
        mobileStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [['c/1', false], ['agent:assistant', true]],
        'mobile clean standby opens as scoped preview',
      )
      // Switching to another standby profile replaces clean preview standby in-place (no buildup in [N])
      mobileStore.actions.openTarget({ kind: 'agent', profileId: 'coder' })
      assert.deepEqual(
        mobileStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [['c/1', false], ['agent:coder', true]],
      )
      // Adding a draft to agent:coder pins it; switching back to c/1 then opening agent:assistant keeps both
      updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'coder' }), { text: 'mobile draft' })
      assert.equal(mobileStore.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'agent:coder')?.preview, false)
      mobileStore.actions.openTarget({ kind: 'conversation', conversationId: 1 })
      mobileStore.actions.openTarget({ kind: 'agent', profileId: 'assistant' })
      assert.deepEqual(
        mobileStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [['c/1', false], ['agent:assistant', true], ['agent:coder', false]],
      )
      // Opening c/2 (pinned on mobile) from clean active preview agent:assistant replaces agent:assistant in-place
      mobileStore.actions.openTarget({ kind: 'conversation', conversationId: 2 })
      assert.deepEqual(
        mobileStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.preview]),
        [['c/1', false], ['c/2', false], ['agent:coder', false]],
      )
      mobileStore.dispose()
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  test('reorderWorkspaceTab & store.actions.reorderWorkspaceTab persist new order, preserve preview/activeKey, and align closeWorkspaceTabsToRight', () => {
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConv(1, { title: 'Conv 1' }),
        makeConv(2, { title: 'Conv 2' }),
        makeConv(3, { title: 'Conv 3' }),
      ],
      profiles: DEFAULT_PROFILES,
    })
    try {
      store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
      store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
      store.actions.openTarget({ kind: 'profiles' }) // preview nav shell
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => [t.key, Boolean(t.preview)]),
        [
          ['c/1', false],
          ['c/2', false],
          ['c/3', false],
          ['settings:profiles', true],
        ],
      )

      // Pure model reorder preserves preview & activeKey
      const pureMoved = reorderWorkspaceTab(store.getWorkspaceTabs(), 'settings:profiles', 1)
      assert.deepEqual(pureMoved.strip.tabs.map((t) => t.key), ['c/1', 'settings:profiles', 'c/2', 'c/3'])
      assert.equal(pureMoved.strip.tabs[1]?.preview, true)
      assert.equal(pureMoved.strip.activeKey, 'settings:profiles')

      // Store action reorders, persists to WorkspaceScene, and updates closeTabsToRight semantics
      store.actions.reorderWorkspaceTab('c/3', 0)
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => t.key),
        ['c/3', 'c/1', 'c/2', 'settings:profiles'],
      )
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'settings:profiles')
      assert.equal(store.getWorkspaceTabs().strip.tabs[3]?.preview, true)

      store.uiState.flushAll()
      const persisted = loadWorkspaceScene(store.uiState)
      assert.deepEqual(
        persisted?.tabs.map((entry) => entry.key),
        ['c/3', 'c/1', 'c/2', 'settings:profiles'],
        'reordered workspace tab sequence persists to WorkspaceScene',
      )

      // Closing tabs to the right of c/1 now closes c/2 & settings:profiles while keeping c/3 & c/1
      store.actions.closeWorkspaceTabsToRight('c/1')
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['c/3', 'c/1'])

      // Right-stage reorder action updates order, preserves active/preview, and syncs per-tab memory
      store.actions.activateWorkspaceTab('c/1')
      store.actions.openRightWorkbench({ tab: 'artifacts', conversationId: 1 })
      store.actions.openRightConversation(2)
      store.actions.openFilePreview({ conversationId: 1, path: 'README.md', mode: 'preview' })
      store.actions.reorderRightTab('file:1:README.md', 0)
      assert.deepEqual(
        store.getNavSlice().rightStage.tabs.map(rightStageFrameKey),
        ['file:1:README.md', 'wb:primary:artifacts', 'c:2'],
      )
      assert.equal(store.getNavSlice().rightStage.previewKey, 'file:1:README.md')
    } finally {
      store.dispose()
    }
  })

  test('workspaceTabs.itemStatus.pruneMissing auto-prunes disappeared tabs, rightStage, tabRightMemory, and recentlyClosed while protecting newly created tabs, dirty tabs, and sole-tab base fallback', () => {
    const PRUNE_UI: typeof NOTES_UI = [
      {
        pluginId: 'ext:term',
        surface: 'screen',
        spec: {
          id: 'workspace',
          label: { en: 'Terminals', 'zh-CN': '终端' },
          icon: 'terminal',
          workspaceTabs: {
            keyParams: ['id'],
            requiredKeyParams: ['id'],
            itemIcon: 'terminal',
            titleParam: 'id',
            itemStatus: {
              doc: 'summary',
              itemsField: 'terminals',
              keyParam: 'id',
              pruneMissing: true,
            },
          },
        },
      },
      {
        pluginId: 'ext:statusonly',
        surface: 'screen',
        spec: {
          id: 'board',
          label: { en: 'Board', 'zh-CN': '看板' },
          icon: 'layers',
          workspaceTabs: {
            keyParams: ['id'],
            requiredKeyParams: ['id'],
            titleParam: 'id',
            itemStatus: {
              doc: 'summary',
              itemsField: 'items',
              keyParam: 'id',
              // pruneMissing omitted (default false)
            },
          },
        },
      },
    ]

    const conv1 = makeConv(1, { title: 'Main Chat' })
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [conv1],
      plugins: [makePlugin('ext:term'), makePlugin('ext:statusonly')],
      uiContributions: PRUNE_UI,
      profiles: DEFAULT_PROFILES,
      pluginDocs: {
        'ext:term/summary': {
          terminals: [
            { id: 't-bg', title: 'Background Shell', statusTone: 'idle' },
            { id: 't-active', title: 'Active Shell', statusTone: 'working' },
            { id: 't-dirty', title: 'Dirty Shell', statusTone: 'idle' },
            { id: 't-closed', title: 'Closed Shell', statusTone: 'idle' },
            { id: 't-right', title: 'Right Split Shell', statusTone: 'idle' },
          ],
        },
        'ext:statusonly/summary': {
          items: [{ id: 'card-1', title: 'Card 1', statusTone: 'working' }],
        },
      },
    })

    const pushTermSummary = (terminals: ReadonlyArray<Record<string, unknown>>): void => {
      store.updateLive((s) => ({
        ...s,
        pluginDocs: {
          ...s.pluginDocs,
          'ext:term/summary': { terminals },
        },
      }))
    }

    try {
      // Open peer tabs across pruneMissing=true and pruneMissing=false screens, plus a right-stage terminal frame and a recentlyClosed entry.
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:term', screenId: 'workspace', params: { id: 't-bg' } }, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:term', screenId: 'workspace', params: { id: 't-dirty' } }, { tabMode: 'pinned' })
      store.setWorkspaceTabDynamicMeta('screen:ext:term/workspace?id=t-dirty', { dirty: true })
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:term', screenId: 'workspace', params: { id: 't-closed' } }, { tabMode: 'pinned' })
      store.actions.closeWorkspaceTab('screen:ext:term/workspace?id=t-closed')
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:statusonly', screenId: 'board', params: { id: 'card-1' } }, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:term', screenId: 'workspace', params: { id: 't-active' } }, { tabMode: 'pinned' })
      store.actions.openTarget(
        { kind: 'screen', pluginId: 'ext:term', screenId: 'workspace', params: { id: 't-right' } },
        { split: true },
      )
      assert.equal(store.getWorkspaceTabs().recentlyClosed.some((e) => e.key === 'screen:ext:term/workspace?id=t-closed'), true)
      assert.equal(store.getNavSlice().rightStage.tabs.length, 1)

      // 1. HTTP-vs-SSE creation race: opening brand-new t-new BEFORE SSE adds it to summary must NOT prune t-new.
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:term', screenId: 'workspace', params: { id: 't-new' } }, { tabMode: 'pinned' })
      assert.ok(
        store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'screen:ext:term/workspace?id=t-new'),
        'newly created tab opened before SSE doc update must stay open',
      )

      // 2. Non-pruneMissing screen stays open even when item disappears from its status doc.
      store.updateLive((s) => ({
        ...s,
        pluginDocs: { ...s.pluginDocs, 'ext:statusonly/summary': { items: [] } },
      }))
      assert.ok(
        store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'screen:ext:statusonly/board?id=card-1'),
        'screens without pruneMissing: true must never auto-prune missing items',
      )

      // 3. Remove t-bg, t-dirty, t-closed, and t-right from authoritative summary while t-new is active:
      //    - background t-bg pruned silently (no notice)
      //    - dirty t-dirty preserved
      //    - recentlyClosed t-closed pruned
      //    - rightStage t-right pruned
      //    - t-new arrives in SSE snapshot and stays open
      store.actions.activateWorkspaceTab('screen:ext:term/workspace?id=t-active')
      const noticesBeforeBg = store.getNotices().length
      pushTermSummary([
        { id: 't-active', title: 'Active Shell', statusTone: 'working' },
        { id: 't-new', title: 'New Shell', statusTone: 'idle' },
      ])
      const keysAfterBg = store.getWorkspaceTabs().strip.tabs.map((t) => t.key)
      assert.equal(keysAfterBg.includes('screen:ext:term/workspace?id=t-bg'), false, 'background missing tab auto-pruned')
      assert.equal(keysAfterBg.includes('screen:ext:term/workspace?id=t-dirty'), true, 'dirty tab exempt from soft-pruning')
      assert.equal(keysAfterBg.includes('screen:ext:term/workspace?id=t-new'), true, 't-new remains open')
      assert.equal(
        store.getWorkspaceTabs().recentlyClosed.some((e) => e.key === 'screen:ext:term/workspace?id=t-closed'),
        false,
        'missing item pruned from recentlyClosed',
      )
      assert.equal(store.getNavSlice().rightStage.tabs.length, 0, 'missing right-stage screen frame pruned')
      assert.equal(store.getNotices().length, noticesBeforeBg, 'background pruning emits no toast noise')

      // 4. Remove currently active t-active externally -> redirects to MRU neighbor and emits compact info toast.
      pushTermSummary([{ id: 't-new', title: 'New Shell', statusTone: 'idle' }])
      assert.equal(
        store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'screen:ext:term/workspace?id=t-active'),
        false,
      )
      assert.notDeepEqual(store.getPrimaryTarget(), {
        kind: 'screen',
        pluginId: 'ext:term',
        screenId: 'workspace',
        params: { id: 't-active' },
      })
      const activePruneNotice = store.getNotices().at(-1)
      assert.equal(activePruneNotice?.level, 'info')
      assert.ok(activePruneNotice?.title.includes('Active Shell'))

      // 5. Sole remaining active tab pruned -> falls back to base screen directory (screen:ext:term/workspace), not stuck on dead ?id=.
      store.setWorkspaceTabDynamicMeta('screen:ext:term/workspace?id=t-dirty', { dirty: false })
      store.actions.activateWorkspaceTab('screen:ext:term/workspace?id=t-new')
      store.actions.closeOtherWorkspaceTabs('screen:ext:term/workspace?id=t-new', { force: true })
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['screen:ext:term/workspace?id=t-new'])

      pushTermSummary([])
      assert.deepEqual(
        store.getPrimaryTarget(),
        { kind: 'screen', pluginId: 'ext:term', screenId: 'workspace' },
        'sole pruned multi-doc tab falls back to its own base directory screen',
      )
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['screen:ext:term/workspace'])
    } finally {
      store.dispose()
    }
  })

  test('cold-boot WorkspaceScene hydration prunes persisted dead tabs on first authoritative doc arrival while preserving fresh bogus deep links', () => {
    const TERM_UI: typeof NOTES_UI = [
      {
        pluginId: 'ext:term',
        surface: 'screen',
        spec: {
          id: 'workspace',
          label: { en: 'Terminals', 'zh-CN': '终端' },
          icon: 'terminal',
          workspaceTabs: {
            keyParams: ['id'],
            requiredKeyParams: ['id'],
            titleParam: 'id',
            itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id', pruneMissing: true },
          },
        },
      },
    ]

    // Part A: Persisted active + background dead terminal tabs restored from WorkspaceScene -> pruned once summary loads.
    clearWindowUiStateStorage()
    const uiStateA = new UiStateStore({ autoBindUnload: false })
    uiStateA.set(
      WORKSPACE_SCENE_ADDRESS,
      {
        version: 1,
        activeKey: 'screen:ext:term/workspace?id=dead-active',
        tabs: [
          { key: 'c/1', label: 'Main Chat', targetToken: 'c/1' },
          { key: 'screen:ext:term/workspace?id=dead-bg', label: 'Old BG', targetToken: 'views/ext:term/workspace?sp.id=dead-bg' },
          { key: 'screen:ext:term/workspace?id=dead-active', label: 'Old Active', targetToken: 'views/ext:term/workspace?sp.id=dead-active' },
        ],
        mru: [
          'screen:ext:term/workspace?id=dead-active',
          'c/1',
          'screen:ext:term/workspace?id=dead-bg',
        ],
        recentlyClosed: [
          { key: 'screen:ext:term/workspace?id=dead-closed', label: 'Old Closed', targetToken: 'views/ext:term/workspace?sp.id=dead-closed' },
        ],
      },
      { tier: 'session', debounceMs: 0 },
    )

    const storeA = new HelmxExternalStore(
      parseLocationHash('#/views/ext:term/workspace?sp.id=dead-active'),
      { uiState: uiStateA, needsHomeLanding: false },
    )
    const internalA = storeA as unknown as {
      patchAuth: (patch: Record<string, unknown>) => void
      patchCatalog: (patch: Record<string, unknown>) => void
    }
    try {
      storeA.runInBatch(() => {
        internalA.patchAuth({ authReady: true, authConfigured: true, authenticated: true, sseConnected: true, kernelBootId: 'boot-1' })
        internalA.patchCatalog({ profiles: DEFAULT_PROFILES, profilesLoaded: true, assetsLoaded: true })
        storeA.updateLive(() => ({
          ...emptyLiveState(),
          conversations: [makeConv(1, { title: 'Main Chat' })],
          plugins: [makePlugin('ext:term')],
          uiContributions: TERM_UI,
          nodesLoaded: true,
        }))
      })
      // Before summary arrives, restored dead tabs remain visible (no premature pruning).
      assert.deepEqual(
        storeA.getWorkspaceTabs().strip.tabs.map((t) => t.key),
        ['c/1', 'screen:ext:term/workspace?id=dead-bg', 'screen:ext:term/workspace?id=dead-active'],
      )

      // Once authoritative summary loads without dead-bg / dead-active / dead-closed, all three are pruned and focus lands on MRU c/1.
      storeA.updateLive((s) => ({
        ...s,
        pluginDocs: { 'ext:term/summary': { terminals: [{ id: 'live-1', title: 'Live' }] } },
      }))
      assert.deepEqual(storeA.getWorkspaceTabs().strip.tabs.map((t) => t.key), ['c/1'])
      assert.deepEqual(storeA.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
      assert.equal(storeA.getWorkspaceTabs().recentlyClosed.length, 0)
    } finally {
      storeA.dispose()
    }

    // Part B: Fresh deep-link URL not in bootScene stays open so the screen can show its honest not-found EmptyState.
    clearWindowUiStateStorage()
    const uiStateB = new UiStateStore({ autoBindUnload: false })
    const storeB = new HelmxExternalStore(
      parseLocationHash('#/views/ext:term/workspace?sp.id=typo-id'),
      { uiState: uiStateB, needsHomeLanding: false },
    )
    const internalB = storeB as unknown as {
      patchAuth: (patch: Record<string, unknown>) => void
      patchCatalog: (patch: Record<string, unknown>) => void
    }
    try {
      storeB.runInBatch(() => {
        internalB.patchAuth({ authReady: true, authConfigured: true, authenticated: true, sseConnected: true, kernelBootId: 'boot-2' })
        internalB.patchCatalog({ profiles: DEFAULT_PROFILES, profilesLoaded: true, assetsLoaded: true })
        storeB.updateLive(() => ({
          ...emptyLiveState(),
          conversations: [makeConv(1, { title: 'Main Chat' })],
          plugins: [makePlugin('ext:term')],
          uiContributions: TERM_UI,
          pluginDocs: { 'ext:term/summary': { terminals: [{ id: 'live-1', title: 'Live' }] } },
          nodesLoaded: true,
        }))
      })
      assert.deepEqual(storeB.getPrimaryTarget(), {
        kind: 'screen',
        pluginId: 'ext:term',
        screenId: 'workspace',
        params: { id: 'typo-id' },
      })
      assert.deepEqual(
        storeB.getWorkspaceTabs().strip.tabs.map((t) => t.key),
        ['screen:ext:term/workspace?id=typo-id'],
      )
    } finally {
      storeB.dispose()
    }
  })

  test('deleted profile auto-prunes clean agent:<profileId> tabs while protecting dirty standby drafts and ignoring assets:profiles load failures', () => {
    resetStandbyDrafts()
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Main Chat' })],
      profiles: [
        ...DEFAULT_PROFILES,
        { id: 'coder', name: 'Coder', description: '', skills: [] },
      ],
    })
    const internal = store as unknown as {
      patchCatalog: (patch: Record<string, unknown>) => void
      setLoadErrors: (errors: Record<string, string>) => void
    }
    try {
      // Open pinned agent:coder (clean) and agent:assistant (with unsaved standby draft).
      store.actions.openTarget({ kind: 'agent', profileId: 'coder' }, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'agent', profileId: 'assistant' }, { tabMode: 'pinned' })
      updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), { text: 'unsaved draft' })
      store.actions.activateWorkspaceTab('c/1')

      // 1. Network error on /api/profiles sets loadErrors['assets:profiles'] with empty profiles -> MUST NOT wipe standby tabs!
      store.runInBatch(() => {
        internal.setLoadErrors({ 'assets:profiles': '500 Internal Server Error' })
        internal.patchCatalog({ profiles: [], profilesLoaded: true })
      })
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => t.key),
        ['c/1', 'agent:coder', 'agent:assistant'],
        'failed profile load must never prune agent standby tabs',
      )

      // 2. Clean reload without `coder` and `assistant`: clean `agent:coder` is pruned, dirty `agent:assistant` is preserved!
      store.runInBatch(() => {
        internal.setLoadErrors({})
        internal.patchCatalog({
          profiles: [{ id: 'reviewer', name: 'Reviewer', systemPrompt: '' }],
          profilesLoaded: true,
        })
      })
      assert.deepEqual(
        store.getWorkspaceTabs().strip.tabs.map((t) => t.key),
        ['c/1', 'agent:assistant'],
        'clean deleted profile pruned while dirty standby draft preserved',
      )
    } finally {
      resetStandbyDrafts()
      store.dispose()
    }
  })
})
