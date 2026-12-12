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
import {
  actClick,
  actKey,
  flushMacrotask,
  flushMicrotasks,
  waitForCondition,
  withMountedRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, stubFetch, stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin, makeSnapshotFrame } from './helpers/fixtures.js'
import {
  clearWindowUiStateStorage,
  createMemoryUiStateStorage,
  makeTestStore,
  HelmxExternalStoreContext,
} from './helpers/store.js'
import { hangingEventStream } from './helpers/sse-stream.js'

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
const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, {
    title: `Topic ${id}`,
    cwd: '/workspace',
    model: 'test/model',
    completionSeq: 1,
    createdAt: id * 100,
    updatedAt: id * 100,
    ...overrides,
  })
const mkPlugin = (id: string, overrides: Partial<PluginSummary> = {}): PluginSummary =>
  makePlugin({ id, name: id, ...overrides })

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
  { id: 'assistant', name: 'Personal Assistant', description: '', skills: [] },
]

function makeCatalog(overrides: Partial<WorkspaceTabsCatalog> = {}): WorkspaceTabsCatalog {
  const locale = overrides.locale ?? 'en'
  return {
    conversations: [makeConv(1), makeConv(2), makeConv(3)],
    conversationsLoaded: true,
    plugins: [mkPlugin('builtin:notes')],
    pluginsLoaded: true,
    groupedUi: groupUiContributions(NOTES_UI),
    profiles: DEFAULT_PROFILES,
    locale,
    t: createWebTranslator(locale),
    ...overrides,
  }
}

const actDo = async (fn: () => unknown): Promise<void> => {
  await act(async () => {
    await fn()
  })
}

const tabKeys = (s: WorkspaceTabsControllerState | HelmxExternalStore): string[] =>
  ('strip' in s ? s.strip.tabs : s.getWorkspaceTabs().strip.tabs).map((t) => t.key)

const tabPreviewPairs = (
  s: WorkspaceTabsControllerState | HelmxExternalStore,
): Array<[string, boolean]> =>
  ('strip' in s ? s.strip.tabs : s.getWorkspaceTabs().strip.tabs).map((t) => [t.key, Boolean(t.preview)])

const withTabBar = <T,>(
  store: HelmxExternalStore,
  fn: (mounted: MountedDomRoot) => Promise<T> | T,
): Promise<T> =>
  withMountedRoot(
    e(TooltipProvider, null, e(HelmxExternalStoreContext.Provider, { value: store }, e(WorkspaceTabBar))),
    fn,
  )

function mockMatchMedia(matchesFn: (query: string) => boolean): {
  notify: () => Promise<void>
  restore: () => void
} {
  const orig = window.matchMedia
  const listeners = new Set<() => void>()
  window.matchMedia = ((query: string): MediaQueryList => ({
    matches: matchesFn(query),
    media: query,
    onchange: null,
    addListener: (cb: () => void) => { listeners.add(cb) },
    removeListener: (cb: () => void) => { listeners.delete(cb) },
    addEventListener: (_t: string, cb: () => void) => { listeners.add(cb) },
    removeEventListener: (_t: string, cb: () => void) => { listeners.delete(cb) },
    dispatchEvent: () => false,
  }) as unknown as MediaQueryList) as typeof window.matchMedia
  return {
    notify: () => actDo(() => { for (const cb of listeners) cb() }),
    restore: () => { window.matchMedia = orig },
  }
}

async function openPointerMenu(btn: Element): Promise<HTMLElement[]> {
  await actDo(() => {
    btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
  await flushMicrotasks()
  return Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
}

async function closeEscapeMenu(target: EventTarget = document): Promise<void> {
  await actKey(target, 'Escape')
  await flushMacrotask()
}

const menuLabels = (items = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))): string[] =>
  items.map((el) => (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent ?? '').trim())

function makeMultiDocUi(
  pluginId: string,
  screenId: string,
  label: string | { en: string; 'zh-CN': string },
  opts: {
    icon?: string
    keyParams?: string[]
    requiredKeyParams?: string[]
    itemIcon?: string
    titleParam?: string
    itemStatus?: Record<string, unknown>
    clientExport?: string
    sidebar?: { id: string; quickEntry?: boolean }
  } = {},
): HelmxStoreValue['uiContributions'] {
  const entries: HelmxStoreValue['uiContributions'] = []
  if (opts.sidebar !== undefined) {
    entries.push({
      pluginId,
      surface: 'sidebar.item',
      spec: {
        id: opts.sidebar.id,
        label,
        icon: opts.icon ?? 'book-open',
        target: `screen:${pluginId}/${screenId}`,
        ...(opts.sidebar.quickEntry ? { quickEntry: true } : {}),
      },
    })
  }
  entries.push({
    pluginId,
    surface: 'screen',
    spec: {
      id: screenId,
      label,
      icon: opts.icon ?? 'book-open',
      workspaceTabs: {
        keyParams: opts.keyParams ?? ['path'],
        requiredKeyParams: opts.requiredKeyParams ?? ['path'],
        ...(opts.itemIcon !== undefined ? { itemIcon: opts.itemIcon } : {}),
        titleParam: opts.titleParam ?? 'path',
        ...(opts.itemStatus !== undefined ? { itemStatus: opts.itemStatus } : {}),
      },
      ...(opts.clientExport !== undefined
        ? { client: { module: 'client.tsx', export: opts.clientExport } }
        : {}),
    },
  })
  return entries
}

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
  clearWindowUiStateStorage()
  resetStandbyDrafts()
})

describe('workspace-tabs-model (pure controller)', () => {
  test('canonical keys collapse screen sp.* params & center drawers while remembering latest target params', () => {
    const catalog = makeCatalog()
    const cases: Array<[ResolvedTarget, string]> = [
      [{ kind: 'conversation', conversationId: 42 }, 'c/42'],
      [{ kind: 'agent', profileId: 'assistant', nodeId: 'dev', cwd: '/repo' }, 'agent:assistant'],
      [{ kind: 'overview', params: { bucket: 'running' } }, 'overview'],
      [
        { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'todo.md', folder: 'work' } },
        'screen:builtin:notes/library',
      ],
      [{ kind: 'plugins', pluginId: 'builtin:notes' }, 'settings:plugins'],
      [{ kind: 'models', tab: 'defaults' }, 'settings:models'],
    ]
    for (const [target, expected] of cases) assert.equal(targetToWorkspaceTabKey(target), expected)

    let state = createEmptyWorkspaceTabsState()
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 1 }, catalog),
      'c/1')
    state = syncWorkspacePrimaryTarget(
      state,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'first.md' } },
      catalog,
    )
    state = pinWorkspaceTab(state, 'screen:builtin:notes/library')
    state = syncWorkspacePrimaryTarget(
      state,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
        params: { note: 'second.md', folder: 'ideas' } },
      catalog,
    )

    assert.deepEqual(
      tabKeys(state),
      ['c/1', 'screen:builtin:notes/library'],
      'navigating sp.* params inside Notes Library must not spawn extra workspace tabs',
    )
    assert.equal(state.strip.tabs[1]?.label, 'Notes Library')

    state = activateWorkspaceTab(state, 'c/1', catalog)
    assert.deepEqual(resolveWorkspaceTabTarget(state, 'screen:builtin:notes/library'), {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
      params: { note: 'second.md', folder: 'ideas' },
    })

    state = closeWorkspaceTabSet(state, new Set(['screen:builtin:notes/library']), catalog)
    assert.equal(Object.hasOwn(state.targetByKey, 'screen:builtin:notes/library'), false)
    assert.deepEqual(parseWorkspaceTabKeyToTarget('screen:builtin:notes/library'), {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'library',
    })
  })

  test('preview vs pinned object-aware defaults, family-scoped preview replacement, and automatic promotions', () => {
    const baseConvs = [
      makeConv(1, { status: 'idle', completionSeq: 2, updatedAt: 100 }),
      makeConv(2, { status: 'idle', completionSeq: 1, updatedAt: 200 }),
      makeConv(3, { status: 'working', completionSeq: 1, updatedAt: 300 }),
      makeConv(4, { status: 'idle', pendingAskCount: 1, completionSeq: 1, updatedAt: 400 }),
    ]
    const catalog = makeCatalog({ conversations: baseConvs })

    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), { kind: 'conversation', conversationId: 1 },
      catalog)
    assert.deepEqual(tabPreviewPairs(state), [['c/1', false]])

    state = syncWorkspacePrimaryTarget(state, { kind: 'profiles' }, catalog)
    state = syncWorkspacePrimaryTarget(state, { kind: 'models' }, catalog)
    assert.deepEqual(
      tabPreviewPairs(state),
      [['c/1', false], ['settings:models', true]],
      'settings centers replace in-place within the settings family without disturbing working tabs',
    )

    state = syncWorkspacePrimaryTarget(state, { kind: 'overview' }, catalog, { mode: 'preview' })
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 2 }, catalog, { mode: 'preview' })
    assert.deepEqual(tabPreviewPairs(state), [['c/1', false], ['settings:models', true], ['c/2', true]])

    const unreadClearedCatalog = makeCatalog({
      conversations: [baseConvs[0]!, makeConv(2, { status: 'done', unread: false, completionSeq: 1, updatedAt: 200 }),
        baseConvs[2]!, baseConvs[3]!],
    })
    state = reconcileWorkspaceTabsCatalog(state, unreadClearedCatalog)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.preview, true,
      'non-turn metadata sync must not auto-pin preview tab')

    const sentCatalog = makeCatalog({
      conversations: [baseConvs[0]!, makeConv(2, { status: 'done', completionSeq: 2, updatedAt: 250 }), baseConvs[2]!,
        baseConvs[3]!],
    })
    state = reconcileWorkspaceTabsCatalog(state, sentCatalog)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.preview, false,
      'turn progress promotes preview -> pinned')

    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 3 }, sentCatalog,
      { mode: 'preview' })
    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 4 }, sentCatalog,
      { mode: 'preview' })
    assert.deepEqual(tabPreviewPairs(state), [
      ['c/1', false], ['settings:models', true], ['c/2', false], ['c/3', false], ['c/4', false],
    ])

    state = syncWorkspacePrimaryTarget(state, { kind: 'agent', profileId: 'assistant' }, sentCatalog)
    assert.deepEqual(tabPreviewPairs(state), [
      ['c/1', false], ['settings:models', true], ['c/2', false], ['c/3', false], ['c/4', false], ['agent:assistant',
        true],
    ])
    const withCommittedConv = makeCatalog({
      conversations: [...sentCatalog.conversations,
        makeConv(99, { title: 'Fresh Thread', status: 'working', completionSeq: 0, updatedAt: 999 })],
    })
    state = replaceWorkspaceTab(state, 'agent:assistant', { kind: 'conversation', conversationId: 99 },
      withCommittedConv, { mode: 'pinned' })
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
    const bgIndex: ConversationBackgroundIndex = new Map([
      [1, { active: true, summary: '2 running' }],
      [12, { active: true, summary: '1 running' }],
    ])
    const treeConvs = [makeConv(10, { status: 'idle' }), makeConv(12, { parentConversationId: 10, status: 'idle' })]
    const statusCases: Array<[ConversationSummary, boolean, ConversationBackgroundIndex | undefined,
      ConversationSummary[] | undefined, typeof enT | undefined, Record<string, unknown>, string?]> = [
      [makeConv(1, { status: 'error', pendingAskCount: 2, unread: true }), true, undefined, undefined, undefined,
        { statusTone: 'failed' }, 'error takes precedence over pendingAskCount/blocked/working/unread'],
      [makeConv(1, { status: 'blocked', pendingAskCount: 0 }), true, undefined, undefined, undefined,
        { statusTone: 'blocked' }],
      [makeConv(1, { status: 'working', pendingAskCount: 2 }), true, undefined, undefined, undefined,
        { statusTone: 'blocked' }, 'pendingAskCount > 0 takes blocked precedence over working'],
      [makeConv(1, { status: 'working', pendingAskCount: 0 }), false, undefined, undefined, undefined,
        { statusTone: 'working' }],
      [makeConv(1, { status: 'done', unread: true }), false, undefined, undefined, undefined, { statusTone: 'done' }],
      [makeConv(1, { status: 'done', unread: true }), true, undefined, undefined, undefined, {},
        'active tab suppresses unread done dot immediately'],
      [makeConv(1, { status: 'idle' }), false, bgIndex, undefined, enT,
        { statusTone: 'background', statusLabel: 'Idle · background task: 2 running' }],
      [makeConv(1, { status: 'done', unread: true }), false, bgIndex, undefined, enT,
        { statusTone: 'background',
          statusLabel: 'Completed · background task: 2 running' }, 'background hollow ring overrides unread green dot'],
      [makeConv(1, { status: 'idle' }), true, bgIndex, undefined, enT,
        { statusTone: 'background',
          statusLabel: 'Idle · background task: 2 running' }, 'active tab preserves background hollow ring'],
      [makeConv(1, { status: 'working', doing: 'Coding' }), false, bgIndex, undefined, enT,
        { statusTone: 'working',
          statusLabel: 'Running: Coding' }, 'working status remains exclusive even with background activity'],
      [makeConv(1, { status: 'blocked' }), false, bgIndex, undefined, enT,
        { statusTone: 'blocked', statusLabel: 'Awaiting confirmation' }],
      [makeConv(1, { status: 'error', lastError: 'boom' }), false, bgIndex, undefined, enT,
        { statusTone: 'failed', statusLabel: 'Error: boom' }],
      [makeConv(2, { status: 'idle', contextUsage: { tokens: 1000, compacting: true } }), true, undefined, undefined,
        enT, { statusTone: 'background', statusLabel: 'Idle · background task: Compacting context' }],
      [treeConvs[0]!, false, bgIndex, treeConvs, enT,
        { statusTone: 'background', statusLabel: 'Idle · background task: 1 running' },
        'descendant background activity surfaces onto parent conversation tab'],
    ]
    for (const [conv, active, bg, list, tr, expected, msg] of statusCases) {
      assert.deepEqual(resolveConversationTabStatus(conv, active, bg, list, tr), expected, msg)
    }

    const workingCatalog = makeCatalog({
      conversations: [makeConv(1, { status: 'working' }), makeConv(2, { status: 'done', unread: true })],
    })
    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), { kind: 'conversation', conversationId: 1 },
      workingCatalog)
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 2 },
      workingCatalog), 'c/2')
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/1')?.statusTone, 'working')
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.statusTone, undefined)

    state = activateWorkspaceTab(state, 'c/1', workingCatalog)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.statusTone, 'done')

    const rightItems = buildRightStageTabStripItems({
      rightStage: {
        tabs: [1, 2, 3].map((conversationId) => ({ kind: 'conversation' as const, conversationId })),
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

    const settledCatalog = makeCatalog({
      conversations: [makeConv(1, { status: 'done', unread: false }), makeConv(2, { status: 'done', unread: false })],
    })
    state = reconcileWorkspaceTabsCatalog(state, settledCatalog)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/1')?.statusTone, undefined)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/1')?.statusLabel, undefined)
    assert.equal(state.strip.tabs.find((t) => t.key === 'c/2')?.statusTone, undefined)
  })

  test('persistence via WorkspaceScene + UiStateStore: durable local baseline pinned-only, excludes agent standby, strict schema & error safety', () => {
    for (const [k, ok] of [
      ['c/1', true], ['overview', true], ['screen:builtin:notes/library', true], ['settings:plugins', true],
      ['agent:assistant', false], ['c/0', false], ['c/-5', false], ['settings:invalid', false], ['__proto__', false],
    ] as const) assert.equal(isPersistableWorkspaceTabKey(k), ok)

    const catalog = makeCatalog()
    let state = pinWorkspaceTab(syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(),
      { kind: 'conversation', conversationId: 1 }, catalog), 'c/1')
    state = pinWorkspaceTab(
      syncWorkspacePrimaryTarget(state,
        { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } }, catalog),
      'screen:builtin:notes/library',
    )
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, { kind: 'agent', profileId: 'assistant' }, catalog),
      'agent:assistant')
    state = syncWorkspacePrimaryTarget(state, { kind: 'overview' }, catalog, { mode: 'preview' })

    assert.deepEqual(serializeWorkspaceSceneSnapshot({ workspaceTabs: state, tabRightMemory: new Map() }, 'local'), {
      version: 1,
      activeKey: 'screen:builtin:notes/library',
      tabs: [
        { key: 'c/1', label: 'Topic 1', targetToken: 'c/1' },
        { key: 'screen:builtin:notes/library', label: 'Notes Library',
          targetToken: 'views/builtin:notes/library?sp.note=a.md' },
      ],
      mru: ['screen:builtin:notes/library', 'c/1'],
      recentlyClosed: [],
    })

    const sessionMem = createMemoryUiStateStorage()
    const localMem = createMemoryUiStateStorage()
    const uiStateA = new UiStateStore({ sessionStorage: sessionMem, localStorage: localMem, autoBindUnload: false })
    saveWorkspaceScene(uiStateA, { workspaceTabs: state, tabRightMemory: new Map() })
    const bootCatalog = makeCatalog({
      conversations: [
        ], conversationsLoaded: false, plugins: [], pluginsLoaded: false, groupedUi: groupUiContributions([]),
    })
    const uiStateCold = new UiStateStore({ sessionStorage: createMemoryUiStateStorage(), localStorage: localMem,
      autoBindUnload: false })
    const reloaded = hydrateWorkspaceTabsFromScene(loadWorkspaceScene(uiStateCold), bootCatalog)
    assert.deepEqual(
      reloaded.strip.tabs.map((t) => [t.key, t.label, t.preview]),
      [['c/1', 'Topic 1', false], ['screen:builtin:notes/library', 'Notes Library', false]],
    )
    assert.deepEqual(resolveWorkspaceTabTarget(reloaded, 'screen:builtin:notes/library'), {
      kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' },
    })

    for (const bad of [null, { version: 2, tabs: [] }, ['c/1']]) assert.equal(parseWorkspaceSceneSnapshot(bad),
      undefined)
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
    const throwingUiState = new UiStateStore({ sessionStorage: throwingStorage, localStorage: throwingStorage,
      autoBindUnload: false })
    assert.doesNotThrow(() => {
      assert.equal(loadWorkspaceScene(throwingUiState), undefined)
      saveWorkspaceScene(throwingUiState, { workspaceTabs: state, tabRightMemory: new Map() })
    })
    uiStateA.dispose()
    uiStateCold.dispose()
    throwingUiState.dispose()
  })

  test('pruning & visibility: guards cold-boot catalogs, prunes deleted convs & disabled plugins, batch close, sole standby fixed', () => {
    const bootCatalog = makeCatalog({
      conversations: [
        ], conversationsLoaded: false, plugins: [], pluginsLoaded: false, groupedUi: groupUiContributions([]),
    })

    let state = createEmptyWorkspaceTabsState()
    assert.equal(shouldShowWorkspaceTabBar(state, { isMobileViewport: false, homeLandingPending: false }), false,
      'empty tab strip stays hidden on desktop')

    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 1 }, bootCatalog)
    assert.equal(shouldShowWorkspaceTabBar(state, { isMobileViewport: false, homeLandingPending: false }), true,
      'desktop always shows tab bar even for 1 unpinned preview tab')
    assert.equal(shouldShowWorkspaceTabBar(state, { isMobileViewport: true, homeLandingPending: false }), false,
      'mobile hides tab bar with only 1 tab')

    state = pinWorkspaceTab(state, 'c/1')
    assert.equal(shouldShowWorkspaceTabBar(state, { isMobileViewport: true, homeLandingPending: false }), false,
      'mobile keeps tab bar hidden with 1 pinned tab until 2+ tabs exist')
    assert.equal(shouldShowWorkspaceTabBar(state, { isMobileViewport: false, homeLandingPending: true }), false,
      'homeLandingPending suppresses tab bar on desktop')
    assert.equal(shouldShowWorkspaceTabBar(state,
      { isMobileViewport: false, homeLandingPending: false,
        rightMaximized: true }), false, 'desktop rightMaximized hides workspace tab bar')

    state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: 2 }, bootCatalog)
    assert.equal(shouldShowWorkspaceTabBar(state, { isMobileViewport: true, homeLandingPending: false }), false,
      'mobile always hides workspace tab bar even when 2+ tabs exist')
    state = pinWorkspaceTab(state, 'c/2')
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' }, bootCatalog), 'screen:builtin:notes/library')
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, { kind: 'overview' }, bootCatalog), 'overview')

    state = reconcileWorkspaceTabsCatalog(state, bootCatalog)
    assert.equal(state.strip.tabs.length, 4)

    const afterConvDelete = makeCatalog({
      conversations: [makeConv(1)], conversationsLoaded: true,
      plugins: [mkPlugin('builtin:notes', { enabled: true, status: 'active' })], pluginsLoaded: true,
    })
    state = reconcileWorkspaceTabsCatalog(state, afterConvDelete)
    assert.deepEqual(tabKeys(state), ['c/1', 'screen:builtin:notes/library', 'overview'])

    const afterPluginDisable = makeCatalog({
      conversations: [makeConv(1)], conversationsLoaded: true,
      plugins: [mkPlugin('builtin:notes', { enabled: false, status: 'disabled' })], pluginsLoaded: true,
      groupedUi: groupUiContributions([]),
    })
    state = reconcileWorkspaceTabsCatalog(state, afterPluginDisable)
    assert.deepEqual(tabKeys(state), ['c/1', 'overview'])

    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, { kind: 'profiles' }, afterPluginDisable),
      'settings:profiles')
    assert.deepEqual(tabKeys(state), ['c/1', 'overview', 'settings:profiles'])

    const closedRight = closeWorkspaceTabSet(state, new Set(['settings:profiles']), afterPluginDisable, undefined,
      undefined, 'overview')
    assert.deepEqual(tabKeys(closedRight), ['c/1', 'overview'])
    assert.equal(closedRight.strip.activeKey, 'overview')

    const closedOthers = closeWorkspaceTabSet(state, new Set(['overview', 'settings:profiles']), afterPluginDisable,
      undefined, undefined, 'c/1')
    assert.deepEqual(tabKeys(closedOthers), ['c/1'])
    assert.equal(closedOthers.strip.activeKey, 'c/1')
    assert.equal(closedOthers.strip.tabs[0]!.fixed, false, 'sole non-standby tab remains closable')

    const closedAll = closeWorkspaceTabSet(state, new Set(['c/1', 'overview', 'settings:profiles']), afterPluginDisable)
    assert.equal(closedAll.strip.tabs.length, 0)

    const standbyOnly = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(),
      { kind: 'agent', profileId: 'assistant' }, afterPluginDisable)
    assert.equal(standbyOnly.strip.tabs.length, 1)
    assert.equal(standbyOnly.strip.tabs[0]!.fixed, true)
    assert.equal(standbyOnly.strip.tabs[0]!.preview, false)
    assert.equal(closeWorkspaceTabSet(standbyOnly, new Set(['agent:assistant']), afterPluginDisable), standbyOnly,
      'fixed sole standby tab is protected from close')

    const replacedByConv = syncWorkspacePrimaryTarget(standbyOnly, { kind: 'conversation', conversationId: 1 },
      afterPluginDisable)
    assert.deepEqual(tabKeys(replacedByConv), ['c/1'])
    assert.equal(replacedByConv.strip.tabs[0]!.fixed, false)

    const replacedByProfile = syncWorkspacePrimaryTarget(standbyOnly, { kind: 'agent', profileId: 'coder' },
      afterPluginDisable)
    assert.deepEqual(tabKeys(replacedByProfile), ['agent:coder'])
    assert.equal(replacedByProfile.strip.tabs[0]!.fixed, true)

    const withSecondTab = syncWorkspacePrimaryTarget(standbyOnly, { kind: 'conversation', conversationId: 1 },
      afterPluginDisable, {
      dirtyStandbyTabKeys: new Set(['agent:assistant']),
    })
    assert.deepEqual(tabKeys(withSecondTab), ['agent:assistant', 'c/1'])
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
    const base = [1, 2, 3].reduce(
      (s, id) => syncWorkspacePrimaryTarget(s, { kind: 'conversation', conversationId: id }, catalog,
        { mode: 'pinned' }),
      createEmptyWorkspaceTabsState(),
    )
    assert.deepEqual(tabKeys(base), ['c/1', 'c/2', 'c/3'])
    assert.equal(base.strip.activeKey, 'c/3')

    assert.equal(closeWorkspaceTabSet(base, new Set(), catalog), base, 'empty candidate set is a no-op')
    assert.equal(closeWorkspaceTabSet(base, new Set(['c/999', 'overview']), catalog), base,
      'unknown or not-open keys are a no-op')
    const soleStandby = seedSinglePreviewWorkspaceTab({ kind: 'agent', profileId: 'assistant' }, catalog)
    assert.equal(closeWorkspaceTabSet(soleStandby, new Set(['agent:assistant']), catalog), soleStandby,
      'fixed tab is never closed')

    const withFixed: WorkspaceTabsControllerState = {
      ...base,
      strip: { ...base.strip, tabs: base.strip.tabs.map((t) => (t.key === 'c/1' ? { ...t, fixed: true } : t)) },
    }
    const keptFixed = closeWorkspaceTabSet(withFixed, new Set(['c/1', 'c/2']), catalog)
    assert.deepEqual(tabKeys(keptFixed), ['c/1', 'c/3'], 'fixed candidate stays open while the closable one closes')
    assert.deepEqual(keptFixed.recentlyClosed.map((entry) => entry.key), ['c/2'],
      'fixed tabs never enter recentlyClosed')
    assert.equal(keptFixed.strip.tabs[0]?.fixed, false, 'fixed flag relaxes once the strip holds more than one tab')
    assert.equal(keptFixed.strip.activeKey, 'c/3', 'unclosed active tab stays active')

    const closedActive = closeWorkspaceTabSet(base, new Set(['c/3']), catalog)
    assert.equal(closedActive.strip.activeKey, 'c/2',
      'active close falls back to the left neighbor when no right neighbor survives')
    assert.deepEqual(closedActive.strip.mru, ['c/2', 'c/1'])
    assert.equal(Object.hasOwn(closedActive.targetByKey, 'c/3'), false,
      'remembered target params drop with the closed tab')
    assert.equal(Object.hasOwn(closedActive.conversationBaselines, 3), false,
      'conversation activity baseline drops with the closed tab')
    assert.deepEqual(closedActive.recentlyClosed,
      [{ key: 'c/3', target: { kind: 'conversation', conversationId: 3 }, label: 'Topic 3' }])

    const closedInactive = closeWorkspaceTabSet(closedActive, new Set(['c/1']), catalog)
    assert.equal(closedInactive.strip.activeKey, 'c/2', 'closing an inactive tab keeps the active tab')
    assert.deepEqual(closedInactive.recentlyClosed.map((entry) => entry.key), ['c/1', 'c/3'],
      'newly closed tabs stack newest-first')

    const fallbackWins = closeWorkspaceTabSet(base, new Set(['c/3']), catalog, undefined, undefined, 'c/1')
    assert.equal(fallbackWins.strip.activeKey, 'c/1', 'surviving fallback key wins over neighbor reconciliation')
    assert.deepEqual(fallbackWins.strip.mru, ['c/1', 'c/2'])
    assert.equal(closeWorkspaceTabSet(base, new Set(['c/2']), catalog, undefined, undefined, 'c/1').strip.activeKey,
      'c/3', 'fallback is ignored while the active tab stays open')
    assert.equal(closeWorkspaceTabSet(base, new Set(['c/1', 'c/3']), catalog, undefined, undefined,
      'c/3').strip.activeKey, 'c/2', 'fallback key that was itself closed falls back to neighbor reconciliation')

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

    const closedAll = closeWorkspaceTabSet(activateWorkspaceTab(base, 'c/1', catalog), new Set(['c/1', 'c/2', 'c/3']),
      catalog)
    assert.deepEqual(closedAll.strip, { tabs: [], activeKey: '', mru: [] })
    assert.deepEqual(closedAll.targetByKey, {})
    assert.deepEqual(closedAll.conversationBaselines, {})
    assert.deepEqual(closedAll.recentlyClosed.map((entry) => entry.key), ['c/1', 'c/3', 'c/2'],
      'formerly active tab lands at the reopen head, then LIFO')
  })

  test('resolvePrimaryNewTopicProfileId prefers active human-selectable profile and falls back cleanly', () => {
    const profiles: Profile[] = [
      { id: 'assistant', name: 'Personal Assistant', description: '', skills: [] },
      { id: 'coder', name: 'Coder', description: '', skills: [] },
      { id: 'plugin-bot', name: 'Plugin Bot', description: '', skills: [], managedByPlugin: 'builtin:bot' },
    ]
    const activePlugins = [mkPlugin('builtin:bot', { enabled: true, status: 'active' })]
    const disabledPlugins = [mkPlugin('builtin:bot', { enabled: false, status: 'disabled' })]
    const conversations = [makeConv(1, { profileId: 'coder' }), makeConv(2, { profileId: 'plugin-bot' })]

    const cases: Array<[ResolvedTarget, Profile[], PluginSummary[], string | null, string?]> = [
      [{ kind: 'conversation', conversationId: 1 }, profiles, activePlugins, 'coder'],
      [{ kind: 'agent', profileId: 'plugin-bot' }, profiles, activePlugins, 'plugin-bot'],
      [{ kind: 'conversation', conversationId: 2 }, profiles, disabledPlugins, 'assistant',
        'falls back to first human-selectable profile when current profile plugin is disabled'],
      [{ kind: 'overview' }, profiles, disabledPlugins, 'assistant'],
      [{ kind: 'overview' }, [profiles[2]!], disabledPlugins, null,
        'returns null when no human-selectable profile exists'],
    ]
    for (const [primaryTarget, profs, plugins, expected, msg] of cases) {
      assert.equal(resolvePrimaryNewTopicProfileId({ primaryTarget, conversations, profiles: profs, plugins }),
        expected, msg)
    }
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
    assert.doesNotMatch(standbyHtml, /helmx-tab-strip-menu-btn/,
      'fresh sole standby tab without closed history omits tab menu button')
  })

  test('DOM interactions: desktop always-visible vs mobile hidden, double-click pin, sp.* param restore, close neighbor nav, i18n, and pruning', async () => {
    const deleteCalls: number[] = []
    cleanups.push(
      stubFetch(async (input, init) => {
        const url = String(input)
        if ((init?.method ?? 'GET') === 'DELETE' && url.startsWith('/api/conversations/')) {
          deleteCalls.push(Number(url.split('/').pop()))
        }
        return jsonOk({})
      }),
    )

    let mobileViewport = false
    const mm = mockMatchMedia((q) => (q.includes('max-width: 860px') ? mobileViewport : false))
    cleanups.push(mm.restore)

    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConv(1, { title: 'Alpha Session' }),
        makeConv(2, { title: 'Beta Session', unread: true, status: 'done' }),
        makeConv(3, { title: 'Gamma Running', status: 'working' }),
      ],
      plugins: [mkPlugin('builtin:notes')],
      uiContributions: NOTES_UI,
      profiles: DEFAULT_PROFILES,
      sidebarCollapsed: false,
    })

    await withTabBar(store, async ({ host }) => {
      assert.ok(host.querySelector('.workspace-tab-bar') !== null,
        'desktop shows tab bar even for 1 unpinned preview tab')
      assert.ok(host.querySelector('.workspace-tab-bar .helmx-tab-strip-after-list .workspace-tab-add-btn') !== null,
        'desktop renders [+] button in afterList immediately after tabs')
      assert.ok(host.querySelector('.workspace-tab-bar [role="tablist"] .workspace-tab-add-btn') === null,
        '[+] button must sit outside role="tablist"')
      assert.ok(host.querySelector('.workspace-tab-bar .helmx-tab-strip-end .workspace-tab-add-btn') === null,
        '[+] button must not be pushed into far-right end cluster')

      mobileViewport = true
      await mm.notify()
      assert.ok(host.querySelector('.workspace-tab-bar') === null, 'mobile hides tab bar when only 1 tab is open')

      mobileViewport = false
      await mm.notify()
      const firstTabItem = host.querySelector<HTMLElement>('[data-tab-key="c/1"]')
      assert.ok(firstTabItem !== null)
      assert.equal(firstTabItem.getAttribute('data-preview'), null, 'working conversation opens pinned by default')

      await actDo(() => store.actions.openTarget({ kind: 'profiles' }))
      const settingsTabItem = host.querySelector<HTMLElement>('[data-tab-key="settings:profiles"]')
      assert.ok(settingsTabItem !== null)
      assert.equal(settingsTabItem.getAttribute('data-preview'), 'true')

      const settingsTrigger = settingsTabItem.querySelector<HTMLButtonElement>('[role="tab"]')!
      await actDo(() => settingsTrigger.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
      assert.equal(settingsTabItem.getAttribute('data-preview'), null, 'double-click pins preview tab')
      await actDo(() => store.actions.closeWorkspaceTab('settings:profiles'))
      assert.ok(host.querySelector('.workspace-tab-bar') !== null)

      await actDo(() =>
        store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
          params: { note: 'one.md' } }),
      )
      const notesItem = host.querySelector<HTMLElement>('[data-tab-key="screen:builtin:notes/library"]')
      assert.ok(notesItem !== null)
      await actDo(() =>
        notesItem.querySelector<HTMLButtonElement>('[role="tab"]')!.dispatchEvent(new MouseEvent('dblclick',
          { bubbles: true })),
      )
      await actDo(() => store.actions.setScreenParams({ note: 'two.md', folder: 'work' }))
      assert.equal(host.querySelectorAll('[role="tab"]').length, 2,
        'in-screen sp.* updates keep a single Notes Library workspace tab')

      const formattedHash = formatLocationHash(store.getLocationState())
      assert.equal(formattedHash, '#/views/builtin:notes/library?sp.folder=work&sp.note=two.md')
      assert.equal(formattedHash.includes('c/1'), false)

      await actDo(() => store.actions.openTarget({ kind: 'conversation', conversationId: 2 }))
      assert.equal(host.querySelectorAll('[role="tab"]').length, 3)
      mobileViewport = true
      await mm.notify()
      assert.ok(host.querySelector('.workspace-tab-bar') === null, 'mobile hides tab bar even when 3 tabs are open')
      mobileViewport = false
      await mm.notify()
      assert.equal(host.querySelectorAll('[role="tab"]').length, 3)
      await actClick(host.querySelector('[role="tab"][data-tab-key="c/1"]'))
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
      assert.ok(host.querySelector('[data-tab-key="c/2"] .helmx-status-light-done .status-dot-done') !== null,
        'inactive unread conversation tab renders done (green) status dot')

      await actClick(host.querySelector('[role="tab"][data-tab-key="screen:builtin:notes/library"]'))
      assert.deepEqual(
        store.getPrimaryTarget(),
        { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { folder: 'work', note: 'two.md' } },
        'clicking Notes Library tab restores its last sp.* params',
      )

      await actDo(() => store.setLocale('zh-CN'))
      assert.equal(
        host.querySelector('[data-tab-key="screen:builtin:notes/library"] .helmx-tab-strip-label')?.textContent, '笔记库')
      assert.equal(host.querySelector('.workspace-tab-bar [role="tablist"]')?.getAttribute('aria-label'), '已打开的工作区标签页')

      const c2Item = host.querySelector<HTMLElement>('[data-tab-key="c/2"]')!
      const c2TabBtn = c2Item.querySelector<HTMLButtonElement>('[role="tab"]')!
      const c2Ctx = new MouseEvent('contextmenu',
        { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 20 })
      await actDo(() => c2Item.dispatchEvent(c2Ctx))
      await flushMicrotasks()
      assert.equal(c2Ctx.defaultPrevented, true, 'workspace tab right-click opens unified context menu')
      assert.equal(c2Item.getAttribute('data-context-menu-open'), 'true')
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'screen:builtin:notes/library',
        'right-clicking an inactive workspace tab does not switch active tab')

      const c2CtxMenu = document.body.querySelector<HTMLElement>('[role="menu"]')
      assert.ok(c2CtxMenu !== null, 'workspace tab right-click mounts PointDropdownMenu')
      const c2CtxText = c2CtxMenu.textContent ?? ''
      for (const label of ['关闭', '关闭其他标签页', '全部关闭']) assert.ok(c2CtxText.includes(label),
        `zh-CN context menu renders ${label}`)
      assert.ok(c2CtxMenu.querySelector('.helmx-kbd') === null,
        'inactive tab context menu omits active-tab closeShortcut kbd hint')
      await closeEscapeMenu(c2CtxMenu)
      assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
      assert.equal(c2Item.getAttribute('data-context-menu-open'), null)
      assert.ok(document.activeElement === c2TabBtn, 'Escape restores focus to the originating tab button')

      const c2ShiftCtx = new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2, shiftKey: true, clientX: 40, clientY: 20,
      })
      await actDo(() => c2Item.dispatchEvent(c2ShiftCtx))
      assert.equal(c2ShiftCtx.defaultPrevented, false, 'Shift+Right-click passes through to native menu')
      assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

      await actDo(() => store.actions.openTarget({ kind: 'profiles' }))
      const zhMenuBtn = host.querySelector<HTMLButtonElement>('.workspace-tab-bar .helmx-tab-strip-menu-btn')!
      assert.ok(zhMenuBtn !== null)
      await openPointerMenu(zhMenuBtn)
      const menuText = document.body.textContent ?? ''
      assert.equal(menuText.includes('在右侧打开'), false, 'zh-CN actions menu omits self-duplicating 在右侧打开')
      for (const label of ['固定标签页', '关闭其他标签页', '关闭右侧标签页', '全部关闭']) {
        assert.ok(menuText.includes(label), `zh-CN actions menu renders ${label}`)
      }
      await closeEscapeMenu()

      await actDo(() => {
        store.actions.closeWorkspaceTab('settings:profiles')
        store.actions.closeWorkspaceTab('c/2')
        store.actions.activateWorkspaceTab('screen:builtin:notes/library')
      })
      await actDo(() => store.setLocale('en'))

      await actDo(() => store.actions.openTarget({ kind: 'agent', profileId: 'assistant' }))
      assert.ok(host.querySelector('[data-tab-key="agent:assistant"]') !== null)
      const conv99 = makeConv(99, { title: 'Committed Topic', status: 'working' })
      await actDo(() => {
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

      await actClick(committedEl.querySelector('.helmx-tab-strip-close'))
      assert.ok(host.querySelector('[data-tab-key="c/99"]') === null)
      assert.deepEqual(deleteCalls, [], 'closing a tab must NEVER call conversation delete API')
      assert.ok(store.getConversations().some((c) => c.id === 99), 'conversation 99 remains in store')
      assert.deepEqual(store.getPrimaryTarget(), {
        kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { folder: 'work', note: 'two.md' },
      })

      await actDo(() =>
        store.updateLive((s) => ({
          ...s,
          plugins: [mkPlugin('builtin:notes', { enabled: false, status: 'disabled' })],
          uiContributions: [],
        })),
      )
      assert.ok(host.querySelector('[data-tab-key="screen:builtin:notes/library"]') === null)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    })
  })

  test('DOM interactions: trailing [+] opens #/a/<profile>, sole standby fixed: true, closing sole conv lands on #/a/<profile>, Split right menu', async () => {
    const profiles: Profile[] = [
      { id: 'assistant', name: 'Personal Assistant', description: '', skills: [] },
      { id: 'coder', name: 'Coder', description: '', skills: [] },
    ]
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Coding Thread', profileId: 'coder', status: 'idle' })],
      profiles,
      plugins: [mkPlugin('builtin:notes')],
      uiContributions: NOTES_UI,
    })

    await withTabBar(store, async ({ host, rerender }) => {
      const convMenuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')
      assert.ok(convMenuBtn !== null, 'sole conversation tab exposes tab menu button')
      const convMenuLabels = menuLabels(await openPointerMenu(convMenuBtn))
      assert.equal(convMenuLabels.includes('Open in right panel'), false,
        'active primary tab menu omits self-duplicating Open in right panel')
      assert.equal(convMenuLabels.includes('Pin tab'), false, 'already-pinned conversation tab omits Pin tab')
      await closeEscapeMenu()

      const soleConvClose = host.querySelector<HTMLButtonElement>('[data-tab-key="c/1"] .helmx-tab-strip-close')
      assert.ok(soleConvClose !== null, 'sole conversation tab exposes close button')
      await actClick(soleConvClose)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
      assert.equal(formatLocationHash(store.getLocationState()), '#/a/coder')

      const standbyTab = host.querySelector<HTMLElement>('[data-tab-key="agent:coder"]')
      assert.ok(standbyTab !== null)
      assert.equal(standbyTab.getAttribute('data-fixed'), 'true', 'sole standby tab is fixed')
      assert.ok(standbyTab.querySelector('.helmx-tab-strip-close') === null, 'sole standby tab omits close button')

      const standbyMenuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')
      assert.ok(standbyMenuBtn !== null,
        'sole standby tab with closed c/1 history exposes menu button for reopening closed tab')
      const standbyItems = await openPointerMenu(standbyMenuBtn)
      const standbyMenuLabels = menuLabels(standbyItems)
      assert.ok(standbyMenuLabels.includes('Reopen closed tab'), 'sole standby menu offers Reopen closed tab')
      assert.equal(standbyMenuLabels.includes('Close'), false, 'sole standby menu omits Close')
      assert.equal(standbyMenuLabels.includes('Open in right panel'), false,
        'sole standby menu omits Open in right panel')
      const reopenItem = standbyItems.find((el) => el.textContent?.trim() === 'Reopen closed tab')
      assert.ok(reopenItem !== undefined)
      await actClick(reopenItem)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
      const reopenedTab = host.querySelector<HTMLElement>('[data-tab-key="c/1"]')
      assert.ok(reopenedTab !== null, 'Reopen closed tab restores c/1')
      assert.equal(reopenedTab.getAttribute('data-preview'), null, 'reopened tab is pinned')
      await flushMacrotask()

      await actDo(() =>
        store.actions.openTarget(
          { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'roadmap.md' } },
          { tabMode: 'preview' },
        ),
      )
      assert.ok(host.querySelector('[data-tab-key="screen:builtin:notes/library"]') !== null)
      const notesMenuBtn = host.querySelector<HTMLButtonElement>('.workspace-tab-bar .helmx-tab-strip-menu-btn')!
      assert.ok(notesMenuBtn !== null)
      const notesMenuLabels = menuLabels(await openPointerMenu(notesMenuBtn))
      assert.equal(notesMenuLabels.includes('Open in right panel'), false,
        'active primary tab menu omits self-duplicating Open in right panel')
      assert.ok(notesMenuLabels.includes('Pin tab'), 'preview tab menu still offers Pin tab')
      await closeEscapeMenu()

      await actDo(() => {
        store.actions.closeRightStage()
        store.actions.openTarget({ kind: 'overview' })
      })
      const addBtn = host.querySelector<HTMLButtonElement>('.workspace-tab-add-btn')
      assert.ok(addBtn !== null)
      assert.equal(addBtn.getAttribute('aria-label'), 'New topic')
      await actClick(addBtn)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
      assert.equal(formatLocationHash(store.getLocationState()), '#/a/assistant')

      const catalogOnly = makeTestStore({ primaryTarget: { kind: 'overview' }, profiles: [] })
      await actDo(() => store.updateLive((s) => ({ ...s })))
      await rerender(e(TooltipProvider, null,
        e(HelmxExternalStoreContext.Provider, { value: catalogOnly }, e(WorkspaceTabBar))))
      assert.ok(host.querySelector('.workspace-tab-add-btn') === null,
        '[+] omitted when no human-selectable profile exists')
    })
  })

  test('DOM interactions: Close All from [c/1, agent:coder (active)] settles on sole fixed agent:coder without falling back to c/1 profile', async () => {
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Assistant Working', profileId: 'assistant', status: 'working' })],
      profiles: [
        { id: 'assistant', name: 'Personal Assistant', description: '', skills: [] },
        { id: 'coder', name: 'Coder', description: '', skills: [] },
      ],
    })

    await withTabBar(store, async ({ host }) => {
      await actDo(() => store.actions.openTarget({ kind: 'agent', profileId: 'coder' }))
      assert.equal(host.querySelectorAll('[role="tab"]').length, 2)
      assert.ok(host.querySelector('[data-tab-key="c/1"]') !== null)
      const coderTabBefore = host.querySelector<HTMLElement>('[data-tab-key="agent:coder"]')
      assert.ok(coderTabBefore !== null)
      assert.equal(coderTabBefore.getAttribute('data-fixed'), null)

      const stripMenuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')!
      assert.ok(stripMenuBtn !== null)
      const closeAllItem = (await openPointerMenu(stripMenuBtn)).find((el) => el.textContent?.trim() === 'Close all')
      assert.ok(closeAllItem !== undefined, 'active-tab menu includes Close all')
      await actClick(closeAllItem)

      assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
      assert.equal(formatLocationHash(store.getLocationState()), '#/a/coder')
      assert.equal(host.querySelectorAll('[role="tab"]').length, 1)
      assert.ok(host.querySelector('[data-tab-key="c/1"]') === null)
      const coderTabAfter = host.querySelector<HTMLElement>('[data-tab-key="agent:coder"]')
      assert.ok(coderTabAfter !== null)
      assert.equal(coderTabAfter.getAttribute('data-fixed'), 'true')
      assert.ok(coderTabAfter.querySelector('.helmx-tab-strip-close') === null)
    })
  })

  test('App.tsx placement: mounts <WorkspaceTabBar /> directly inside main.helmx-main-stage above .helmx-panes', async () => {
    cleanups.push(mockMatchMedia((q) => q.includes('min-width: 1024px')).restore)

    const convs = [makeConv(1, { title: 'Primary Working', status: 'working' }),
      makeConv(2, { title: 'Second Conv', status: 'idle' })]
    const encoder = new TextEncoder()
    const restoreFetch = stubFetchJson(
      [
        { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
        {
          match: '/api/events',
          respond: (call: RecordedFetchCall) =>
            new Response(
              hangingEventStream(
                (send) => send(encoder.encode(makeSnapshotFrame({ bootId: 'tabs-boot', seq: 1,
                  conversations: convs }))),
                { signal: call.signal },
              ),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            ),
        },
        {
          match: /^\/api\/conversations\/(\d+)(?:\?|$)/,
          respond: (call: RecordedFetchCall) => {
            const id = Number(call.pathname.split('/').pop())
            return { ...(convs.find((c) => c.id === id) ?? makeConv(id)), entries: [] }
          },
        },
        { match: '/api/profiles', respond: DEFAULT_PROFILES },
      ],
      { fallback: [] },
    ).restore
    cleanups.push(restoreFetch)

    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts')
    try {
      await withMountedRoot(e(HelmxStoreProvider, null, e(App)), async ({ host }) => {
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
        assert.ok(tabBar.nextElementSibling === panes,
          'WorkspaceTabBar sits immediately above .helmx-panes spanning both columns')
        assert.ok(primaryPane.querySelector('.workspace-tab-bar') === null,
          'WorkspaceTabBar must NOT mount inside .helmx-primary-pane')
        assert.ok(rightPane.querySelector('.workspace-tab-bar') === null,
          'WorkspaceTabBar must NOT mount inside .helmx-right-pane')
        assert.ok(primaryPane.querySelector('.pane-topbar') !== null, 'primary pane retains its 46px .pane-topbar')
        assert.ok(rightPane.querySelector('.right-stage-tab-bar.helmx-tab-strip-panel') !== null,
          'right pane renders aligned panel-variant right-stage tab bar header')
      })
    } finally {
      window.history.replaceState(null, '', '#/')
    }
  })

  test('recentlyClosed LIFO stack caps at 10, excludes standby, prunes deleted/disabled items, and reopens with sp.* params pinned', () => {
    const convs = Array.from({ length: 13 }, (_, idx) => makeConv(idx + 1, { title: `Topic ${idx + 1}` }))
    const catalog = makeCatalog({ conversations: convs })
    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), { kind: 'conversation', conversationId: 1 },
      catalog, { mode: 'pinned' })
    state = syncWorkspacePrimaryTarget(state, { kind: 'agent', profileId: 'assistant' }, catalog)
    for (let id = 2; id <= 12; id++) {
      state = syncWorkspacePrimaryTarget(state, { kind: 'conversation', conversationId: id }, catalog,
        { mode: 'pinned' })
    }
    state = syncWorkspacePrimaryTarget(
      state,
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'saved.md' } },
      catalog,
      { mode: 'pinned' },
    )

    state = closeWorkspaceTabSet(state, new Set(['agent:assistant']), catalog)
    assert.equal(state.recentlyClosed.some((entry) => entry.key === 'agent:assistant'), false)

    for (let id = 2; id <= 12; id++) state = closeWorkspaceTabSet(state, new Set([`c/${id}`]), catalog)
    state = closeWorkspaceTabSet(state, new Set(['screen:builtin:notes/library']), catalog)

    assert.equal(state.recentlyClosed.length, MAX_RECENTLY_CLOSED_WORKSPACE_TABS)
    assert.equal(state.recentlyClosed[0]?.key, 'screen:builtin:notes/library')
    assert.equal(state.recentlyClosed[1]?.key, 'c/12')

    const reopenedScreen = reopenLastClosedWorkspaceTab(state, catalog)
    assert.equal(reopenedScreen.reopened?.key, 'screen:builtin:notes/library')
    state = reopenedScreen.state
    assert.equal(state.strip.activeKey, 'screen:builtin:notes/library')
    assert.equal(state.strip.tabs.find((t) => t.key === 'screen:builtin:notes/library')?.preview, false)
    assert.deepEqual(resolveWorkspaceTabTarget(state, 'screen:builtin:notes/library'), {
      kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'saved.md' },
    })

    const reopenedOlder = reopenClosedWorkspaceTab(state, catalog, 'c/10')
    assert.equal(reopenedOlder.reopened?.key, 'c/10')
    assert.equal(reopenedOlder.state.strip.activeKey, 'c/10')
    assert.equal(reopenedOlder.state.recentlyClosed.some((entry) => entry.key === 'c/12'), true)
    assert.equal(reopenedOlder.state.recentlyClosed.some((entry) => entry.key === 'c/10'), false)

    const prunedCatalog = makeCatalog({
      conversations: convs.filter((c) => c.id !== 12),
      plugins: [mkPlugin('builtin:notes', { enabled: false, status: 'disabled' })],
      groupedUi: groupUiContributions([]),
    })
    state = reconcileWorkspaceTabsCatalog(state, prunedCatalog)
    assert.equal(state.recentlyClosed.some((entry) => entry.key === 'c/12'), false)
    assert.equal(state.recentlyClosed[0]?.key, 'c/11')
    assert.equal(reopenLastClosedWorkspaceTab(state, prunedCatalog).reopened?.key, 'c/11')
  })

  test('store-owned workspaceTabs: composer-dirty auto-pins without TabStrip dirty dot & logout() clears memory + UiStateStore', () => {
    const sessionMem = createMemoryUiStateStorage()
    const localMem = createMemoryUiStateStorage()
    const uiState = new UiStateStore({ sessionStorage: sessionMem, localStorage: localMem, autoBindUnload: false })
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Draft Conv' }), makeConv(2, { title: 'Closed Conv' })],
      profiles: DEFAULT_PROFILES,
      uiState,
    })

    assert.deepEqual(tabPreviewPairs(store), [['c/1', false]])
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'preview' })
    assert.deepEqual(tabPreviewPairs(store), [['c/1', false], ['c/2', true]])

    try {
      setComposerDirty('composer-2', { hasDraftText: true, editingEntry: false, hasAttachments: false, busy: false }, 2)
      const tabAfterDirty = store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'c/2')
      assert.equal(tabAfterDirty?.preview, false, 'composer dirty auto-pins active preview conversation')
      assert.notEqual(tabAfterDirty?.dirty, true, 'composer dirty must NOT light TabStripItem.dirty dot')
      const persisted = loadWorkspaceScene(
        new UiStateStore({ sessionStorage: createMemoryUiStateStorage(), localStorage: localMem,
          autoBindUnload: false }),
      )
      assert.ok(persisted !== undefined &&
        persisted.tabs.some((t) => t.key === 'c/2'), 'pinned c/2 persisted to localStorage via UiStateStore')

      clearComposerDirty('composer-2')
      assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'c/2')?.preview, false,
        'tab stays pinned after composer clears draft')

      store.actions.closeWorkspaceTab('c/2')
      assert.deepEqual(store.getWorkspaceTabs().recentlyClosed.map((entry) => entry.key), ['c/2'])

      store.prepareLogoutHistoryReset()
      store.finishLogoutStateReset()
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs, [])
      assert.deepEqual(store.getWorkspaceTabs().recentlyClosed, [])
      assert.deepEqual(store.getWorkspaceTabs().targetByKey, {})
      assert.equal(
        loadWorkspaceScene(new UiStateStore({ sessionStorage: sessionMem, localStorage: localMem,
          autoBindUnload: false })),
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
      assert.deepEqual(tabKeys(store), ['c/1', 'c/2', 'c/3'])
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
      assert.deepEqual(tabKeys(store), ['c/1', 'c/2', 'c/3'], 'fully vetoed close keeps every tab open')
      assert.deepEqual(store.getWorkspaceTabs().recentlyClosed, [], 'vetoed tabs never enter recentlyClosed')
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/1',
        'first vetoed tab auto-activates so its confirm UI is visible')

      store.actions.closeAllWorkspaceTabs({ force: true })
      assert.equal(guardCalls, 3, 'force close never calls guards')
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.fixed === true]),
        [['agent:assistant', true]])
      assert.deepEqual(store.getWorkspaceTabs().recentlyClosed.map((entry) => entry.key), ['c/1', 'c/3', 'c/2'],
        'formerly active tab reopens first')
    } finally {
      store.dispose()
    }
  })

  test('sole non-escapable fallback tab marks fixed: true when profiles: [] and relaxes to fixed: false on 2nd tab or profile load', async () => {
    cleanups.push(stubFetchJson({ '/api/profiles': DEFAULT_PROFILES }, { fallback: [] }).restore)
    const store = makeTestStore({ locale: 'en', primaryTarget: { kind: 'profiles' }, conversations: [], profiles: [] })

    await withTabBar(store, async ({ host }) => {
      const initialClose = host.querySelector<HTMLButtonElement>(
        '[data-tab-key="settings:profiles"] .helmx-tab-strip-close')
      assert.ok(initialClose !== null)
      await actClick(initialClose)
      const fixedTab = store.getWorkspaceTabs().strip.tabs[0]
      assert.equal(fixedTab?.key, 'settings:profiles')
      assert.equal(fixedTab?.fixed, true)
      assert.equal(fixedTab?.preview, false)
      assert.ok(host.querySelector('[data-tab-key="settings:profiles"] .helmx-tab-strip-close') === null,
        'fixed non-escapable fallback tab omits close button')

      await actDo(() => store.actions.openTarget({ kind: 'models' }))
      assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.fixed]), [
        ['settings:profiles', false],
        ['settings:models', false],
      ])
      await actDo(() => {
        store.actions.closeWorkspaceTab('settings:models')
        store.actions.closeWorkspaceTab('settings:profiles')
      })
      assert.equal(store.getWorkspaceTabs().strip.tabs[0]?.fixed, true)

      await actDo(() => store.actions.refreshAssets())
      assert.equal(store.getWorkspaceTabs().strip.tabs[0]?.fixed, false)
      assert.ok(host.querySelector('[data-tab-key="settings:profiles"] .helmx-tab-strip-close') !== null,
        'sole fallback tab exposes close button once a selectable profile becomes available')
    })
  })

  test('desktop inline rightMaximized hides <WorkspaceTabBar /> and restores it when un-maximized', async () => {
    cleanups.push(mockMatchMedia((q) => q.includes('min-width: 1024px')).restore)
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1), makeConv(2)],
      rightTarget: { kind: 'conversation', conversationId: 2 },
    })

    await withTabBar(store, async ({ host }) => {
      assert.ok(host.querySelector('.workspace-tab-bar') !== null, 'desktop shows tab bar before rightMaximized')
      await actDo(() => store.actions.setRightMaximized(true))
      assert.ok(host.querySelector('.workspace-tab-bar') === null,
        'desktop inline rightMaximized hides WorkspaceTabBar')
      await actDo(() => store.actions.setRightMaximized(false))
      assert.ok(host.querySelector('.workspace-tab-bar') !== null, 'un-maximizing right stage restores WorkspaceTabBar')
    })
  })

  test('sidebar default pinned working items & preview/explicit-pin nav shells: conversations open pinned, views & settings open preview and replace in-place, and double-click/Ctrl+Click/middle-click pin them', async () => {
    const sidebarUi: HelmxStoreValue['uiContributions'] = [
      ...NOTES_UI,
      { pluginId: 'builtin:notes', surface: 'sidebar.item',
        spec: { id: 'notes-nav', label: { en: 'Notes', 'zh-CN': '笔记' }, icon: 'notebook-pen',
          target: 'screen:builtin:notes/library', quickEntry: true } },
      { pluginId: 'builtin:triggers', surface: 'screen',
        spec: { id: 'overview', label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock',
          client: { module: 'client.tsx', export: 'TriggersScreen' } } },
      { pluginId: 'builtin:triggers', surface: 'sidebar.item',
        spec: { id: 'triggers-nav', label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock',
          target: 'screen:builtin:triggers/overview', order: 10 } },
      { pluginId: 'builtin:workflow', surface: 'screen',
        spec: { id: 'library', label: { en: 'Workflows', 'zh-CN': '工作流' }, icon: 'workflow',
          client: { module: 'client.tsx', export: 'WorkflowScreen' } } },
      { pluginId: 'builtin:workflow', surface: 'sidebar.item',
        spec: { id: 'workflow-nav', label: { en: 'Workflows', 'zh-CN': '工作流' }, icon: 'workflow',
          target: 'screen:builtin:workflow/library', order: 20 } },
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
      plugins: [mkPlugin('builtin:notes'), mkPlugin('builtin:triggers'), mkPlugin('builtin:workflow')],
      uiContributions: sidebarUi,
    })

    await withMountedRoot(e(HostStoreProviders, { value: store }, e(TooltipProvider, null, e(Sidebar))),
      async ({ host }) => {
      const tabPreview = (key: string) => store.getWorkspaceTabs().strip.tabs.find((t) => t.key === key)?.preview
      const convTwoBtn = host.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="Conv Two"]')!
      assert.ok(convTwoBtn !== null)
      await actClick(convTwoBtn)
      assert.equal(tabPreview('c/2'), false)

      const convThreeBtn = host.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="Conv Three"]')!
      assert.ok(convThreeBtn !== null)
      await actDo(() => convThreeBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
      assert.equal(tabPreview('c/3'), false)

      const modClickInit = isApplePlatform() ? { metaKey: true } : { ctrlKey: true }
      await actClick(convTwoBtn, modClickInit)
      assert.equal(tabPreview('c/2'), false)

      const convOneItem = host.querySelector<HTMLButtonElement>(
        'button.sidebar-overview-open[title="Conv One"]')!.closest('.sidebar-overview-head')!
      const menuBtn = convOneItem.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!
      assert.ok(menuBtn !== null)
      const menuItems = await openPointerMenu(menuBtn)
      assert.equal(menuLabels(menuItems).includes('Open in pinned tab'), false,
        'row menu omits redundant Open in pinned tab')
      const openSplitItem = menuItems.find(
        (el) => (el.querySelector(
          '.helmx-dropdown-item-label')?.textContent ?? el.textContent)?.trim() === 'Open in right panel',
      )
      assert.ok(openSplitItem !== undefined, 'row menu retains Open in right panel')
      assert.equal(openSplitItem.querySelector('.helmx-kbd')?.textContent, 'Ctrl+Enter')
      await closeEscapeMenu()

      const quickBtn = host.querySelector<HTMLButtonElement>('button.rail-quick-btn')!
      assert.ok(quickBtn !== null)
      await actDo(() => quickBtn.dispatchEvent(new MouseEvent('auxclick',
        { button: 1, bubbles: true, cancelable: true })))
      assert.equal(tabPreview('screen:builtin:notes/library'), false)

      await actDo(() => store.actions.closeWorkspaceTab('screen:builtin:notes/library'))
      const viewsSpaceBtn = host.querySelector<HTMLButtonElement>('button.rail-space-btn[aria-label^="Views space"]')!
      assert.ok(viewsSpaceBtn !== null)
      await actClick(viewsSpaceBtn)
      assert.equal(tabPreview('screen:builtin:triggers/overview'), true,
        'Views space opens default single-page view as preview tab')
      assert.equal(
        Array.from(host.querySelectorAll<HTMLButtonElement>(
          '.sidebar-views-unpinned .nav-open')).some((btn) => btn.textContent?.includes('Notes')),
        false,
        'quickEntry Notes is excluded from unpinned views list',
      )
      assert.equal(
        Array.from(host.querySelectorAll<HTMLButtonElement>(
          '[data-testid="sidebar-pinned-views-section"] .nav-open')).some((btn) => btn.textContent?.includes('Notes')),
        true,
        'quickEntry Notes is exposed in pinned views section with split entry',
      )
      const findNavBtn = (sel: string, text: string) =>
        Array.from(host.querySelectorAll<HTMLButtonElement>(sel)).find((btn) => btn.textContent?.includes(text))!
      const triggersViewBtn = findNavBtn('.sidebar-group .nav-open', 'Triggers')
      const workflowViewBtn = findNavBtn('.sidebar-group .nav-open', 'Workflows')
      assert.ok(triggersViewBtn !== undefined, 'Views space lists regular Triggers screen entry')
      assert.ok(workflowViewBtn !== undefined, 'Views space lists regular Workflows screen entry')

      await actClick(workflowViewBtn)
      assert.equal(tabKeys(store).includes('screen:builtin:triggers/overview'), false,
        'single-clicking another view replaces preview view in-place')
      assert.equal(tabPreview('screen:builtin:workflow/library'), true)

      await actDo(() => workflowViewBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
      assert.equal(tabPreview('screen:builtin:workflow/library'), false, 'double-click pins preview view tab')
      await actClick(triggersViewBtn, { ctrlKey: true })
      assert.equal(tabPreview('screen:builtin:triggers/overview'), false,
        'Ctrl+Click opens view pinned without replacing existing pinned view')
      assert.equal(tabKeys(store).includes('screen:builtin:workflow/library'), true)

      const settingsSpaceBtn = host.querySelector<HTMLButtonElement>(
        'button.rail-space-btn[aria-label^="Settings space"]')!
      assert.ok(settingsSpaceBtn !== null)
      await actClick(settingsSpaceBtn)
      assert.equal(tabPreview('settings:profiles'), true)

      const modelsBtn = findNavBtn('.settings-nav .nav-open', 'Models')
      assert.ok(modelsBtn !== undefined)
      await actClick(modelsBtn, { ctrlKey: true })
      assert.equal(tabPreview('settings:models'), false)

      const pluginsBtn = findNavBtn('.settings-nav .nav-open', 'Plugin Center')
      assert.ok(pluginsBtn !== undefined)
      await actDo(() => pluginsBtn.dispatchEvent(new MouseEvent('auxclick',
        { button: 1, bubbles: true, cancelable: true })))
      assert.equal(tabPreview('settings:plugins'), false)
    })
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
      workbenchOpen: false, rightOpen: false, sidebarCollapsed: false,
      themePreference: 'dark', localePref: 'en', quietNotifyEnabled: false,
      conversations: [conv1, conv2], background: new Map(), profiles: DEFAULT_PROFILES,
      templates: [], providers: [], credentials: [], models: [], skills: [], nodes: [],
      plugins: [mkPlugin('builtin:notes')], enabledPluginIds: new Set(['builtin:notes']),
      actions: [], pluginConfigCatalog: [], groupedUi, scopedPluginCommands: [],
      openWorkspaceTabKeys: new Set(['c/1', 'overview', 'screen:builtin:notes/library', 'settings:models']),
      reopenableWorkspaceTab: { key: 'c/3', label: 'Closed Conv 3' },
      locale: 'en', t: createWebTranslator('en'),
      setWorkbenchOpen: () => {}, closeRightStage: () => {}, reopenLastClosedWorkspaceTab: () => {},
      onInvokePluginCommand: () => {}, openTargetRaw: () => {}, openShortcuts: () => {},
      toggleTheme: () => {}, setLocale: () => {}, setQuietNotify: async () => {},
    }

    const catalog = collectOmniboxDomainCatalog(ctx)
    const OPEN = { label: 'Open', tone: 'neutral' }
    assert.deepEqual(catalog.conversationItems.find((i) => i.id === 'conv:1')?.statusBadge, OPEN)
    assert.equal(catalog.conversationItems.find((i) => i.id === 'conv:2')?.statusBadge, undefined,
      'unopened conversation must not carry Open badge')

    for (const [id, expected, msg] of [
      ['builtin:open-overview', OPEN],
      ['builtin:overview-archived', undefined, 'filtered overview bucket must not carry Open badge'],
      ['view:builtin:notes/library', OPEN],
      ['builtin:open-provider-auth', OPEN],
      ['builtin:open-models-defaults', undefined, 'models sub-tab must not carry Open badge'],
    ] as const) {
      assert.deepEqual(catalog.pageItems.find((i) => i.id === id)?.statusBadge, expected, msg)
    }
    const assistantStandbyItem = catalog.pageItems.find((i) => i.intent.type === 'navigate' &&
      i.intent.target.kind === 'agent')
    assert.equal(assistantStandbyItem?.statusBadge, undefined, 'agent standby must never carry Open badge')

    const preservedCatalog = collectOmniboxDomainCatalog(ctx, [{
      id: 'test-badge-preserve',
      buildPageItems: () => [{
        id: 'test:overview-custom-badge', kind: 'page', scope: 'pages', group: 'pages',
        title: 'Custom Overview', statusBadge: { label: 'Custom', tone: 'warn' },
        searchTerms: { primary: ['Custom Overview'] }, intent: { type: 'navigate', target: { kind: 'overview' } },
      }],
    }])
    assert.deepEqual(preservedCatalog.pageItems[0]?.statusBadge, { label: 'Custom', tone: 'warn' },
      'existing statusBadge must not be overwritten')

    const reopenCmd = catalog.commandItems.find((item) => item.id === 'builtin:reopen-closed-tab')
    assert.ok(reopenCmd !== undefined, 'builtin:reopen-closed-tab exposed when reopenableWorkspaceTab exists')
    assert.equal(reopenCmd?.subtitle, 'Closed Conv 3')
    assert.equal(
      collectOmniboxDomainCatalog({ ...ctx,
        reopenableWorkspaceTab: null }).commandItems.some((i) => i.id === 'builtin:reopen-closed-tab'),
      false,
      'builtin:reopen-closed-tab omitted when no reopenable closed tab exists',
    )

    const wbGroupedUi = {
      ...groupedUi,
      workbenchPanels: [
        { pluginId: 'builtin:changes', spec: { id: 'changes', label: 'Changes', icon: 'file-diff' } },
        { pluginId: 'sample', spec: { id: 'plain', label: 'Plain' } },
      ],
    }
    const iconCases: Array<[Parameters<typeof resolveRightFrameIcon>[0], typeof groupedUi, string]> = [
      [{ kind: 'overview' }, groupedUi, 'activity'],
      [{ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' }, groupedUi, 'notebook-pen'],
      [{ kind: 'screen', pluginId: 'builtin:unknown', screenId: 'missing' }, groupedUi, 'layout-grid'],
      [{ kind: 'workbench', tab: 'artifacts' }, wbGroupedUi, 'paperclip'],
      [{ kind: 'workbench', tab: 'plugin:builtin:changes/changes' }, wbGroupedUi, 'file-diff'],
      [{ kind: 'workbench', tab: 'plugin:sample/plain' }, wbGroupedUi, 'layers'],
    ]
    for (const [frame, ui, expected] of iconCases) assert.equal(resolveRightFrameIcon(frame, ui), expected)
  })

  test('async standby commit before SSE delivers new conversation never bounces primaryTarget back and replaces agent tab in-place once SSE arrives', () => {
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Existing Conv' })],
      profiles: DEFAULT_PROFILES,
    })

    store.actions.pinWorkspaceTab('c/1')
    store.actions.openTarget({ kind: 'agent', profileId: 'assistant' })
    assert.deepEqual(tabKeys(store), ['c/1', 'agent:assistant'])

    store.actions.openTarget(
      { kind: 'conversation', conversationId: 9 },
      { history: 'replace', tabMode: 'pinned', replaceTarget: { kind: 'agent', profileId: 'assistant' } },
    )
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 },
      'navigating to committed conv #9 before SSE must never bounce back')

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
      spec: { id: 'tasks', label: 'Tasks', badge: { doc: 'run-badges', byConversationField: 'byConversation' } },
    }
    const conv1 = makeConv(1, { title: 'Primary Idle', status: 'idle' })
    const conv2 = makeConv(2, { title: 'Split Idle', status: 'idle' })
    const store = makeTestStore({
      locale: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightStage: { tabs: [{ kind: 'conversation', conversationId: 2 }], activeKey: 'c:2', mru: ['c:2'] },
      rightCollapsed: false,
      conversations: [conv1, conv2],
      uiContributions: [workflowPanel],
      pluginDocs: {},
      profiles: DEFAULT_PROFILES,
    })

    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(React.Fragment, null, e(WorkspaceTabBar),
          e(RightStageShell, { inline: true, activeConversationId: 1, renderTargetPane: () => null })),
      ),
      async ({ host }) => {
        assert.ok(host.querySelector('[data-tab-key="c/1"] .helmx-status-light-background') === null)
        assert.ok(host.querySelector('[data-tab-key="c:2"] .helmx-status-light-background') === null)

        await actDo(() =>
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
          })),
        )
        const wsLight = host.querySelector<HTMLElement>('[data-tab-key="c/1"] .helmx-status-light-background')
        assert.ok(wsLight !== null, 'active workspace tab renders hollow blue background light')
        assert.ok(wsLight.querySelector('.status-dot-background') !== null)
        assert.equal(wsLight.getAttribute('title'), 'Idle · background task: 2 running')

        const rsLight = host.querySelector<HTMLElement>('[data-tab-key="c:2"] .helmx-status-light-background')
        assert.ok(rsLight !== null, 'right-stage tab renders hollow blue background light')
        assert.ok(rsLight.querySelector('.status-dot-background') !== null)
        assert.equal(rsLight.getAttribute('title'), 'Idle · background task: 1 running')

        await actDo(() =>
          store.updateLive((s) => ({
            ...s,
            pluginDocs: {
              ...s.pluginDocs,
              'builtin:workflow/run-badges': { byConversation: { '1': { count: 2, tone: 'neutral' },
                '2': { count: 1, tone: 'neutral' } } },
            },
          })),
        )
        assert.ok(host.querySelector('[data-tab-key="c/1"] .helmx-status-light-background') === null)
        assert.ok(host.querySelector('[data-tab-key="c:2"] .helmx-status-light-background') === null)

        await actDo(() =>
          store.updateLive((s) => ({
            ...s,
            conversations: [{ ...conv1, contextUsage: { tokens: 2500, compacting: true } }, conv2],
          })),
        )
        const compactingLight = host.querySelector<HTMLElement>('[data-tab-key="c/1"] .helmx-status-light-background')
        assert.ok(compactingLight !== null, 'compacting conversation lights hollow blue ring on workspace tab')
        assert.ok(compactingLight.querySelector('.status-dot-background') !== null)
        assert.equal(compactingLight.getAttribute('title'), 'Idle · background task: Compacting context')
      },
    )
  })

  test('multi-doc screen workspaceTabs: canonical keys, lossless parse, cold-boot re-keying, sidebar MRU restore, and host port openTarget/closeTarget', () => {
    const multiDocUi = makeMultiDocUi('builtin:notes', 'library', { en: 'Notes', 'zh-CN': '笔记' }, {
      keyParams: ['vault',
        'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path', clientExport: 'NotesScreen',
    })
    const groupedUi = groupUiContributions(multiDocUi)
    const screens = groupedUi.screens

    assert.equal(
      targetToWorkspaceTabKey({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
        params: { vault: 'work' } }, screens),
      'screen:builtin:notes/library',
      'missing requiredKeyParams falls back to base screen tab key',
    )
    const docTarget: ResolvedTarget = {
      kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
      params: { vault: 'my vault', path: 'inbox/hello world.md', extra: 'ignored' },
    }
    const docKey = targetToWorkspaceTabKey(docTarget, screens)
    assert.equal(docKey, 'screen:builtin:notes/library?path=inbox%2Fhello%20world.md&vault=my%20vault')
    assert.equal(screenBaseKey('builtin:notes', 'library'), 'screen:builtin:notes/library')
    assert.equal(isPersistableWorkspaceTabKey(docKey), true)
    assert.deepEqual(parseScreenTabKey(docKey), {
      pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/hello world.md', vault: 'my vault' },
    })
    assert.deepEqual(parseWorkspaceTabKeyToTarget(docKey), {
      kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/hello world.md',
        vault: 'my vault' },
    })
    assert.equal(parseScreenTabKey('screen:builtin:notes/library?'), null, 'trailing empty query is rejected')

    const catalog = makeCatalog({ conversations: [makeConv(1)], groupedUi })

    const itemFromBasename = buildWorkspaceTabItem(docKey, catalog, true)
    assert.equal(itemFromBasename.label, 'hello world.md')
    assert.equal(itemFromBasename.icon, 'file-text')
    assert.equal(buildWorkspaceTabItem(docKey, catalog, true, 'Hello World').label, 'Hello World')
    const itemFromDynamic = buildWorkspaceTabItem(docKey, catalog, true, 'Hello World',
      { title: 'Live Title', icon: 'sparkles', dirty: true })
    assert.equal(itemFromDynamic.label, 'Live Title')
    assert.equal(itemFromDynamic.icon, 'sparkles')
    assert.equal(itemFromDynamic.dirty, true)

    const preCatalog: WorkspaceTabsCatalog = { ...catalog, pluginsLoaded: false,
      groupedUi: { screens: [], sidebarItems: [] } }
    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), docTarget, preCatalog, { mode: 'pinned' })
    assert.equal(state.strip.activeKey, 'screen:builtin:notes/library')
    const rekeyed = rekeyPreCatalogScreenTabs(state, screens)
    assert.equal(rekeyed.rekeyed.get('screen:builtin:notes/library'), docKey)
    assert.equal(rekeyed.state.strip.activeKey, docKey)
    state = reconcileWorkspaceTabsCatalog(rekeyed.state, catalog)
    assert.deepEqual(tabKeys(state), [docKey])
    assert.equal(state.strip.activeKey, docKey)

    const noteATarget: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
      params: { path: 'a.md' } }
    const noteBTarget: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
      params: { path: 'b.md' } }
    let tabState = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), noteATarget, catalog, { mode: 'pinned' })
    tabState = syncWorkspacePrimaryTarget(tabState, noteBTarget, catalog, { mode: 'pinned' })
    assert.deepEqual(
      resolveSidebarTabTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' }, tabState, screens),
      noteBTarget,
      'sidebar rail click restores MRU open multi-doc tab',
    )

    const store = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1)], profiles: DEFAULT_PROFILES,
      plugins: [mkPlugin('builtin:notes')], uiContributions: multiDocUi,
    })
    const hostPort = createPluginClientHostPort(store)
    hostPort.openTarget('screen:builtin:notes/library?vault=default&path=a.md', { tabMode: 'pinned', history: 'push' })
    const noteAKey = 'screen:builtin:notes/library?path=a.md&vault=default'
    assert.equal(store.getWorkspaceTabs().strip.activeKey, noteAKey)
    assert.equal(store.getWorkspaceTabs().strip.tabs.find((t) => t.key === noteAKey)?.preview, false)
    assert.equal(store.pendingHistoryMode, 'push')

    hostPort.closeTarget?.('screen:builtin:notes/library?vault=default&path=a.md', { force: true })
    assert.equal(tabKeys(store).includes(noteAKey), false,
      'hostPort.closeTarget closes matching multi-doc workspace tab')
    store.dispose()
  })

  test('Activity Rail uses WorkspaceTabs MRU exclusively: restores pinned tabs by MRU and falls back cleanly when tabs are closed or preview-replaced', () => {
    const multiDocUi = makeMultiDocUi('builtin:notes', 'library', 'Notes Library', {
      keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path',
      clientExport: 'NotesLibraryScreen', sidebar: { id: 'notes-library', quickEntry: true },
    })
    const baseEntry: ResolvedTarget = { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' }
    const noteTarget = (path: string): ResolvedTarget => ({ ...baseEntry, params: { path } })
    const [noteATarget, noteBTarget, noteCTarget] = ['a.md', 'b.md', 'c.md'].map(noteTarget) as [ResolvedTarget,
      ResolvedTarget, ResolvedTarget]

    const store = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1), makeConv(2)], profiles: DEFAULT_PROFILES,
      plugins: [mkPlugin('builtin:notes')], uiContributions: multiDocUi,
    })
    try {
      const screens = store.getGroupedUi().screens
      const resolveNotesEntry = () => resolveSidebarTabTarget(baseEntry, store.getWorkspaceTabs(), screens)

      store.actions.openTarget(noteATarget, { tabMode: 'pinned' })
      store.actions.openTarget(noteBTarget, { tabMode: 'pinned' })
      assert.deepEqual(resolveNotesEntry(), noteBTarget)

      store.actions.closeWorkspaceTab('screen:builtin:notes/library?path=b.md')
      assert.deepEqual(resolveNotesEntry(), noteATarget)

      store.actions.closeAllWorkspaceTabs()
      assert.deepEqual(resolveNotesEntry(), baseEntry,
        'clicking sidebar Notes entry after closing all tabs opens clean All Notes list instead of last closed note')

      store.actions.openTarget(noteCTarget, { tabMode: 'preview' })
      assert.deepEqual(resolveNotesEntry(), noteCTarget)
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'preview' })
      assert.deepEqual(resolveNotesEntry(), baseEntry,
        'once explicit preview Note C is replaced, clicking Notes rail opens clean base view')

      store.actions.openTarget(noteCTarget, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'pinned' })
      store.actions.closeWorkspaceTab('screen:builtin:notes/library?path=c.md')
      assert.deepEqual(resolveNotesEntry(), baseEntry)

      store.actions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'profiles' }, { tabMode: 'pinned' })
      store.actions.openSpace('conversations')
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 },
        'restores MRU pinned conversation c/2')

      store.actions.closeWorkspaceTab('c/2')
      store.actions.openSpace('settings')
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'profiles' })
      store.actions.openSpace('conversations')
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 },
        'falls back to surviving pinned conversation c/1')

      store.actions.openSpace('settings')
      store.actions.closeWorkspaceTab('c/1')
      store.actions.openSpace('conversations')
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' },
        'after closing all conversation tabs, clicking conversations rail opens clean standby default')
    } finally {
      store.dispose()
    }
  })

  test('screen dynamic statusTone/statusLabel maps cleanly onto WorkspaceTabs and RightStageShell tabs (including null clear & hidden Activity updates)', async () => {
    const multiDocUi = makeMultiDocUi('ext:term', 'workspace', { en: 'Terminal', 'zh-CN': '终端' }, {
      icon: 'terminal', keyParams: ['session'], requiredKeyParams: ['session'],
      itemIcon: 'terminal', titleParam: 'session', clientExport: 'TerminalScreen',
    })
    const groupedUi = groupUiContributions(multiDocUi)
    const catalog = makeCatalog({ conversations: [], plugins: [mkPlugin('ext:term')], groupedUi, locale: 'zh-CN' })
    const tabKey = 'screen:ext:term/workspace?session=s1'

    const workingItem = buildWorkspaceTabItem(tabKey, catalog, false, undefined,
      { title: 'bash', statusTone: 'working', statusLabel: '工作中' })
    assert.equal(workingItem.statusTone, 'working')
    assert.equal(workingItem.statusLabel, '工作中')

    const clearedItem = buildWorkspaceTabItem(tabKey, catalog, false, undefined,
      { title: 'bash', statusTone: null, statusLabel: '工作中' })
    assert.equal(clearedItem.statusTone, undefined)
    assert.equal(clearedItem.statusLabel, undefined)

    let state = syncWorkspacePrimaryTarget(
      createEmptyWorkspaceTabsState(),
      { kind: 'screen', pluginId: 'ext:term', screenId: 'workspace', params: { session: 's1' } },
      catalog,
      { mode: 'pinned' },
    )
    state = applyWorkspaceTabDynamicMeta(state, tabKey, { title: 'bash', statusTone: 'working', statusLabel: '工作中' },
      catalog)
    assert.equal(state.strip.tabs[0]?.statusTone, 'working')
    assert.equal(state.strip.tabs[0]?.statusLabel, '工作中')

    state = applyWorkspaceTabDynamicMeta(state, tabKey, { title: 'bash', statusTone: null }, catalog)
    assert.equal(state.strip.tabs[0]?.statusTone, undefined, 'null statusTone clears existing TabStripItem.statusTone')
    assert.equal(state.strip.tabs[0]?.statusLabel, undefined)

    const rightScreenFrame = { kind: 'screen' as const, pluginId: 'ext:term', screenId: 'workspace',
      params: { session: 's1' } }
    const rightScreenKey = 'views:ext:term/workspace'
    const rightMetaMap = new Map<string, ScreenTabMetaUpdate>([[rightScreenKey,
      { title: 'zsh', statusTone: 'blocked', statusLabel: '等待输入' }]])
    const rightArgs = {
      rightStage: { tabs: [rightScreenFrame], activeKey: rightScreenKey, mru: [rightScreenKey] },
      conversations: [
        ], dynamicMetaByKey: rightMetaMap, groupedUi, locale: 'zh-CN' as const, t: createWebTranslator('zh-CN'),
    }
    const rightItems = buildRightStageTabStripItems(rightArgs)
    assert.equal(rightItems[0]?.label, 'zsh')
    assert.equal(rightItems[0]?.statusTone, 'blocked')
    assert.equal(rightItems[0]?.statusLabel, '等待输入')

    rightMetaMap.set(rightScreenKey, { title: 'zsh', statusTone: null })
    const clearedRightItems = buildRightStageTabStripItems(rightArgs)
    assert.equal(clearedRightItems[0]?.statusTone, undefined)
    assert.equal(clearedRightItems[0]?.statusLabel, undefined)

    let pushRightMeta: ((meta: ScreenTabMetaUpdate) => void) | null = null
    const store = makeTestStore({
      localePreference: 'zh-CN',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1)], profiles: DEFAULT_PROFILES,
      plugins: [mkPlugin('ext:term')], uiContributions: multiDocUi,
      rightStage: { tabs: [rightScreenFrame, { kind: 'overview' }], activeKey: rightScreenKey,
        mru: [rightScreenKey, 'overview'] },
      rightCollapsed: false,
    })

    try {
      await withMountedRoot(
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
                if (target.kind === 'screen') pushRightMeta = options?.onTabMetaChange ?? null
                return e('div', { 'data-right-pane': target.kind }, target.kind)
              },
            }),
          ),
        ),
        async ({ host }) => {
          await flushMicrotasks()
          const rightTab = () =>
            host.querySelector<HTMLElement>(
              `.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="${rightScreenKey}"]`)

          await actDo(() => pushRightMeta?.({ title: 'zsh', statusTone: 'working' as StatusLightTone,
            statusLabel: '工作中' }))
          assert.ok(rightTab()?.querySelector('.helmx-tab-strip-status[data-tone="working"]') !== null)
          assert.equal(rightTab()?.querySelector('.helmx-tab-strip-status')?.getAttribute('title'), '工作中')

          await actDo(() => store.actions.activateRightTab('overview'))
          assert.ok(rightTab()?.querySelector('.helmx-tab-strip-status[data-tone="working"]') !== null,
            'right-stage screen statusTone survives <Activity mode="hidden">')

          await actDo(() => pushRightMeta?.({ title: 'zsh', statusTone: 'done', statusLabel: '已完成' }))
          assert.ok(rightTab()?.querySelector('.helmx-tab-strip-status[data-tone="done"]') !== null)

          await actDo(() => pushRightMeta?.({ title: 'zsh', statusTone: null }))
          assert.ok(rightTab()?.querySelector('.helmx-tab-strip-status') === null,
            'null statusTone clears right-stage tab StatusLight dot')
        },
      )
    } finally {
      store.dispose()
    }
  })

  test('declarative workspaceTabs.itemStatus projects live SSE pluginDocs status lights onto unvisited/background tabs, suppresses done when active, and avoids redundant scene persistence', async () => {
    const TERMINAL_ITEM_STATUS_UI = makeMultiDocUi('ext:runner', 'workspace', { en: 'Runner', 'zh-CN': '运行器' }, {
      icon: 'terminal', keyParams: ['id'], requiredKeyParams: ['id'], itemIcon: 'terminal', titleParam: 'id',
      itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' },
    })
    const store = makeTestStore({
      locale: 'zh-CN', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Main Chat' })],
      plugins: [mkPlugin('ext:runner')], uiContributions: TERMINAL_ITEM_STATUS_UI, profiles: DEFAULT_PROFILES,
      pluginDocs: {
        'ext:runner/summary': {
          terminals: [{ id: 'job-1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } }],
        },
      },
    })
    const pushSummaryDoc = (terminals: ReadonlyArray<Record<string, unknown>>): void =>
      store.updateLive((s) => ({ ...s, pluginDocs: { ...s.pluginDocs, 'ext:runner/summary': { terminals } } }))

    try {
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace',
        params: { id: 'job-1' } }, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })

      const tabKey = 'screen:ext:runner/workspace?id=job-1'
      const getTab = () => store.getWorkspaceTabs().strip.tabs.find((t) => t.key === tabKey)

      assert.equal(getTab()?.statusTone, 'working')
      assert.equal(getTab()?.statusLabel, '工作中')

      store.setWorkspaceTabDynamicMeta(tabKey, { title: 'Build Job', statusTone: 'failed', statusLabel: '旧异常' })
      assert.equal(getTab()?.label, 'Build Job')
      assert.equal(getTab()?.statusTone, 'working', 'live itemStatus doc wins over stale dynamicMeta.statusTone')

      pushSummaryDoc([{ id: 'job-1', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } }])
      assert.equal(getTab()?.statusTone, 'done')
      assert.equal(getTab()?.statusLabel, '已完成')

      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace',
        params: { id: 'job-1' } })
      assert.equal(getTab()?.statusTone, undefined, 'active tab suppresses done dot immediately')
      assert.equal(getTab()?.statusLabel, undefined)

      pushSummaryDoc([{ id: 'job-1', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } }])
      assert.equal(getTab()?.statusTone, 'blocked')
      assert.equal(getTab()?.statusLabel, '待确认')

      pushSummaryDoc([{ id: 'job-1', statusTone: null }])
      assert.equal(getTab()?.statusTone, undefined)
      assert.equal(getTab()?.statusLabel, undefined)
    } finally {
      store.dispose()
    }
  })

  test('directory base tab aggregates workspaceTabs.itemStatus excluding viewed doc item, and single-page screen tab projects sidebarItem.badge onto [N] TabCountButton', async () => {
    const MIXED_SCREEN_UI: typeof NOTES_UI = [
      ...makeMultiDocUi('ext:runner', 'workspace', { en: 'Runner', 'zh-CN': '运行器' }, {
        icon: 'terminal', keyParams: ['id'], requiredKeyParams: ['id'], itemIcon: 'terminal', titleParam: 'id',
        itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' },
        sidebar: { id: 'runner', quickEntry: true },
      }),
      {
        pluginId: 'ext:monitor', surface: 'sidebar.item',
        spec: {
          id: 'monitor', label: { en: 'Monitor',
            'zh-CN': '监控' }, icon: 'activity', target: 'screen:ext:monitor/dashboard',
          badge: { doc: 'alerts', countField: 'count', toneField: 'tone', dotField: 'running',
            summaryField: 'summary' },
        },
      },
      { pluginId: 'ext:monitor', surface: 'screen',
        spec: { id: 'dashboard', label: { en: 'Monitor', 'zh-CN': '监控' }, icon: 'activity' } },
    ]
    const store = makeTestStore({
      locale: 'zh-CN', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Main Chat' })],
      plugins: [mkPlugin('ext:runner'), mkPlugin('ext:monitor')],
      uiContributions: MIXED_SCREEN_UI, profiles: DEFAULT_PROFILES,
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
    const pushDoc = (docKey: string, value: unknown): void =>
      store.updateLive((s) => ({ ...s, pluginDocs: { ...s.pluginDocs, [docKey]: value } }))
    const bgLight = () =>
      resolveBackgroundTabsStatusLight(store.getWorkspaceTabs().strip.tabs, store.getWorkspaceTabs().strip.activeKey)

    try {
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace' }, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })

      const dirKey = 'screen:ext:runner/workspace'
      const getTab = (k: string) => store.getWorkspaceTabs().strip.tabs.find((t) => t.key === k)

      assert.equal(getTab(dirKey)?.statusTone, 'working')
      assert.equal(getTab(dirKey)?.statusLabel, '工作中')
      assert.equal(bgLight()?.statusTone, 'working',
        'mobile [N] TabCountButton surfaces background directory tab status')

      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace',
        params: { id: 'job-1' } }, { tabMode: 'pinned' })
      assert.equal(getTab(dirKey)?.statusTone, undefined, 'background directory tab excludes currently active doc item')
      assert.equal(bgLight(), null, 'mobile [N] stays calm when the only working item is the active tab')

      pushDoc('ext:runner/summary', {
        terminals: [
          { id: 'job-1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
          { id: 'job-2', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
        ],
      })
      assert.equal(getTab(dirKey)?.statusTone, 'blocked')
      assert.equal(bgLight()?.statusTone, 'blocked')

      pushDoc('ext:runner/summary',
        { terminals: [{ id: 'job-2', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } }] })
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:runner', screenId: 'workspace' })
      assert.equal(getTab(dirKey)?.statusTone, undefined, 'active directory tab suppresses green done dot')

      const monitorKey = 'screen:ext:monitor/dashboard'
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:monitor', screenId: 'dashboard' },
        { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
      assert.equal(getTab(monitorKey)?.statusTone, undefined)

      pushDoc('ext:monitor/alerts', { count: 2, tone: 'error', summary: { en: '2 alerts', 'zh-CN': '2 条告警' } })
      assert.equal(getTab(monitorKey)?.statusTone, 'failed')
      assert.equal(getTab(monitorKey)?.statusLabel, '2 条告警')
      assert.equal(bgLight()?.statusTone, 'failed', 'single-page badge error outranks background directory done on [N]')

      const missingDocs = collectMissingWorkspaceTabStatusDocs(
        store.getWorkspaceTabs().strip.tabs, store.getGroupedUi().screens, {}, store.getGroupedUi().sidebarItems,
      )
      assert.deepEqual(missingDocs.map((ref) => `${ref.pluginId}/${ref.doc}`).sort(),
        ['ext:monitor/alerts', 'ext:runner/summary'])
    } finally {
      store.dispose()
    }
  })

  test('desktop multi-doc base directory turns into pinned child doc in-place, respects explicit directory pin, and Activity Rail returns to directory only when sidebar is expanded', async () => {
    const MULTI_DOC_NOTES_UI = makeMultiDocUi('builtin:notes', 'library', { en: 'Notes Library', 'zh-CN': '笔记库' }, {
      keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path',
      clientExport: 'NotesScreen', sidebar: { id: 'notes-entry', quickEntry: true },
    })
    const store = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Main Chat' })],
      plugins: [mkPlugin('builtin:notes')], uiContributions: MULTI_DOC_NOTES_UI, profiles: DEFAULT_PROFILES,
    })

    try {
      store.actions.pinWorkspaceTab('c/1')
      store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' })
      assert.deepEqual(tabKeys(store), ['c/1', 'screen:builtin:notes/library'])

      store.actions.openTarget(
        { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
          params: { vault: 'default', path: 'guide/intro.md' } },
        { tabMode: 'pinned' },
      )
      const introKey = 'screen:builtin:notes/library?path=guide%2Fintro.md&vault=default'
      assert.deepEqual(tabKeys(store), ['c/1', introKey],
        'unpinned multi-doc base directory is replaced in-place even when child opens pinned')
      assert.equal(store.getWorkspaceTabs().strip.tabs[1]?.preview, false)

      store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' },
        { tabMode: 'pinned' })
      store.actions.openTarget(
        { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
          params: { vault: 'default', path: 'guide/second.md' } },
        { tabMode: 'pinned' },
      )
      assert.equal(tabKeys(store).includes('screen:builtin:notes/library'), true,
        'explicitly pinned base directory stays open')

      store.actions.setSidebarCollapsed(true)
      await withMountedRoot(
        <HostStoreProviders value={store}>
          <TooltipProvider>
            <ScreenSidebarSlotProvider>
              <Sidebar drawerMode={false} drawerOpen={false} onClose={() => {}} />
              <WorkspaceTabBar />
            </ScreenSidebarSlotProvider>
          </TooltipProvider>
        </HostStoreProviders>,
        async ({ host }) => {
          const notesRailBtn = host.querySelector<HTMLButtonElement>('.rail-quick-btn')!
          assert.ok(notesRailBtn !== null)
          const beforeTarget = store.getLocationState().primaryTarget
          await actClick(notesRailBtn)
          assert.deepEqual(store.getLocationState().primaryTarget, beforeTarget)

          await actDo(() => store.actions.setSidebarCollapsed(false))
          await actClick(notesRailBtn)
          assert.deepEqual(store.getLocationState().primaryTarget,
            { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' })
        },
      )
    } finally {
      store.dispose()
    }
  })

  test('replaceWorkspaceTab invariants: reflexive target update, preview/pinned preservation, dedupe merge, and never pollutes recentlyClosed', () => {
    const [notesScreen] = makeMultiDocUi('builtin:notes', 'library', 'Notes')
    const catalog = makeCatalog({
      conversations: [makeConv(1, { title: 'Pinned Conv', status: 'idle' })],
      plugins: [mkPlugin('builtin:notes')],
      groupedUi: { screens: [notesScreen as WorkspaceTabsCatalog['groupedUi']['screens'][number]], sidebarItems: [] },
    })

    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), { kind: 'conversation', conversationId: 1 },
      catalog, { mode: 'pinned' })
    state = syncWorkspacePrimaryTarget(state, { kind: 'agent', profileId: 'assistant' }, catalog)
    assert.deepEqual(tabPreviewPairs(state), [['c/1', false], ['agent:assistant', true]])

    state = replaceWorkspaceTab(state, 'agent:assistant', { kind: 'agent', profileId: 'coder' }, catalog)
    assert.deepEqual(tabPreviewPairs(state), [['c/1', false], ['agent:coder', true]],
      'replacing clean preview standby keeps preview: true')

    state = replaceWorkspaceTab(state, 'agent:coder',
      { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv' }, catalog)
    assert.deepEqual(state.targetByKey['agent:coder'],
      { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv' })

    state = syncWorkspacePrimaryTarget(
      state, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library',
        params: { path: 'old.md' } }, catalog, { mode: 'pinned' },
    )
    const renamed = replaceWorkspaceTab(
      state, 'screen:builtin:notes/library?path=old.md',
      { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'new.md' } }, catalog,
    )
    assert.equal(tabKeys(renamed).includes('screen:builtin:notes/library?path=old.md'), false)
    assert.equal(renamed.strip.tabs.find((t) => t.key === 'screen:builtin:notes/library?path=new.md')?.preview, false,
      'inherits pinned state from replaced pinned tab')
    assert.equal(
      renamed.recentlyClosed.some((entry) => entry.key === 'screen:builtin:notes/library?path=old.md'),
      false,
      'in-place identity replacement must never push replaced key into recentlyClosed',
    )

    let mix = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), { kind: 'conversation', conversationId: 1 },
      catalog, { mode: 'pinned' })
    mix = syncWorkspacePrimaryTarget(mix, { kind: 'agent', profileId: 'assistant' }, catalog, { mode: 'pinned' })
    mix = syncWorkspacePrimaryTarget(mix, { kind: 'agent', profileId: 'coder' }, catalog)
    assert.deepEqual(tabPreviewPairs(mix), [['c/1', false], ['agent:assistant', false], ['agent:coder', true]])
    const merged = replaceWorkspaceTab(mix, 'agent:assistant', { kind: 'agent', profileId: 'coder' }, catalog)
    assert.deepEqual(tabPreviewPairs(merged), [['c/1', false], ['agent:coder', false]])
    assert.equal(merged.strip.activeKey, 'agent:coder')
  })

  test('standby draft auto-pin, sole standby clean replacement vs dirty protection, right-stage migration, and narrow mobile scoped preview', () => {
    let narrowViewport = false
    cleanups.push(mockMatchMedia((q) => (q.includes('max-width') ? narrowViewport : !narrowViewport)).restore)

    const store = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'agent', profileId: 'assistant' },
      conversations: [makeConv(1, { title: 'Existing Conv', status: 'idle' }),
        makeConv(2, { title: 'Second Conv', status: 'idle' })],
      profiles: DEFAULT_PROFILES,
    })
    assert.deepEqual(tabKeys(store), ['agent:assistant'])

    store.actions.openRightConversation(2)
    assert.equal(store.getRightStage().tabs.length, 1)
    store.actions.openTarget({ kind: 'agent', profileId: 'coder' },
      { history: 'replace', replaceTarget: { kind: 'agent', profileId: 'assistant' } })
    assert.deepEqual(tabKeys(store), ['agent:coder'])
    assert.equal(store.getRightStage().tabs.length, 1, 'companion right stage migrates to replacement standby tab')

    store.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'pinned' })
    assert.deepEqual(tabKeys(store), ['c/1'])

    store.actions.openTarget({ kind: 'agent', profileId: 'assistant' })
    assert.deepEqual(tabPreviewPairs(store), [['c/1', false], ['agent:assistant', true]])
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), { text: 'unsent draft' })
    assert.deepEqual(tabPreviewPairs(store), [['c/1', false], ['agent:assistant', false]],
      'typing standby draft auto-pins agent:assistant preview tab')

    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    assert.deepEqual(tabKeys(store), ['c/1', 'agent:assistant', 'c/2'])
    store.dispose()

    resetStandbyDrafts()
    const dirtySoleStore = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'agent', profileId: 'assistant' },
      conversations: [makeConv(1, { title: 'Existing Conv', status: 'idle' })], profiles: DEFAULT_PROFILES,
    })
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), { text: '', conversationId: 77 })
    dirtySoleStore.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    assert.deepEqual(
      dirtySoleStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.fixed, t.preview]),
      [['agent:assistant', false, false], ['c/1', false, false]],
      'dirty sole standby tab is protected and relaxes to pinned when opening c/1',
    )
    dirtySoleStore.dispose()

    const multiDocTwoPluginsUi: HelmxStoreValue['uiContributions'] = [
      ...makeMultiDocUi('builtin:notes', 'library', 'Notes', { clientExport: 'NotesScreen' }),
      ...makeMultiDocUi('builtin:terminal', 'main', 'Terminal', {
        icon: 'terminal', keyParams: [
          'id'], requiredKeyParams: ['id'], titleParam: 'id', clientExport: 'TerminalScreen',
      }),
    ]
    const multiDocStore = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' },
      conversations: [makeConv(1)], profiles: DEFAULT_PROFILES,
      plugins: [mkPlugin('builtin:notes'), mkPlugin('builtin:terminal')], uiContributions: [],
    })
    assert.deepEqual(tabPreviewPairs(multiDocStore), [['screen:builtin:notes/library', false]])
    multiDocStore.updateLive((s) => ({ ...s, uiContributions: multiDocTwoPluginsUi }))
    assert.deepEqual(tabPreviewPairs(multiDocStore), [['screen:builtin:notes/library', true]],
      'pre-catalog multi-doc base directory demotes to preview once screens catalog arrives')
    multiDocStore.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal', screenId: 'main' })
    assert.deepEqual(
      tabPreviewPairs(multiDocStore),
      [['screen:builtin:notes/library', true], ['screen:builtin:terminal/main', true]],
      'multi-doc base directories never overwrite another plugin base directory',
    )
    multiDocStore.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal', screenId: 'main',
      params: { id: 'term-1' } })
    assert.deepEqual(tabPreviewPairs(multiDocStore),
      [['screen:builtin:notes/library', true], ['screen:builtin:terminal/main?id=term-1', false]])
    multiDocStore.dispose()

    const singlePageViewsUi: HelmxStoreValue['uiContributions'] = [
      { pluginId: 'builtin:triggers', surface: 'screen',
        spec: { id: 'manager', label: 'Triggers', icon: 'clock',
          client: { module: 'client.tsx', export: 'TriggersScreen' } } },
      { pluginId: 'builtin:workflow', surface: 'screen',
        spec: { id: 'library', label: 'Workflows', icon: 'workflow',
          client: { module: 'client.tsx', export: 'WorkflowScreen' } } },
      { pluginId: 'ext:quick', surface: 'screen',
        spec: { id: 'board', label: 'Quick Board', icon: 'layout-grid',
          client: { module: 'client.tsx', export: 'QuickBoardScreen' } } },
      { pluginId: 'ext:quick', surface: 'sidebar.item',
        spec: { id: 'board-nav', label: 'Quick Board', icon: 'layout-grid', target: 'screen:ext:quick/board',
          quickEntry: true } },
    ]
    const groupedSinglePage = groupUiContributions(singlePageViewsUi)
    assert.equal(
      isAutoReplaceableNavTarget({ kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' },
        groupedSinglePage.screens, groupedSinglePage.sidebarItems),
      true,
      'regular single-page view is auto-replaceable preview',
    )
    assert.equal(
      isAutoReplaceableNavTarget({ kind: 'screen', pluginId: 'ext:quick', screenId: 'board' },
        groupedSinglePage.screens, groupedSinglePage.sidebarItems),
      false,
      'quickEntry single-page screen stays pinned by default',
    )

    const coldViewStore = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'manager' },
      conversations: [makeConv(1)], profiles: DEFAULT_PROFILES,
      plugins: [mkPlugin('builtin:triggers'), mkPlugin('builtin:workflow'), mkPlugin('ext:quick')], uiContributions: [],
    })
    assert.deepEqual(tabPreviewPairs(coldViewStore), [['screen:builtin:triggers/manager', false]])
    coldViewStore.updateLive((s) => ({ ...s, uiContributions: singlePageViewsUi }))
    assert.deepEqual(tabPreviewPairs(coldViewStore), [['screen:builtin:triggers/manager', true]],
      'pre-catalog single-page view demotes to preview once screens catalog arrives')
    coldViewStore.actions.openTarget({ kind: 'profiles' })
    coldViewStore.actions.openTarget({ kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library' })
    assert.deepEqual(tabPreviewPairs(coldViewStore),
      [['screen:builtin:workflow/library', true],
        ['settings:profiles',
          true]], 'switching views replaces views preview in-place without disturbing settings preview')
    coldViewStore.actions.openTarget({ kind: 'screen', pluginId: 'ext:quick', screenId: 'board' })
    assert.deepEqual(tabPreviewPairs(coldViewStore),
      [['screen:builtin:workflow/library', true], ['screen:ext:quick/board', false],
        ['settings:profiles',
          true]], 'quickEntry single-page app opens pinned without disturbing views or settings previews')
    coldViewStore.dispose()

    resetStandbyDrafts()
    assert.equal(isAutoReplaceableNavTarget({ kind: 'agent', profileId: 'assistant' }), true)
    narrowViewport = true
    const mobileStore = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Mobile Conv', status: 'idle' }),
        makeConv(2, { title: 'Mobile Conv 2', status: 'idle' })],
      profiles: DEFAULT_PROFILES,
    })
    mobileStore.actions.openTarget({ kind: 'agent', profileId: 'assistant' })
    assert.deepEqual(tabPreviewPairs(mobileStore), [['c/1', false], ['agent:assistant', true]],
      'mobile clean standby opens as scoped preview')
    mobileStore.actions.openTarget({ kind: 'agent', profileId: 'coder' })
    assert.deepEqual(tabPreviewPairs(mobileStore), [['c/1', false], ['agent:coder', true]])
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'coder' }), { text: 'mobile draft' })
    assert.equal(mobileStore.getWorkspaceTabs().strip.tabs.find((t) => t.key === 'agent:coder')?.preview, false)
    mobileStore.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    mobileStore.actions.openTarget({ kind: 'agent', profileId: 'assistant' })
    assert.deepEqual(tabPreviewPairs(mobileStore), [['c/1', false], ['agent:assistant', true], ['agent:coder', false]])
    mobileStore.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    assert.deepEqual(tabPreviewPairs(mobileStore), [['c/1', false], ['c/2', false], ['agent:coder', false]])
    mobileStore.dispose()
  })

  test('reorderWorkspaceTab & store.actions.reorderWorkspaceTab persist new order, preserve preview/activeKey, and align closeWorkspaceTabsToRight', () => {
    const store = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Conv 1' }), makeConv(2, { title: 'Conv 2' }),
        makeConv(3, { title: 'Conv 3' })],
      profiles: DEFAULT_PROFILES,
    })
    try {
      store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
      store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
      store.actions.openTarget({ kind: 'profiles' })
      assert.deepEqual(tabPreviewPairs(store),
        [['c/1', false], ['c/2', false], ['c/3', false], ['settings:profiles', true]])

      const pureMoved = reorderWorkspaceTab(store.getWorkspaceTabs(), 'settings:profiles', 1)
      assert.deepEqual(tabKeys(pureMoved), ['c/1', 'settings:profiles', 'c/2', 'c/3'])
      assert.equal(pureMoved.strip.tabs[1]?.preview, true)
      assert.equal(pureMoved.strip.activeKey, 'settings:profiles')

      store.actions.reorderWorkspaceTab('c/3', 0)
      assert.deepEqual(tabKeys(store), ['c/3', 'c/1', 'c/2', 'settings:profiles'])
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'settings:profiles')
      assert.equal(store.getWorkspaceTabs().strip.tabs[3]?.preview, true)

      store.uiState.flushAll()
      assert.deepEqual(loadWorkspaceScene(store.uiState)?.tabs.map((e) => e.key),
        ['c/3', 'c/1', 'c/2', 'settings:profiles'], 'reordered workspace tab sequence persists to WorkspaceScene')

      store.actions.closeWorkspaceTabsToRight('c/1')
      assert.deepEqual(tabKeys(store), ['c/3', 'c/1'])

      store.actions.activateWorkspaceTab('c/1')
      store.actions.openRightWorkbench({ tab: 'artifacts', conversationId: 1 })
      store.actions.openRightConversation(2)
      store.actions.openFilePreview({ conversationId: 1, path: 'README.md', mode: 'preview' })
      store.actions.reorderRightTab('file:1:README.md', 0)
      assert.deepEqual(store.getNavSlice().rightStage.tabs.map(rightStageFrameKey),
        ['file:1:README.md', 'wb:primary:artifacts', 'c:2'])
      assert.equal(store.getNavSlice().rightStage.previewKey, 'file:1:README.md')
    } finally {
      store.dispose()
    }
  })

  test('workspaceTabs.itemStatus.pruneMissing auto-prunes disappeared tabs, rightStage, tabRightMemory, and recentlyClosed while protecting newly created tabs, dirty tabs, and sole-tab base fallback', () => {
    const PRUNE_UI: typeof NOTES_UI = [
      ...makeMultiDocUi('ext:term', 'workspace', { en: 'Terminals', 'zh-CN': '终端' }, {
        icon: 'terminal', keyParams: ['id'], requiredKeyParams: ['id'], itemIcon: 'terminal', titleParam: 'id',
        itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id', pruneMissing: true },
      }),
      ...makeMultiDocUi('ext:statusonly', 'board', { en: 'Board', 'zh-CN': '看板' }, {
        icon: 'layers', keyParams: ['id'], requiredKeyParams: ['id'], titleParam: 'id',
        itemStatus: { doc: 'summary', itemsField: 'items', keyParam: 'id' },
      }),
    ]
    const store = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Main Chat' })],
      plugins: [mkPlugin('ext:term'), mkPlugin('ext:statusonly')],
      uiContributions: PRUNE_UI, profiles: DEFAULT_PROFILES,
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
        'ext:statusonly/summary': { items: [{ id: 'card-1', title: 'Card 1', statusTone: 'working' }] },
      },
    })
    const pushTermSummary = (terminals: ReadonlyArray<Record<string, unknown>>): void =>
      store.updateLive((s) => ({ ...s, pluginDocs: { ...s.pluginDocs, 'ext:term/summary': { terminals } } }))
    const termTarget = (id: string): ResolvedTarget =>
      ({ kind: 'screen', pluginId: 'ext:term', screenId: 'workspace', params: { id } })
    const termKey = (id: string) => `screen:ext:term/workspace?id=${id}`

    try {
      store.actions.openTarget(termTarget('t-bg'), { tabMode: 'pinned' })
      store.actions.openTarget(termTarget('t-dirty'), { tabMode: 'pinned' })
      store.setWorkspaceTabDynamicMeta(termKey('t-dirty'), { dirty: true })
      store.actions.openTarget(termTarget('t-closed'), { tabMode: 'pinned' })
      store.actions.closeWorkspaceTab(termKey('t-closed'))
      store.actions.openTarget({ kind: 'screen', pluginId: 'ext:statusonly', screenId: 'board',
        params: { id: 'card-1' } }, { tabMode: 'pinned' })
      store.actions.openTarget(termTarget('t-active'), { tabMode: 'pinned' })
      store.actions.openTarget(termTarget('t-right'), { split: true })
      assert.equal(store.getWorkspaceTabs().recentlyClosed.some((e) => e.key === termKey('t-closed')), true)
      assert.equal(store.getNavSlice().rightStage.tabs.length, 1)

      store.actions.openTarget(termTarget('t-new'), { tabMode: 'pinned' })
      assert.ok(tabKeys(store).includes(termKey('t-new')),
        'newly created tab opened before SSE doc update must stay open')

      store.updateLive((s) => ({ ...s, pluginDocs: { ...s.pluginDocs, 'ext:statusonly/summary': { items: [] } } }))
      assert.ok(tabKeys(store).includes('screen:ext:statusonly/board?id=card-1'),
        'screens without pruneMissing: true must never auto-prune missing items')

      store.actions.activateWorkspaceTab(termKey('t-active'))
      const noticesBeforeBg = store.getNotices().length
      pushTermSummary([{ id: 't-active', title: 'Active Shell', statusTone: 'working' },
        { id: 't-new', title: 'New Shell', statusTone: 'idle' }])
      const keysAfterBg = tabKeys(store)
      assert.equal(keysAfterBg.includes(termKey('t-bg')), false, 'background missing tab auto-pruned')
      assert.equal(keysAfterBg.includes(termKey('t-dirty')), true, 'dirty tab exempt from soft-pruning')
      assert.equal(keysAfterBg.includes(termKey('t-new')), true, 't-new remains open')
      assert.equal(store.getWorkspaceTabs().recentlyClosed.some((e) => e.key === termKey('t-closed')), false,
        'missing item pruned from recentlyClosed')
      assert.equal(store.getNavSlice().rightStage.tabs.length, 0, 'missing right-stage screen frame pruned')
      assert.equal(store.getNotices().length, noticesBeforeBg, 'background pruning emits no toast noise')

      pushTermSummary([{ id: 't-new', title: 'New Shell', statusTone: 'idle' }])
      assert.equal(tabKeys(store).includes(termKey('t-active')), false)
      assert.notDeepEqual(store.getPrimaryTarget(), termTarget('t-active'))
      const activePruneNotice = store.getNotices().at(-1)
      assert.equal(activePruneNotice?.level, 'info')
      assert.ok(activePruneNotice?.title.includes('Active Shell'))

      store.setWorkspaceTabDynamicMeta(termKey('t-dirty'), { dirty: false })
      store.actions.activateWorkspaceTab(termKey('t-new'))
      store.actions.closeOtherWorkspaceTabs(termKey('t-new'), { force: true })
      assert.deepEqual(tabKeys(store), [termKey('t-new')])

      pushTermSummary([])
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'ext:term', screenId: 'workspace' },
        'sole pruned multi-doc tab falls back to its own base directory screen')
      assert.deepEqual(tabKeys(store), ['screen:ext:term/workspace'])
    } finally {
      store.dispose()
    }
  })

  test('cold-boot WorkspaceScene hydration prunes persisted dead tabs on first authoritative doc arrival while preserving fresh bogus deep links', () => {
    const TERM_UI = makeMultiDocUi('ext:term', 'workspace', { en: 'Terminals', 'zh-CN': '终端' }, {
      icon: 'terminal', keyParams: ['id'], requiredKeyParams: ['id'], titleParam: 'id',
      itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id', pruneMissing: true },
    })
    const bootColdStore = (hash: string, bootId: string, pluginDocs?: Record<string, unknown>,
      seed?: () => UiStateStore): HelmxExternalStore => {
      clearWindowUiStateStorage()
      const uiState = seed ? seed() : new UiStateStore({ autoBindUnload: false })
      const store = new HelmxExternalStore(parseLocationHash(hash), { uiState, needsHomeLanding: false })
      const internal = store as unknown as { patchAuth: (p: Record<string,
        unknown>) => void; patchCatalog: (p: Record<string, unknown>) => void }
      store.runInBatch(() => {
        internal.patchAuth({ authReady: true, authConfigured: true, authenticated: true, sseConnected: true,
          kernelBootId: bootId })
        internal.patchCatalog({ profiles: DEFAULT_PROFILES, profilesLoaded: true, assetsLoaded: true })
        store.updateLive(() => ({
          ...emptyLiveState(),
          conversations: [makeConv(1, { title: 'Main Chat' })],
          plugins: [mkPlugin('ext:term')],
          uiContributions: TERM_UI,
          ...(pluginDocs !== undefined ? { pluginDocs } : {}),
          nodesLoaded: true,
        }))
      })
      return store
    }

    const storeA = bootColdStore('#/views/ext:term/workspace?sp.id=dead-active', 'boot-1', undefined, () => {
      const uiState = new UiStateStore({ autoBindUnload: false })
      uiState.set(
        WORKSPACE_SCENE_ADDRESS,
        {
          version: 1,
          activeKey: 'screen:ext:term/workspace?id=dead-active',
          tabs: [
            { key: 'c/1', label: 'Main Chat', targetToken: 'c/1' },
            { key: 'screen:ext:term/workspace?id=dead-bg', label: 'Old BG',
              targetToken: 'views/ext:term/workspace?sp.id=dead-bg' },
            { key: 'screen:ext:term/workspace?id=dead-active', label: 'Old Active',
              targetToken: 'views/ext:term/workspace?sp.id=dead-active' },
          ],
          mru: ['screen:ext:term/workspace?id=dead-active', 'c/1', 'screen:ext:term/workspace?id=dead-bg'],
          recentlyClosed: [{ key: 'screen:ext:term/workspace?id=dead-closed', label: 'Old Closed',
            targetToken: 'views/ext:term/workspace?sp.id=dead-closed' }],
        },
        { tier: 'session', debounceMs: 0 },
      )
      return uiState
    })
    try {
      assert.deepEqual(tabKeys(storeA),
        ['c/1', 'screen:ext:term/workspace?id=dead-bg', 'screen:ext:term/workspace?id=dead-active'])
      storeA.updateLive((s) => ({ ...s,
        pluginDocs: { 'ext:term/summary': { terminals: [{ id: 'live-1', title: 'Live' }] } } }))
      assert.deepEqual(tabKeys(storeA), ['c/1'])
      assert.deepEqual(storeA.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
      assert.equal(storeA.getWorkspaceTabs().recentlyClosed.length, 0)
    } finally {
      storeA.dispose()
    }

    const storeB = bootColdStore('#/views/ext:term/workspace?sp.id=typo-id', 'boot-2', {
      'ext:term/summary': { terminals: [{ id: 'live-1', title: 'Live' }] },
    })
    try {
      assert.deepEqual(storeB.getPrimaryTarget(),
        { kind: 'screen', pluginId: 'ext:term', screenId: 'workspace', params: { id: 'typo-id' } })
      assert.deepEqual(tabKeys(storeB), ['screen:ext:term/workspace?id=typo-id'])
    } finally {
      storeB.dispose()
    }
  })

  test('deleted profile auto-prunes clean agent:<profileId> tabs while protecting dirty standby drafts and ignoring assets:profiles load failures', () => {
    resetStandbyDrafts()
    const store = makeTestStore({
      locale: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Main Chat' })],
      profiles: [...DEFAULT_PROFILES, { id: 'coder', name: 'Coder', description: '', skills: [] }],
    })
    const internal = store as unknown as {
      patchCatalog: (p: Record<string, unknown>) => void
      setLoadErrors: (e: Record<string, string>) => void
    }
    try {
      store.actions.openTarget({ kind: 'agent', profileId: 'coder' }, { tabMode: 'pinned' })
      store.actions.openTarget({ kind: 'agent', profileId: 'assistant' }, { tabMode: 'pinned' })
      updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), { text: 'unsaved draft' })
      store.actions.activateWorkspaceTab('c/1')

      store.runInBatch(() => {
        internal.setLoadErrors({ 'assets:profiles': '500 Internal Server Error' })
        internal.patchCatalog({ profiles: [], profilesLoaded: true })
      })
      assert.deepEqual(tabKeys(store), ['c/1', 'agent:coder', 'agent:assistant'],
        'failed profile load must never prune agent standby tabs')

      store.runInBatch(() => {
        internal.setLoadErrors({})
        internal.patchCatalog({ profiles: [{ id: 'reviewer', name: 'Reviewer', systemPrompt: '' }],
          profilesLoaded: true })
      })
      assert.deepEqual(tabKeys(store), ['c/1', 'agent:assistant'],
        'clean deleted profile pruned while dirty standby draft preserved')
    } finally {
      resetStandbyDrafts()
      store.dispose()
    }
  })
})
