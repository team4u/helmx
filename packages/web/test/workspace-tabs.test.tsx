/**
 * Host Workspace `<TabStrip>` integration tests (`workspace-tabs-model` + `<WorkspaceTabBar>` + `App`).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { OVERVIEW_CARD_META_SLOT, type ConversationSummary, type PluginSummary, type Profile } from '@helmx/protocol/browser'
import { buildRightStageTabStripItems, resolveRightFrameIcon } from '../src/conversation/right-stage-view-model.js'
import { clearComposerDirty, setComposerDirty } from '../src/conversation/composer-dirty.js'
import { COMPOSER_DRAFT_KEY, readSavedComposerDraft, standbyDraftScopeKey } from '../src/conversation/composer-persistence.js'
import {
  getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft,
} from '../src/conversation/agent-standby/standby-drafts.js'
import { changeSummary } from '../src/lib/conversation-index.js'
import { applyEventFrame, applySnapshot } from '../src/lib/live-state.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { annotateRightStageFrame, rightStageFrameKey, type RememberedTabRightStage } from '../src/lib/right-stage-model.js'
import { groupUiContributions, type HelmxStoreValue, type ResolvedTarget } from '../src/lib/types.js'
import type { ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'
import { useTaskSections } from '../src/shell/use-task-sections.js'
import { makeDomainCtx } from './helpers/omnibox-context.js'
import { deferred } from '@helmx/test-kit'
import { contextualTopicTarget, startNewTopic } from '../src/shell/contextual-new-topic.js'
import { recordLastCreatedProfile } from '../src/profiles/last-created-profile.js'
import { recordLastCreatedDraftScope } from '../src/conversation/last-created-draft-scope.js'
import { collectOmniboxDomainCatalog } from '../src/omnibox/domain-registry.js'
import { resolveOmniboxSurfaceContext } from '../src/omnibox/surface-protocol.js'
import {
  MAX_RECENTLY_CLOSED_WORKSPACE_TABS,
  activateWorkspaceTab,
  applyWorkspaceTabDynamicMeta,
  buildWorkspaceTabItem,
  closeWorkspaceTabSet,
  collectMissingWorkspaceTabStatusDocs,
  createEmptyWorkspaceTabsState,
  isAutoReplaceableNavTarget,
  isPersistableWorkspaceTabKey,
  parseScreenTabKey,
  parseWorkspaceTabKeyToTarget,
  pinWorkspaceTab,
  reconcileWorkspaceTabsCatalog,
  reconcileWorkspaceTabKeys,
  reopenClosedWorkspaceTab,
  reorderWorkspaceTab,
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
import { useGlobalShortcuts } from '../src/lib/use-global-shortcuts.js'
import { dispatchWindowKey, modInit } from './helpers/shortcuts-harness.js'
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
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { formatLocationHash, parseLocationHash } from '../src/lib/url-hash-model.js'
import { UiStateStore, UiStateProvider, type ScreenTabMetaUpdate, type StatusLightTone } from '@helmx/ui'
import {
  actClick,
  actKey,
  flushMacrotask,
  flushMicrotasks,
  mockMatchMedia,
  waitForCondition,
  withMountedRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, stubFetch, stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import {
  HelmxExternalStoreContext,
  clearWindowUiStateStorage,
  createMemoryUiStateStorage,
  makeTestStore,
  stubStoreActions,
} from './helpers/store.js'
import { HostStoreProviders, withStoreRoot } from './helpers/host-store.js'
import { snapshotRoute } from './helpers/shell-api.js'

const { renderToString } = await import('react-dom/server')
const { TooltipProvider } = await import('@helmx/ui')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { ScreenSidebarSlotProvider } = await import('../src/shell/ScreenSidebarSlotProvider.js')
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { App } = await import('../src/App.js')

const e = React.createElement
const convT = (conversationId: number): Extract<ResolvedTarget, { kind: 'conversation' }> => ({ kind: 'conversation', conversationId })
const agentT = (profileId: string, extra: Partial<Extract<ResolvedTarget, { kind: 'agent' }>> = {}): ResolvedTarget => ({
  kind: 'agent',
  profileId,
  ...extra,
})
const screenT = (pluginId: string, screenId: string, params?: Record<string, string>): Extract<ResolvedTarget, { kind: 'screen' }> => ({
  kind: 'screen',
  pluginId,
  screenId,
  ...(params !== undefined ? { params } : {}),
})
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

const notes = (params?: Record<string, string>) => screenT('builtin:notes', 'library', params)
const NOTES_UI: HelmxStoreValue['uiContributions'] = [{
  pluginId: 'builtin:notes', surface: 'screen',
  spec: {
    id: 'library', label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'notebook-pen',
    client: { module: 'client.tsx', export: 'NotesScreen' },
  },
}]
const DEFAULT_PROFILES: Profile[] = [{ id: 'assistant', name: 'Personal Assistant', description: '', skills: [] }]
const coderProfiles: Profile[] = [...DEFAULT_PROFILES, { id: 'coder', name: 'Coder', description: '', skills: [] }]
function chatStore(ids: number[], overrides: Parameters<typeof makeTestStore>[0] = {}) {
  return makeTestStore({
    locale: 'en', primaryTarget: convT(1), profiles: DEFAULT_PROFILES,
    conversations: ids.map(id => makeConv(id)), ...overrides,
  })
}

const makeCatalog = (overrides: Partial<WorkspaceTabsCatalog> = {}): WorkspaceTabsCatalog => {
  const locale = overrides.locale ?? 'en'
  return {
    conversations: [makeConv(1), makeConv(2), makeConv(3)],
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
const stripOf = (s: WorkspaceTabsControllerState | HelmxExternalStore) =>
  'strip' in s ? s.strip : s.getWorkspaceTabs().strip
const tabKeys = (s: WorkspaceTabsControllerState | HelmxExternalStore): string[] => stripOf(s).tabs.map((t) => t.key)
const tabPairs = (s: WorkspaceTabsControllerState | HelmxExternalStore): Array<[string, boolean]> =>
  stripOf(s).tabs.map((t) => [t.key, Boolean(t.preview)])
const getTab = (s: WorkspaceTabsControllerState | HelmxExternalStore, key: string) =>
  stripOf(s).tabs.find((t) => t.key === key)

const withTabBar = <T,>(store: HelmxExternalStore, fn: (mounted: MountedDomRoot) => Promise<T> | T): Promise<T> =>
  withMountedRoot(e(TooltipProvider, null, e(HelmxExternalStoreContext.Provider, { value: store }, e(UiStateProvider, { store: store.uiState }, e(WorkspaceTabBar)))), fn)

const openPointerMenu = async (btn: Element): Promise<HTMLElement[]> => {
  await actDo(() => btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
  await flushMicrotasks()
  return Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
}
const closeEscapeMenu = async (target: EventTarget = document): Promise<void> => {
  await actKey(target, 'Escape')
  await flushMacrotask()
}
const menuLabels = (items = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))): string[] =>
  items.map((el) => (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent ?? '').trim())

function makeMultiDocUi(
  pluginId: string, screenId: string, label: string | { en: string; 'zh-CN': string },
  { icon = 'book-open', titleParam = 'path', keyParams = [titleParam], itemIcon, itemStatus, clientExport, sidebar }: {
    icon?: string; titleParam?: string; keyParams?: string[]; itemIcon?: string; itemStatus?: Record<string, unknown>
    clientExport?: string; sidebar?: { id: string; quickEntry?: boolean }
  } = {},
): HelmxStoreValue['uiContributions'] {
  const ui: HelmxStoreValue['uiContributions'] = []
  if (sidebar) ui.push({
    pluginId, surface: 'sidebar.item',
    spec: { ...sidebar, label, icon, target: `screen:${pluginId}/${screenId}` },
  })
  ui.push({
    pluginId, surface: 'screen',
    spec: {
      id: screenId, label, icon,
      workspaceTabs: { keyParams, requiredKeyParams: [titleParam], titleParam, ...(itemIcon && { itemIcon }), ...(itemStatus && { itemStatus }) },
      ...(clientExport && { client: { module: 'client.tsx', export: clientExport } }),
    },
  })
  return ui
}

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
  clearWindowUiStateStorage()
  resetStandbyDrafts()
})

describe('workspace-tabs-model (pure controller)', () => {
  const bootCatalog = makeCatalog({ conversations: [], plugins: [], pluginsLoaded: false, groupedUi: groupUiContributions([]) })
  const visible = (state: WorkspaceTabsControllerState, isMobileViewport = false, homeLandingPending = false, rightMaximized = false) =>
    shouldShowWorkspaceTabBar(state, { isMobileViewport, homeLandingPending, rightMaximized })

  test('canonical keys collapse screen sp.* params & center drawers while remembering latest target params', () => {
    const catalog = makeCatalog()
    const keyCases: Array<[ResolvedTarget, string]> = [
      [convT(42), 'c/42'],
      [agentT('assistant', { nodeId: 'dev', cwd: '/repo' }), 'agent:assistant'],
      [{ kind: 'overview', params: { bucket: 'running' } }, 'overview'],
      [notes({ note: 'todo.md', folder: 'work' }), 'screen:builtin:notes/library'],
      [{ kind: 'plugins', pluginId: 'builtin:notes' }, 'settings:plugins'],
      [{ kind: 'models', tab: 'defaults' }, 'settings:models'],
    ]
    for (const [target, expected] of keyCases) assert.equal(targetToWorkspaceTabKey(target), expected)

    let state = pinWorkspaceTab(syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), convT(1), catalog), 'c/1')
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, notes({ note: 'first.md' }), catalog), 'screen:builtin:notes/library')
    state = syncWorkspacePrimaryTarget(state, notes({ note: 'second.md', folder: 'ideas' }), catalog)
    assert.deepEqual(tabKeys(state), ['c/1', 'screen:builtin:notes/library'])
    assert.equal(state.strip.tabs[1]?.label, 'Notes Library')

    state = activateWorkspaceTab(state, 'c/1', catalog)
    assert.deepEqual(resolveWorkspaceTabTarget(state, 'screen:builtin:notes/library'), notes({ note: 'second.md', folder: 'ideas' }))

    state = closeWorkspaceTabSet(state, new Set(['screen:builtin:notes/library']), catalog)
    assert.equal(Object.hasOwn(state.targetByKey, 'screen:builtin:notes/library'), false)
    assert.deepEqual(parseWorkspaceTabKeyToTarget('screen:builtin:notes/library'), notes())
  })

  test('preview vs pinned object-aware defaults, family-scoped preview replacement, and automatic promotions', () => {
    const baseConvs = [
      makeConv(1, { status: 'idle', completionSeq: 2, updatedAt: 100 }),
      makeConv(2, { status: 'idle', completionSeq: 1, updatedAt: 200 }),
      makeConv(3, { status: 'working', completionSeq: 1, updatedAt: 300 }),
      makeConv(4, { status: 'idle', pendingAskCount: 1, completionSeq: 1, updatedAt: 400 }),
    ]
    const catalog = makeCatalog({ conversations: baseConvs })

    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), convT(1), catalog)
    assert.deepEqual(tabPairs(state), [['c/1', false]])

    state = syncWorkspacePrimaryTarget(syncWorkspacePrimaryTarget(state, { kind: 'profiles' }, catalog), { kind: 'models' }, catalog)
    assert.deepEqual(tabPairs(state), [['c/1', false], ['settings:models', true]])

    state = syncWorkspacePrimaryTarget(syncWorkspacePrimaryTarget(state, { kind: 'overview' }, catalog, { mode: 'preview' }), convT(2), catalog, { mode: 'preview' })
    assert.deepEqual(tabPairs(state), [['c/1', false], ['settings:models', true], ['c/2', true]])

    state = reconcileWorkspaceTabsCatalog(state, makeCatalog({
      conversations: [baseConvs[0]!, makeConv(2, { status: 'done', unread: false, completionSeq: 1, updatedAt: 200 }), baseConvs[2]!, baseConvs[3]!],
    }))
    assert.equal(getTab(state, 'c/2')?.preview, true, 'non-turn metadata sync must not auto-pin')

    const sentCatalog = makeCatalog({
      conversations: [baseConvs[0]!, makeConv(2, { status: 'done', completionSeq: 2, updatedAt: 250 }), baseConvs[2]!, baseConvs[3]!],
    })
    state = reconcileWorkspaceTabsCatalog(state, sentCatalog)
    assert.equal(getTab(state, 'c/2')?.preview, false, 'turn progress promotes preview -> pinned')

    state = syncWorkspacePrimaryTarget(syncWorkspacePrimaryTarget(state, convT(3), sentCatalog, { mode: 'preview' }), convT(4), sentCatalog, { mode: 'preview' })
    assert.deepEqual(tabPairs(state), [['c/1', false], ['settings:models', true], ['c/2', false], ['c/3', false], ['c/4', false]])

    state = syncWorkspacePrimaryTarget(state, agentT('assistant'), sentCatalog)
    assert.equal(getTab(state, 'agent:assistant')?.preview, true)
    const committedCatalog = makeCatalog({
      conversations: [...sentCatalog.conversations, makeConv(99, { title: 'Fresh Thread', status: 'working', completionSeq: 0, updatedAt: 999 })],
    })
    state = syncWorkspacePrimaryTarget(state, convT(99), committedCatalog, { replaceTabKey: 'agent:assistant', mode: 'pinned' })
    assert.deepEqual(
      state.strip.tabs.map((t) => [t.key, t.preview, t.label]),
      [['c/1', false, 'Topic 1'], ['settings:models', true, 'Models & credentials'], ['c/2', false, 'Topic 2'], ['c/3', false, 'Topic 3'], ['c/4', false, 'Topic 4'], ['c/99', false, 'Fresh Thread']],
    )
    assert.equal(state.strip.activeKey, 'c/99')
  })

  test('a seeded preview ignores ongoing activity until the first new completion or update', () => {
    const working = makeConv(1, { status: 'working' })
    const catalog = makeCatalog({ conversations: [working] })
    const seeded = seedSinglePreviewWorkspaceTab(convT(1), catalog)
    const stable = reconcileWorkspaceTabsCatalog(seeded, catalog)
    assert.equal(stable, seeded)
    assert.deepEqual(tabPairs(stable), [['c/1', true]])
    for (const progress of [{ completionSeq: working.completionSeq + 1 }, { updatedAt: working.updatedAt + 1 }]) {
      const advanced = makeCatalog({ conversations: [{ ...working, ...progress }] })
      const pinned = reconcileWorkspaceTabsCatalog(stable, advanced)
      assert.deepEqual(tabPairs(pinned), [['c/1', false]])
      assert.deepEqual(pinned.suppressedAutoPinKeys, [])
      assert.equal(reconcileWorkspaceTabsCatalog(pinned, advanced), pinned)
    }
  })

  test('a directory preview opens its existing document without replacing another family or recording a close', () => {
    const groupedUi = groupUiContributions(makeMultiDocUi('builtin:notes', 'library', 'Notes'))
    const catalog = makeCatalog({ groupedUi })
    const doc = notes({ path: 'a.md' })
    const key = targetToWorkspaceTabKey(doc, groupedUi.screens)
    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), doc, catalog)
    state = syncWorkspacePrimaryTarget(state, { kind: 'models' }, catalog)
    state = syncWorkspacePrimaryTarget(state, notes(), catalog)
    const merged = syncWorkspacePrimaryTarget(state, doc, catalog, { mode: 'preview' })
    assert.deepEqual(tabPairs(merged), [[key, false], ['settings:models', true]])
    assert.deepEqual(merged.strip.mru, [key, 'settings:models'])
    assert.deepEqual(merged.recentlyClosed, [])
    assert.equal(merged.lastReplacedTab, undefined)

    const dirty = new Map([[state.strip.activeKey, { dirty: true }]])
    state = applyWorkspaceTabDynamicMeta(state, state.strip.activeKey, { dirty: true }, catalog)
    const kept = syncWorkspacePrimaryTarget(state, doc, catalog, { dynamicMetaByKey: dirty })
    assert.deepEqual(tabPairs(kept), [[key, false], ['settings:models', true], ['screen:builtin:notes/library', false]])
    assert.equal(kept.strip.tabs[2]?.dirty, true)
  })

  test('live conversation status lights precedence & right-stage alignment', () => {
    const enT = createWebTranslator('en')
    const bgIndex: ConversationBackgroundIndex = new Map([[1, { active: true, summary: '2 running' }], [12, { active: true, summary: '1 running' }]])
    const treeConvs = [makeConv(10, { status: 'idle' }), makeConv(12, { parentConversationId: 10, status: 'idle' })]
    const statusCases: Array<[ConversationSummary, boolean, ConversationBackgroundIndex | undefined, ConversationSummary[] | undefined, typeof enT | undefined, Record<string, unknown>]> = [
      [makeConv(1, { status: 'error', pendingAskCount: 2, unread: true }), true, undefined, undefined, undefined, { statusTone: 'failed' }],
      [makeConv(1, { status: 'blocked', pendingAskCount: 0 }), true, undefined, undefined, undefined, { statusTone: 'blocked' }],
      [makeConv(1, { status: 'working', pendingAskCount: 2 }), true, undefined, undefined, undefined, { statusTone: 'blocked' }],
      [makeConv(1, { status: 'working', pendingAskCount: 0 }), false, undefined, undefined, undefined, { statusTone: 'working' }],
      [makeConv(1, { status: 'done', unread: true }), false, undefined, undefined, undefined, { statusTone: 'done' }],
      [makeConv(1, { status: 'done', unread: true }), true, undefined, undefined, undefined, {}],
      [makeConv(1, { status: 'idle' }), false, bgIndex, undefined, enT, { statusTone: 'working', statusLabel: 'Running · background task: 2 running' }],
      [makeConv(1, { status: 'done', unread: true }), false, bgIndex, undefined, enT, { statusTone: 'working', statusLabel: 'Running · background task: 2 running' }],
      [makeConv(1, { status: 'idle' }), true, bgIndex, undefined, enT, { statusTone: 'working', statusLabel: 'Running · background task: 2 running' }],
      [makeConv(1, { status: 'working', doing: 'Coding' }), false, bgIndex, undefined, enT, { statusTone: 'working', statusLabel: 'Running' }],
      [makeConv(1, { status: 'blocked' }), false, bgIndex, undefined, enT, { statusTone: 'blocked', statusLabel: 'Awaiting confirmation' }],
      [makeConv(1, { status: 'error', lastError: 'boom' }), false, bgIndex, undefined, enT, { statusTone: 'failed', statusLabel: 'Error: boom' }],
      [makeConv(2, { status: 'idle', contextUsage: { tokens: 1000, compacting: true } }), true, undefined, undefined, enT, { statusTone: 'working', statusLabel: 'Running · background task: Compacting context' }],
      [treeConvs[0]!, false, bgIndex, treeConvs, enT, { statusTone: 'working', statusLabel: 'Running · background task: 1 running' }],
    ]
    for (const [conv, active, bg, list, tr, expected] of statusCases) {
      assert.deepEqual(resolveConversationTabStatus(conv, active, bg, list, tr), expected)
    }

    const parent = makeConv(9, { status: 'done', unread: true })
    const child = makeConv(90, { parentConversationId: 9, status: 'working', quiet: true, doing: 'Private review' })
    for (const [extra, tone] of [[{}, 'working'], [{ pendingAskCount: 1 }, 'blocked'], [{ status: 'error' }, 'failed'], [{ status: 'idle' }, 'done']] as const) {
      const status = resolveConversationTabStatus(parent, false, undefined, [parent, { ...child, ...extra }], enT)
      assert.equal(status.statusTone, tone)
      assert.doesNotMatch(status.statusLabel!, /Private review/)
    }
    const workingCatalog = makeCatalog({ conversations: [makeConv(1, { status: 'working' }), makeConv(2, { status: 'done', unread: true })] })
    let state = pinWorkspaceTab(syncWorkspacePrimaryTarget(syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), convT(1), workingCatalog), convT(2), workingCatalog), 'c/2')
    assert.equal(getTab(state, 'c/1')?.statusTone, 'working')
    assert.equal(getTab(state, 'c/2')?.statusTone, undefined)
    state = activateWorkspaceTab(state, 'c/1', workingCatalog)
    assert.equal(getTab(state, 'c/2')?.statusTone, 'done')

    const rightItems = buildRightStageTabStripItems({
      rightStage: { tabs: [1, 2, 3].map((conversationId) => ({ kind: 'conversation' as const, conversationId })), activeKey: 'c:2', mru: ['c:2', 'c:1', 'c:3'] },
      conversations: [makeConv(1, { status: 'working' }), makeConv(2, { status: 'done', unread: true }), makeConv(3, { status: 'idle' })],
      background: new Map([[3, { active: true, summary: '1 running' }]]),
      primaryConversationId: 99,
      groupedUi: groupUiContributions([]),
      locale: 'en',
      t: enT,
    })
    assert.deepEqual(rightItems.map((i) => [i.key, i.statusTone, i.statusLabel]), [
      ['c:1', 'working', 'Running'],
      ['c:2', undefined, undefined],
      ['c:3', 'working', 'Running · background task: 1 running'],
    ])

    state = reconcileWorkspaceTabsCatalog(state, makeCatalog({ conversations: [makeConv(1, { status: 'done', unread: false }), makeConv(2, { status: 'done', unread: false })] }))
    assert.equal(getTab(state, 'c/1')?.statusTone, undefined)
    assert.equal(getTab(state, 'c/1')?.statusLabel, undefined)
    assert.equal(getTab(state, 'c/2')?.statusTone, undefined)
  })

  test('WorkspaceScene + UiStateStore persistence: durable local baseline pinned-only, strict schema & error safety', () => {
    for (const [k, ok] of [
      ['c/1', true], ['overview', true], ['screen:builtin:notes/library', true], ['settings:plugins', true],
      ['agent:assistant', false], ['c/0', false], ['c/-5', false], ['settings:invalid', false], ['__proto__', false],
    ] as const) assert.equal(isPersistableWorkspaceTabKey(k), ok)

    const catalog = makeCatalog()
    let state = pinWorkspaceTab(syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), convT(1), catalog), 'c/1')
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, notes({ note: 'a.md' }), catalog), 'screen:builtin:notes/library')
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, agentT('assistant'), catalog), 'agent:assistant')
    state = syncWorkspacePrimaryTarget(state, { kind: 'overview' }, catalog, { mode: 'preview' })

    assert.deepEqual(serializeWorkspaceSceneSnapshot({ workspaceTabs: state, tabRightMemory: new Map() }, 'local'), {
      version: 2,
      activeKey: 'screen:builtin:notes/library',
      tabs: [
        { key: 'c/1', label: 'Topic 1', targetToken: 'c/1' },
        { key: 'screen:builtin:notes/library', label: 'Notes Library', targetToken: 'views/builtin:notes/library?sp.note=a.md' },
      ],
      mru: ['screen:builtin:notes/library', 'c/1'],
      recentlyClosed: [],
    })

    const localMem = createMemoryUiStateStorage()
    const uiStateA = new UiStateStore({ sessionStorage: createMemoryUiStateStorage(), localStorage: localMem, autoBindUnload: false })
    saveWorkspaceScene(uiStateA, { workspaceTabs: state, tabRightMemory: new Map() })
    const uiStateCold = new UiStateStore({ sessionStorage: createMemoryUiStateStorage(), localStorage: localMem, autoBindUnload: false })
    const reloaded = hydrateWorkspaceTabsFromScene(loadWorkspaceScene(uiStateCold), bootCatalog)
    assert.deepEqual(reloaded.strip.tabs.map((t) => [t.key, t.label, t.preview]), [['c/1', 'Topic 1', false], ['screen:builtin:notes/library', 'Notes Library', false]])
    assert.deepEqual(resolveWorkspaceTabTarget(reloaded, 'screen:builtin:notes/library'), notes({ note: 'a.md' }))

    for (const bad of [null, { version: 99, tabs: [] }, ['c/1']]) assert.equal(parseWorkspaceSceneSnapshot(bad), undefined)
    assert.deepEqual(
      parseWorkspaceSceneSnapshot({
        version: 2,
        tabs: [
          { key: 'c/0', label: 'Zero', targetToken: 'c/0' },
          { key: '__proto__', label: 'Proto', targetToken: '__proto__' },
          { key: 'c/2', label: 'Mismatched', targetToken: 'c/3' },
          { key: 'c/2', label: 'Valid Conv', targetToken: 'c/2' },
          { key: 'c/2', label: 'Duplicate', targetToken: 'c/2' },
          { key: 'settings:models', label: 'Models', targetToken: 'settings/models/defaults' },
        ],
      })?.tabs,
      [{ key: 'c/2', label: 'Valid Conv', targetToken: 'c/2' }, { key: 'settings:models', label: 'Models', targetToken: 'settings/models/defaults' }],
    )

    const throwing = { getItem: () => { throw new Error('SecurityError') }, setItem: () => { throw new Error('QuotaExceededError') }, removeItem: () => { throw new Error('SecurityError') } }
    const throwingUiState = new UiStateStore({ sessionStorage: throwing, localStorage: throwing, autoBindUnload: false })
    assert.doesNotThrow(() => {
      assert.equal(loadWorkspaceScene(throwingUiState), undefined)
      saveWorkspaceScene(throwingUiState, { workspaceTabs: state, tabRightMemory: new Map() })
    })
    uiStateA.dispose()
    uiStateCold.dispose()
    throwingUiState.dispose()
  })

  test('pruning, visibility guards, deleted convs/disabled plugins, batch close, and sole standby protection', () => {
    let state = createEmptyWorkspaceTabsState()
    assert.equal(visible(state), false)

    state = syncWorkspacePrimaryTarget(state, convT(1), bootCatalog)
    assert.equal(visible(state), true)
    assert.equal(visible(state, true), false)
    state = pinWorkspaceTab(state, 'c/1')
    assert.equal(visible(state, true), false)
    assert.equal(visible(state, false, true), false)
    assert.equal(visible(state, false, false, true), false)

    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, convT(2), bootCatalog), 'c/2')
    assert.equal(visible(state, true), false)
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, notes(), bootCatalog), 'screen:builtin:notes/library')
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(state, { kind: 'overview' }, bootCatalog), 'overview')
    assert.equal(reconcileWorkspaceTabsCatalog(state, bootCatalog).strip.tabs.length, 4)

    state = reconcileWorkspaceTabsCatalog(state, makeCatalog({
      conversations: [makeConv(1)], missingConversations: new Set([2]),
    }))
    assert.deepEqual(tabKeys(state), ['c/1', 'screen:builtin:notes/library', 'overview'])

    const afterDisable = makeCatalog({
      conversations: [makeConv(1)], plugins: [mkPlugin('builtin:notes', { enabled: false, status: 'disabled' })], groupedUi: groupUiContributions([]),
    })
    state = pinWorkspaceTab(syncWorkspacePrimaryTarget(reconcileWorkspaceTabsCatalog(state, afterDisable), { kind: 'profiles' }, afterDisable), 'settings:profiles')
    assert.deepEqual(tabKeys(state), ['c/1', 'overview', 'settings:profiles'])

    const closedRight = closeWorkspaceTabSet(state, new Set(['settings:profiles']), afterDisable, undefined, undefined, 'overview')
    assert.deepEqual([tabKeys(closedRight), closedRight.strip.activeKey], [['c/1', 'overview'], 'overview'])
    const closedOthers = closeWorkspaceTabSet(state, new Set(['overview', 'settings:profiles']), afterDisable, undefined, undefined, 'c/1')
    assert.deepEqual([tabKeys(closedOthers), closedOthers.strip.activeKey, closedOthers.strip.tabs[0]!.fixed], [['c/1'], 'c/1', false])
    assert.equal(closeWorkspaceTabSet(state, new Set(['c/1', 'overview', 'settings:profiles']), afterDisable).strip.tabs.length, 0)

    const soleStandby = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), agentT('assistant'), afterDisable)
    assert.deepEqual([soleStandby.strip.tabs[0]!.fixed, soleStandby.strip.tabs[0]!.preview], [true, false])
    assert.equal(closeWorkspaceTabSet(soleStandby, new Set(['agent:assistant']), afterDisable), soleStandby)

    const replacedByConv = syncWorkspacePrimaryTarget(soleStandby, convT(1), afterDisable)
    assert.deepEqual([tabKeys(replacedByConv), replacedByConv.strip.tabs[0]!.fixed], [['c/1'], false])
    const replacedByProfile = syncWorkspacePrimaryTarget(soleStandby, agentT('coder'), afterDisable)
    assert.deepEqual([tabKeys(replacedByProfile), replacedByProfile.strip.tabs[0]!.fixed], [['agent:coder'], true])

    const withSecond = syncWorkspacePrimaryTarget(soleStandby, convT(1), afterDisable, { dirtyStandbyTabKeys: new Set(['agent:assistant']) })
    assert.deepEqual(withSecond.strip.tabs.map((t) => [t.key, t.fixed, t.preview]), [['agent:assistant', false, false], ['c/1', false, false]])
    const backToSole = closeWorkspaceTabSet(withSecond, new Set(['c/1']), afterDisable)
    assert.deepEqual(backToSole.strip.tabs.map((t) => [t.key, t.fixed, t.preview]), [['agent:assistant', true, false]])

    const seededStandby = seedSinglePreviewWorkspaceTab(agentT('assistant'), afterDisable)
    const seededConv = seedSinglePreviewWorkspaceTab(convT(1), afterDisable)
    assert.deepEqual([seededStandby.strip.tabs[0]!.fixed, seededStandby.strip.tabs[0]!.preview], [true, false])
    assert.deepEqual([seededConv.strip.tabs[0]!.fixed, seededConv.strip.tabs[0]!.preview], [false, true])
  })

  test('closeWorkspaceTabSet: fixed/unknown no-op, neighbor & fallbackActiveKey, recentlyClosed LIFO with companion right stage', () => {
    const catalog = makeCatalog()
    const base = [1, 2, 3].reduce((s, id) => syncWorkspacePrimaryTarget(s, convT(id), catalog, { mode: 'pinned' }), createEmptyWorkspaceTabsState())
    assert.equal(closeWorkspaceTabSet(base, new Set(), catalog), base)
    assert.equal(closeWorkspaceTabSet(base, new Set(['c/999', 'overview']), catalog), base)
    const soleStandby = seedSinglePreviewWorkspaceTab(agentT('assistant'), catalog)
    assert.equal(closeWorkspaceTabSet(soleStandby, new Set(['agent:assistant']), catalog), soleStandby)

    const withFixed: WorkspaceTabsControllerState = { ...base, strip: { ...base.strip, tabs: base.strip.tabs.map((t) => (t.key === 'c/1' ? { ...t, fixed: true } : t)) } }
    const keptFixed = closeWorkspaceTabSet(withFixed, new Set(['c/1', 'c/2']), catalog)
    assert.deepEqual([tabKeys(keptFixed), keptFixed.recentlyClosed.map((x) => x.key), keptFixed.strip.tabs[0]?.fixed, keptFixed.strip.activeKey], [['c/1', 'c/3'], ['c/2'], false, 'c/3'])

    const closedActive = closeWorkspaceTabSet(base, new Set(['c/3']), catalog)
    assert.deepEqual([closedActive.strip.activeKey, closedActive.strip.mru, Object.hasOwn(closedActive.targetByKey, 'c/3'), Object.hasOwn(closedActive.conversationBaselines, 3)], ['c/2', ['c/2', 'c/1'], false, false])
    assert.deepEqual(closedActive.recentlyClosed, [{ key: 'c/3', target: convT(3), label: 'Topic 3' }])

    const closedInactive = closeWorkspaceTabSet(closedActive, new Set(['c/1']), catalog)
    assert.deepEqual([closedInactive.strip.activeKey, closedInactive.recentlyClosed.map((x) => x.key)], ['c/2', ['c/1', 'c/3']])

    const fallbackWins = closeWorkspaceTabSet(base, new Set(['c/3']), catalog, undefined, undefined, 'c/1')
    assert.deepEqual([fallbackWins.strip.activeKey, fallbackWins.strip.mru], ['c/1', ['c/1', 'c/2']])
    assert.equal(closeWorkspaceTabSet(base, new Set(['c/2']), catalog, undefined, undefined, 'c/1').strip.activeKey, 'c/3')
    assert.equal(closeWorkspaceTabSet(base, new Set(['c/1', 'c/3']), catalog, undefined, undefined, 'c/3').strip.activeKey, 'c/2')

    const rightC2: RememberedTabRightStage = { stage: { tabs: [{ kind: 'conversation', conversationId: 3 }], activeKey: 'c:3', mru: ['c:3'] }, collapsed: true, maximized: false }
    const withRight = closeWorkspaceTabSet(base, new Set(['c/1', 'c/2']), catalog, new Map<string, RememberedTabRightStage>([
      ['c/1', { stage: { tabs: [], activeKey: '', mru: [] }, collapsed: false, maximized: false }],
      ['c/2', rightC2],
    ]))
    assert.deepEqual(withRight.recentlyClosed.map((x) => x.key), ['c/2', 'c/1'])
    assert.equal(withRight.recentlyClosed[0]?.right, rightC2)
    assert.equal(Object.hasOwn(withRight.recentlyClosed[1]!, 'right'), false)

    const closedAll = closeWorkspaceTabSet(activateWorkspaceTab(base, 'c/1', catalog), new Set(['c/1', 'c/2', 'c/3']), catalog)
    assert.deepEqual([closedAll.strip, closedAll.targetByKey, closedAll.conversationBaselines, closedAll.recentlyClosed.map((x) => x.key)], [{ tabs: [], activeKey: '', mru: [] }, {}, {}, ['c/1', 'c/3', 'c/2']])
  })

  test('resolvePrimaryNewTopicProfileId prefers active human-selectable profile and falls back cleanly', () => {
    const profiles: Profile[] = [
      ...DEFAULT_PROFILES,
      { id: 'coder', name: 'Coder', description: '', skills: [] },
      { id: 'plugin-bot', name: 'Plugin Bot', description: '', skills: [], managedByPlugin: 'builtin:bot' },
    ]
    const active = [mkPlugin('builtin:bot', { enabled: true, status: 'active' })]
    const disabled = [mkPlugin('builtin:bot', { enabled: false, status: 'disabled' })]
    const conversations = [makeConv(1, { profileId: 'coder' }), makeConv(2, { profileId: 'plugin-bot' })]
    for (const [primaryTarget, profs, plugins, expected] of [
      [convT(1), profiles, active, 'coder'],
      [agentT('plugin-bot'), profiles, active, 'plugin-bot'],
      [convT(2), profiles, disabled, 'assistant'],
      [{ kind: 'overview' }, profiles, disabled, 'assistant'],
      [{ kind: 'overview' }, [profiles[2]!], disabled, null],
    ] as Array<[ResolvedTarget, Profile[], PluginSummary[], string | null]>) {
      assert.equal(resolvePrimaryNewTopicProfileId({ primaryTarget, conversations, profiles: profs, plugins }), expected)
    }
  })
})

describe('<WorkspaceTabBar /> & App Stage Integration', () => {
  test('SSR renderToString safety for desktop single-preview and sole standby states', () => {
    const convHtml = renderToString(e(HelmxExternalStoreContext.Provider, {
      value: makeTestStore({ primaryTarget: convT(1), conversations: [makeConv(1, { title: 'SSR Active Topic' })], profiles: DEFAULT_PROFILES }),
    }, e(WorkspaceTabBar)))
    for (const rx of [/workspace-tab-bar/, /role="tablist"/, /SSR Active Topic/, /workspace-tab-add-btn/]) assert.match(convHtml, rx)

    const standbyHtml = renderToString(e(HelmxExternalStoreContext.Provider, {
      value: makeTestStore({ primaryTarget: agentT('assistant'), conversations: [], profiles: DEFAULT_PROFILES }),
    }, e(WorkspaceTabBar)))
    assert.match(standbyHtml, /workspace-tab-bar/)
    assert.match(standbyHtml, /data-fixed="true"/)
    assert.doesNotMatch(standbyHtml, /helmx-tab-strip-close/)
    assert.doesNotMatch(standbyHtml, /helmx-tab-strip-menu-btn/)
  })

  test('DOM interactions: desktop vs mobile visibility, double-click pin, sp.* restore, context menu, i18n, close neighbor nav, and pruning', async () => {
    const deleteCalls: number[] = []
    cleanups.push(stubFetch(async (input, init) => {
      const url = String(input)
      if ((init?.method ?? 'GET') === 'DELETE' && url.startsWith('/api/conversations/')) deleteCalls.push(Number(url.split('/').pop()))
      return jsonOk({})
    }))
    let mobileViewport = false
    const mm = mockMatchMedia((q) => (q.includes('max-width: 860px') ? mobileViewport : false), { act: actDo })
    cleanups.push(mm.restore)

    const store = makeTestStore({
      locale: 'en',
      primaryTarget: convT(1),
      conversations: [makeConv(1, { title: 'Alpha Session' }), makeConv(2, { title: 'Beta Session', unread: true, status: 'done' }), makeConv(3, { title: 'Gamma Running', status: 'working' })],
      plugins: [mkPlugin('builtin:notes')],
      uiContributions: NOTES_UI,
      profiles: DEFAULT_PROFILES,
      sidebarCollapsed: false,
    })

    await withTabBar(store, async ({ host }) => {
      assert.ok(host.querySelector('.workspace-tab-bar .helmx-tab-strip-after-list .workspace-tab-add-btn') !== null)
      assert.ok(host.querySelector('.workspace-tab-bar [role="tablist"] .workspace-tab-add-btn') === null)
      assert.ok(host.querySelector('.workspace-tab-bar .helmx-tab-strip-end .workspace-tab-add-btn') === null)

      mobileViewport = true
      await mm.notify()
      assert.ok(host.querySelector('.workspace-tab-bar') === null)
      mobileViewport = false
      await mm.notify()
      assert.equal(host.querySelector<HTMLElement>('[data-tab-key="c/1"]')?.getAttribute('data-preview'), null)

      await actDo(() => store.actions.openTarget({ kind: 'profiles' }))
      const settingsItem = host.querySelector<HTMLElement>('[data-tab-key="settings:profiles"]')!
      assert.equal(settingsItem.getAttribute('data-preview'), 'true')
      await actDo(() => settingsItem.querySelector('[role="tab"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
      assert.equal(settingsItem.getAttribute('data-preview'), null)
      await actDo(() => store.actions.closeWorkspaceTab('settings:profiles'))

      await actDo(() => store.actions.openTarget(notes({ note: 'one.md' })))
      const notesItem = host.querySelector<HTMLElement>('[data-tab-key="screen:builtin:notes/library"]')!
      await actDo(() => notesItem.querySelector('[role="tab"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
      await actDo(() => store.actions.setScreenParams({ note: 'two.md', folder: 'work' }))
      assert.equal(host.querySelectorAll('[role="tab"]').length, 2)
      assert.equal(formatLocationHash(store.getLocationState()), '#/views/builtin:notes/library?sp.folder=work&sp.note=two.md')

      await actDo(() => store.actions.openTarget(convT(2)))
      assert.equal(host.querySelectorAll('[role="tab"]').length, 3)
      mobileViewport = true
      await mm.notify()
      assert.ok(host.querySelector('.workspace-tab-bar') === null)
      mobileViewport = false
      await mm.notify()
      await actClick(host.querySelector('[role="tab"][data-tab-key="c/1"]'))
      assert.deepEqual(store.getPrimaryTarget(), convT(1))
      assert.ok(host.querySelector('[data-tab-key="c/2"] .helmx-status-light-done .status-dot-done') !== null)

      await actClick(host.querySelector('[role="tab"][data-tab-key="screen:builtin:notes/library"]'))
      assert.deepEqual(store.getPrimaryTarget(), notes({ folder: 'work', note: 'two.md' }))

      await actDo(() => store.setLocale('zh-CN'))
      assert.equal(host.querySelector('[data-tab-key="screen:builtin:notes/library"] .helmx-tab-strip-label')?.textContent, '笔记库')
      assert.equal(host.querySelector('.workspace-tab-bar [role="tablist"]')?.getAttribute('aria-label'), '已打开的工作区标签页')

      const c2Item = host.querySelector<HTMLElement>('[data-tab-key="c/2"]')!
      const c2Btn = c2Item.querySelector<HTMLButtonElement>('[role="tab"]')!
      const c2Ctx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 20 })
      await actDo(() => c2Item.dispatchEvent(c2Ctx))
      await flushMicrotasks()
      assert.equal(c2Ctx.defaultPrevented, true)
      assert.equal(c2Item.getAttribute('data-context-menu-open'), 'true')
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'screen:builtin:notes/library')
      const c2Menu = document.body.querySelector<HTMLElement>('[role="menu"]')!
      for (const lbl of ['关闭', '关闭其他标签页', '全部关闭']) assert.ok((c2Menu.textContent ?? '').includes(lbl))
      assert.ok(c2Menu.querySelector('.helmx-kbd') === null)
      await closeEscapeMenu(c2Menu)
      assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
      assert.equal(c2Item.getAttribute('data-context-menu-open'), null)
      assert.ok(document.activeElement === c2Btn)

      const shiftCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, shiftKey: true, clientX: 40, clientY: 20 })
      await actDo(() => c2Item.dispatchEvent(shiftCtx))
      assert.equal(shiftCtx.defaultPrevented, false)
      assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

      await actDo(() => store.actions.openTarget({ kind: 'profiles' }))
      await openPointerMenu(host.querySelector<HTMLButtonElement>('.workspace-tab-bar .helmx-tab-strip-menu-btn')!)
      const menuText = document.body.textContent ?? ''
      assert.equal(menuText.includes('在工作台打开'), false)
      for (const lbl of ['固定标签页', '关闭其他标签页', '关闭右侧标签页', '全部关闭']) assert.ok(menuText.includes(lbl))
      await closeEscapeMenu()

      await actDo(() => {
        store.actions.closeWorkspaceTab('settings:profiles')
        store.actions.closeWorkspaceTab('c/2')
        store.actions.activateWorkspaceTab('screen:builtin:notes/library')
        store.setLocale('en')
        store.actions.openTarget(agentT('assistant'))
      })
      assert.ok(host.querySelector('[data-tab-key="agent:assistant"]') !== null)
      await actDo(() => {
        store.updateLive((s) => ({ ...s, conversations: [...s.conversations, makeConv(99, { title: 'Committed Topic', status: 'working' })] }))
        store.actions.openTarget(convT(99), { history: 'replace', tabMode: 'pinned', replaceTarget: agentT('assistant') })
      })
      assert.ok(host.querySelector('[data-tab-key="agent:assistant"]') === null)
      const committed = host.querySelector<HTMLElement>('[data-tab-key="c/99"]')!
      assert.equal(committed.getAttribute('data-preview'), null)
      assert.ok(committed.querySelector('.helmx-status-light-working .status-dot-working') !== null)

      await actClick(committed.querySelector('.helmx-tab-strip-close'))
      assert.deepEqual([host.querySelector('[data-tab-key="c/99"]'), deleteCalls, store.getConversationWorkingSet().some((c) => c.id === 99)], [null, [], true])
      assert.deepEqual(store.getPrimaryTarget(), notes({ folder: 'work', note: 'two.md' }))

      await actDo(() => store.updateLive((s) => ({ ...s, plugins: [mkPlugin('builtin:notes', { enabled: false, status: 'disabled' })], uiContributions: [] })))
      assert.ok(host.querySelector('[data-tab-key="screen:builtin:notes/library"]') === null)
      assert.deepEqual(store.getPrimaryTarget(), convT(1))
    })
  })

  test('DOM interactions: trailing [+], sole standby reopen menu, Close All to active standby, and sole non-escapable fallback relaxation', async () => {
    const profiles = coderProfiles
    const store = makeTestStore({
      locale: 'en', primaryTarget: convT(1), conversations: [makeConv(1, { title: 'Coding Thread', profileId: 'coder', status: 'idle' })],
      profiles, plugins: [mkPlugin('builtin:notes')], uiContributions: NOTES_UI,
    })

    await withTabBar(store, async ({ host, rerender }) => {
      const convMenuLabels = menuLabels(await openPointerMenu(host.querySelector('.helmx-tab-strip-menu-btn')!))
      assert.equal(convMenuLabels.includes('Open in workbench'), false)
      assert.equal(convMenuLabels.includes('Pin tab'), false)
      await closeEscapeMenu()

      await actClick(host.querySelector('[data-tab-key="c/1"] .helmx-tab-strip-close'))
      assert.deepEqual(store.getPrimaryTarget(), agentT('coder'))
      assert.equal(formatLocationHash(store.getLocationState()), '#/a/coder')
      const standbyTab = host.querySelector<HTMLElement>('[data-tab-key="agent:coder"]')!
      assert.equal(standbyTab.getAttribute('data-fixed'), 'true')
      assert.ok(standbyTab.querySelector('.helmx-tab-strip-close') === null)

      const standbyItems = await openPointerMenu(host.querySelector('.helmx-tab-strip-menu-btn')!)
      const sLabels = menuLabels(standbyItems)
      assert.ok(sLabels.includes('Reopen closed tab'))
      assert.equal(sLabels.includes('Close'), false)
      assert.equal(sLabels.includes('Open in workbench'), false)
      await actClick(standbyItems.find((el) => el.textContent?.trim() === 'Reopen closed tab'))
      assert.deepEqual(store.getPrimaryTarget(), convT(1))
      assert.equal(host.querySelector<HTMLElement>('[data-tab-key="c/1"]')?.getAttribute('data-preview'), null)
      await flushMacrotask()

      await actDo(() => store.actions.openTarget(notes({ note: 'roadmap.md' }), { tabMode: 'preview' }))
      const notesLabels = menuLabels(await openPointerMenu(host.querySelector('.workspace-tab-bar .helmx-tab-strip-menu-btn')!))
      assert.equal(notesLabels.includes('Open in workbench'), false)
      assert.ok(notesLabels.includes('Pin tab'))
      await closeEscapeMenu()

      await actDo(() => { store.actions.closeRightStage(); store.actions.openTarget({ kind: 'overview' }) })
      const addBtn = host.querySelector<HTMLButtonElement>('.workspace-tab-add-btn')!
      assert.equal(addBtn.getAttribute('aria-label'), 'New topic')
      await actClick(addBtn)
      assert.deepEqual(store.getPrimaryTarget(), agentT('assistant'))

      const emptyProfilesStore = makeTestStore({ primaryTarget: { kind: 'overview' }, profiles: [] })
      await rerender(e(TooltipProvider, null, e(HelmxExternalStoreContext.Provider, { value: emptyProfilesStore }, e(WorkspaceTabBar))))
      assert.ok(host.querySelector('.workspace-tab-add-btn') === null)
    })

    // Close All from [c/1, agent:coder (active)] settles on sole fixed agent:coder
    const closeAllStore = makeTestStore({
      locale: 'en', primaryTarget: convT(1),
      conversations: [makeConv(1, { title: 'Assistant Working', profileId: 'assistant', status: 'working' })], profiles,
    })
    await withTabBar(closeAllStore, async ({ host }) => {
      await actDo(() => closeAllStore.actions.openTarget(agentT('coder')))
      assert.equal(host.querySelector<HTMLElement>('[data-tab-key="agent:coder"]')?.getAttribute('data-fixed'), null)
      const closeAllItem = (await openPointerMenu(host.querySelector('.helmx-tab-strip-menu-btn')!)).find((el) => el.textContent?.trim() === 'Close all')
      await actClick(closeAllItem)
      assert.deepEqual(closeAllStore.getPrimaryTarget(), agentT('coder'))
      assert.equal(formatLocationHash(closeAllStore.getLocationState()), '#/a/coder')
      assert.equal(host.querySelectorAll('[role="tab"]').length, 1)
      assert.equal(host.querySelector<HTMLElement>('[data-tab-key="agent:coder"]')?.getAttribute('data-fixed'), 'true')
      assert.ok(host.querySelector('[data-tab-key="agent:coder"] .helmx-tab-strip-close') === null)
    })

    // Sole non-escapable fallback tab marks fixed: true when profiles: [] and relaxes on 2nd tab / profile load
    cleanups.push(stubFetchJson({ '/api/profiles': DEFAULT_PROFILES }, { fallback: [] }).restore)
    const fallbackStore = makeTestStore({ locale: 'en', primaryTarget: { kind: 'profiles' }, conversations: [], profiles: [] })
    await withTabBar(fallbackStore, async ({ host }) => {
      await actClick(host.querySelector('[data-tab-key="settings:profiles"] .helmx-tab-strip-close'))
      assert.deepEqual([getTab(fallbackStore, 'settings:profiles')?.fixed, getTab(fallbackStore, 'settings:profiles')?.preview], [true, false])
      assert.ok(host.querySelector('[data-tab-key="settings:profiles"] .helmx-tab-strip-close') === null)

      await actDo(() => fallbackStore.actions.openTarget({ kind: 'models' }))
      assert.deepEqual(fallbackStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.fixed]), [['settings:profiles', false], ['settings:models', false]])
      await actDo(() => { fallbackStore.actions.closeWorkspaceTab('settings:models'); fallbackStore.actions.closeWorkspaceTab('settings:profiles') })
      assert.equal(getTab(fallbackStore, 'settings:profiles')?.fixed, true)

      await actDo(() => fallbackStore.actions.refreshAssets())
      assert.equal(getTab(fallbackStore, 'settings:profiles')?.fixed, false)
      assert.ok(host.querySelector('[data-tab-key="settings:profiles"] .helmx-tab-strip-close') !== null)
    })
  })

  const topicProfiles = [...DEFAULT_PROFILES, { id: 'coder', name: 'Coder' }]
  const topicConversations = [makeConv(1, { profileId: 'coder' }), makeConv(2, { profileId: 'assistant' })]
  const workbench = { kind: 'workbench', tab: 'artifacts', conversationId: 1 } as const
  const topicDirectory = { revision: 1, byConversation: { '1': 'alpha' }, groups: [{ id: 'alpha', label: 'Alpha', cwd: '/alpha' }] }
  const topicStore = (overrides: Parameters<typeof makeTestStore>[0] = {}) => makeTestStore({
    primaryTarget: convT(2), profiles: topicProfiles, conversations: topicConversations,
    plugins: [mkPlugin('team', { enabled: true })], pluginDocs: { 'team/groups': topicDirectory },
    uiContributions: [{ pluginId: 'team', surface: 'sidebar.item', spec: {
      id: 'team-nav', label: 'Teams', target: 'screen:team/list', conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team' },
    } }],
    ...overrides,
  })
  function Shortcuts({ store }: { store: HelmxExternalStore }) { useGlobalShortcuts(store); return null }
  const alphaTopic = agentT('coder', { draftScope: { pluginId: 'team', id: 'alpha' }, cwd: '/alpha' })

  test('Mod+Shift+O follows the owner of a locked workbench, file or artifact after switching the main tab', async () => {
    cleanups.push(mockMatchMedia(q => q.includes('min-width: 1024px')).restore)
    const store = topicStore()
    store.actions.openTarget(convT(1))
    store.actions.openRightWorkbench({ tab: 'artifacts' })
    store.actions.setRightLocked(true)
    store.actions.openTarget(convT(2))
    store.actions.setFocusedPanel('split')
    await withMountedRoot(<Shortcuts store={store} />, () => {
      for (const frame of [workbench, { kind: 'file', conversationId: 1, path: 'index.ts' }, { kind: 'artifact', conversationId: 1, artifactId: 'report' }] as const) {
        if (frame.kind === 'file') store.actions.openFilePreview({ ...frame, mode: 'pinned' })
        if (frame.kind === 'artifact') store.actions.openArtifactPreview({ ...frame, mode: 'pinned' })
        assert.deepEqual(store.getLocationState().rightFrame, frame)
        assert.equal(store.getRightTarget(), null)
        assert.equal(dispatchWindowKey({ ...modInit('o'), shiftKey: true }).defaultPrevented, true)
        assert.deepEqual(store.getRightTarget(), alphaTopic)
        assert.deepEqual(store.getPrimaryTarget(), convT(2))
      }
      store.actions.openRightWorkbench({ conversationId: 1, tab: workbench.tab })
      store.actions.setFocusedPanel('primary')
      assert.deepEqual(contextualTopicTarget(store), agentT('assistant'))
      store.actions.collapseRightStage()
      assert.deepEqual(contextualTopicTarget(store), agentT('assistant'))
    })
  })

  test('Mod+Shift+O on a narrow deep link follows the visible conversation even before focus moves', async () => {
    cleanups.push(mockMatchMedia(query => query.includes('max-width'), { innerWidth: 375 }).restore)
    const store = topicStore()
    store.actions.openTarget(convT(1), { split: true })
    store.actions.setFocusedPanel('primary')
    await withMountedRoot(<><Shortcuts store={store} /><div role="dialog" className="right-stage-overlay-dialog" /></>, () => {
      assert.ok(dispatchWindowKey({ ...modInit('o'), shiftKey: true }).defaultPrevented)
      assert.deepEqual(store.getRightTarget(), alphaTopic)
      assert.deepEqual(store.getPrimaryTarget(), convT(2))
    })
  })

  test('a visible narrow split owns new topic navigation even when the deep link left focus on primary', async () => {
    cleanups.push(mockMatchMedia(false).restore)
    const store = makeTestStore({ primaryTarget: convT(2), rightTarget: convT(1), focusedPanel: 'primary', profiles: topicProfiles, conversations: topicConversations })
    assert.equal(store.getFocusedPanel(), 'primary')
    await startNewTopic(store)
    assert.deepEqual(store.getRightTarget(), agentT('coder'))
    assert.deepEqual(store.getPrimaryTarget(), convT(2))
  })

  test('new topics follow the focused pane, explicit group membership and live directory without crossing tabs', async () => {
    const pluginId = 'team'
    const home = (team: string) => screenT(pluginId, 'list', { team })
    const groups = [{ id: 'alpha', label: 'Alpha', nodeId: 'build', cwd: '/base' }, { id: 'beta', label: 'Beta', profileId: 'coder' }]
    const directory = { revision: 1, byConversation: { '1': 'alpha' }, groups }
    const load = deferred()
    const store = topicStore({
      primaryTarget: home('beta'), rightTarget: convT(3), focusedPanel: 'split',
      conversations: [makeConv(1), makeConv(2, { parentConversationId: 1 }), makeConv(3, { profileId: 'assistant', parentConversationId: 2, cwd: '/temp-worktree' })],
      pluginDocs: { 'team/groups': directory }, actionOverrides: { ensurePluginDoc: () => load.promise },
    })
    const alpha = { draftScope: { pluginId, id: 'alpha' }, nodeId: 'build', cwd: '/base' }
    try {
      assert.deepEqual(contextualTopicTarget(store), agentT('assistant', alpha))
      assert.deepEqual(contextualTopicTarget(store, { scope: null }), agentT('assistant'))
      assert.deepEqual(contextualTopicTarget(store, { profileId: 'coder' }), agentT('coder', alpha))
      assert.deepEqual(contextualTopicTarget(store, { source: home('beta') }), agentT('coder', { draftScope: { pluginId, id: 'beta' } }))
      assert.deepEqual(contextualTopicTarget(store, { source: home('missing') }), undefined)
      store.updateLive(s => ({ ...s, pluginDocs: {} }))
      assert.equal(contextualTopicTarget(store), undefined)
      const late = startNewTopic(store)
      store.actions.openTarget({ kind: 'overview' })
      store.updateLive(s => ({ ...s, pluginDocs: { 'team/groups': directory } }))
      load.resolve()
      await late
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
      await startNewTopic(store, { source: home('alpha') })
      assert.deepEqual(store.getPrimaryTarget(), agentT('assistant', alpha))
    } finally { store.dispose() }
  })

  test('a new topic looks up a cold source and its root and waits for an authoritative absence', async () => {
    const child = makeConv(3, { parentConversationId: 1, profileId: 'assistant' })
    const root = makeConv(1, { profileId: 'coder' })
    const group = { id: 'alpha', label: 'Alpha', cwd: '/alpha' }
    const store = topicStore({
      primaryTarget: convT(child.id), conversations: [],
      pluginDocs: { 'team/groups': { revision: 1, groups: [group] } },
      uiContributions: [{ pluginId: 'team', surface: 'sidebar.item', spec: {
        id: 'team-nav', label: 'Teams', target: 'screen:team/list', conversationGroups: {
          doc: 'groups', membershipDoc: 'member', membershipField: 'teamId', label: 'Team', groupParam: 'team',
        },
      } }],
    })
    const waiting = deferred()
    const requested = deferred()
    let groupId: string | null = 'alpha'
    let failure = false
    const stub = stubFetchJson({
      'GET /api/conversations': ({ search }: RecordedFetchCall) => {
        const ids = JSON.parse(new URLSearchParams(search).get('conversationIds')!) as number[]
        assert.equal(ids.length, 1)
        return { conversations: [root, child].filter(row => ids.includes(row.id)), watermark: { bootId: 'boot', seq: 0 } }
      },
      'POST /api/plugins/group-memberships': async ({ json }: RecordedFetchCall) => {
        assert.deepEqual(json, { pluginId: 'team', name: 'groups', conversationIds: [root.id] })
        if (failure) return jsonOk({ error: { code: 'conversation_directory_unavailable', message: 'unavailable' } }, 409)
        requested.resolve()
        await waiting.promise
        return { items: [{ conversationId: root.id, status: 'known', groupId }] }
      },
    })
    try {
      assert.equal(contextualTopicTarget(store), undefined)
      const pending = startNewTopic(store)
      await requested.promise
      assert.deepEqual(store.getPrimaryTarget(), convT(child.id))
      waiting.resolve()
      await pending
      assert.deepEqual(store.getPrimaryTarget(), agentT('assistant', { draftScope: { pluginId: 'team', id: 'alpha' }, cwd: '/alpha' }))
      store.actions.openTarget(convT(child.id))
      failure = true
      await startNewTopic(store)
      assert.deepEqual(store.getPrimaryTarget(), convT(child.id))
      assert.match(store.getNotices().at(-1)?.title ?? '', /Could not load the selected scope/)
      groupId = null
      failure = false
      await startNewTopic(store)
      assert.deepEqual(store.getPrimaryTarget(), agentT('assistant'))
    } finally { stub.restore(); store.dispose() }
  })

  test('global new topics load the remembered project and use its current environment', async () => {
    const source = { kind: 'overview' } as const
    const draftScope = { pluginId: 'team', id: 'alpha' }
    const updatedDirectory = { ...topicDirectory, groups: [{ ...topicDirectory.groups[0]!, profileId: 'assistant', cwd: '/updated' }] }
    const store = topicStore({ primaryTarget: source, pluginDocs: {} })
    try {
      recordLastCreatedProfile(store.uiState, 'coder')
      recordLastCreatedDraftScope(store.uiState, draftScope)
      assert.equal(contextualTopicTarget(store), undefined)
      const restore = stubStoreActions(store, { ensurePluginDoc: async (pluginId, doc) => {
        assert.deepEqual([pluginId, doc], ['team', 'groups'])
        store.updateLive(s => ({ ...s, pluginDocs: { 'team/groups': updatedDirectory } }))
      } })
      try {
        await withTabBar(store, async ({ host }) => {
          await actClick(host.querySelector('.workspace-tab-add-btn'))
          assert.deepEqual(store.getPrimaryTarget(), agentT('coder', { draftScope, cwd: '/updated' }))
        })
      } finally { restore() }
      assert.deepEqual(contextualTopicTarget(store, { source: screenT('team', 'list', { team: 'alpha' }) }), agentT('assistant', { draftScope, cwd: '/updated' }))
      assert.deepEqual(contextualTopicTarget(store, { source: { ...source, params: { scope: 'independent' } } }), agentT('coder'))
      store.updateLive(s => ({ ...s, pluginDocs: { 'team/groups': { ...updatedDirectory, groups: [{ ...updatedDirectory.groups[0]!, archived: true }] } } }))
      assert.deepEqual(contextualTopicTarget(store, { source }), agentT('coder'))
    } finally { store.dispose() }
  })

  test('trailing [+] opens the active or last created role in its default environment, keeps an unsent draft on that page, reports a draft on a re-targeted environment page, and a conversation keeps the only restore entry', async () => {
    const profiles = coderProfiles
    const remote = makeConv(1, { title: 'Remote Work', profileId: 'assistant', nodeId: 'remote-box', cwd: '/srv/app' })
    const automated = makeConv(2, { title: 'Automation', profileId: 'coder', nodeId: 'remote-box', cwd: '/srv/auto', ownedBy: 'helmx', updatedAt: 9_000 })
    const store = makeTestStore({ locale: 'en', primaryTarget: convT(1), conversations: [remote, automated], profiles })
    const env = { nodeId: 'remote-box', cwd: '/srv/app' }
    const defaultKey = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    const envKey = standbyDraftKey({ panel: 'primary', profileId: 'coder', ...env })
    const lastNotice = () => store.getNotices().at(-1)

    await withTabBar(store, async ({ host }) => {
      const addBtn = () => actClick(host.querySelector<HTMLButtonElement>('.workspace-tab-add-btn')!)
      await actDo(() => recordLastCreatedProfile(store.uiState, 'coder'))
      await actDo(() => store.actions.openTarget(convT(2)))
      await addBtn()
      assert.deepEqual(store.getPrimaryTarget(), agentT('coder'))
      assert.equal(tabKeys(store).filter((k) => k.startsWith('agent:')).length, 1)

      // An existing conversation supplies the role, but never a transient working directory.
      await actDo(() => store.actions.openTarget(convT(1)))
      await addBtn()
      assert.deepEqual(store.getPrimaryTarget(), agentT('assistant'))
      await actDo(() => store.actions.openTarget({ kind: 'overview' }))
      await addBtn()
      assert.deepEqual(store.getPrimaryTarget(), agentT('coder'))

      // Repeating [+] on that very standby, even with its own unsent draft: same target, one tab,
      // draft untouched, nothing displaced and no notice.
      act(() => { updateStandbyDraft(defaultKey, { text: 'unsent draft' }) })
      const tabsBefore = tabKeys(store)
      const noticeBefore = lastNotice()?.id
      await addBtn()
      assert.deepEqual([store.getPrimaryTarget(), tabKeys(store), getStandbyDraft(defaultKey).text, lastNotice()?.id], [agentT('coder'), tabsBefore, 'unsent draft', noticeBefore])
      assert.ok(host.querySelector<HTMLElement>('[data-tab-key="agent:coder"]')?.getAttribute('data-preview') === null)

      // An unsent draft on a standby page opened for another environment is not hidden by the
      // re-targeting: [+] from that page moves the tab to the default environment and the notice
      // leads back to the draft on its exact page.
      await actDo(() => store.actions.openTarget(agentT('coder', env)))
      act(() => { updateStandbyDraft(envKey, { text: 'env draft' }) })
      await addBtn()
      const notice = lastNotice()!
      assert.deepEqual([store.getPrimaryTarget(), getStandbyDraft(envKey).text, notice.id !== noticeBefore, notice.body], [agentT('coder'), 'env draft', true, 'coder still has an unsent draft on the standby page for remote-box · /srv/app. It was not brought into this new topic.'])
      await actDo(() => { void notice.action!.onAction() })
      assert.deepEqual(store.getPrimaryTarget(), agentT('coder', env))
      act(() => { resetStandbyDrafts() })

      // An overview in the right pane has its own restore control, independent of Workbench.
      await actDo(() => { store.actions.openTarget(convT(1)); store.actions.openTarget({ kind: 'overview' }, { split: true }); store.actions.collapseRightStage() })
      assert.equal(store.getRightStage().tabs.length, 1)
      assert.ok(host.querySelector('.workspace-tab-split-expand-btn') !== null && host.querySelector('.workspace-tab-split-picker-btn') === null)
      await actDo(() => store.actions.openTarget({ kind: 'models' }))
      assert.ok(host.querySelector('[data-testid="workspace-tab-split-picker-btn"]') !== null && host.querySelector('.workspace-tab-split-expand-btn') === null)
      await actDo(() => { store.actions.openTarget({ kind: 'overview' }, { split: true }); store.actions.collapseRightStage() })
      assert.ok(host.querySelector('[data-testid="workspace-tab-split-expand-btn"]') !== null && host.querySelector('.workspace-tab-split-picker-btn') === null)
      await actDo(() => store.actions.expandRightStage())
      assert.ok(host.querySelector('.workspace-tab-split-expand-btn') === null && host.querySelector('.workspace-tab-split-picker-btn') === null)
    })
  })

  test('openNewTopic keeps the resolved node/cwd and binds the recovery notice to the exact standby draft it displaces (three environments, repeated opens, split panel, chosen environment)', async () => {
    const profiles = coderProfiles
    const env = (cwd: string) => ({ nodeId: 'gpu', cwd })
    const conversations = [1, 2, 3].map((n) => makeConv(n, { title: `Review ${n}`, profileId: 'coder', ...env(`/srv/review-${n}`) }))
    const store = makeTestStore({ locale: 'en', primaryTarget: convT(1), conversations, profiles })
    recordLastCreatedProfile(store.uiState, 'coder')
    const draftAt = (cwd: string) => standbyDraftKey({ panel: 'primary', profileId: 'coder', ...env(cwd) })
    // Identical notices replace each other (same title + body), so "no new notice" is judged by the id of the last one.
    const lastNotice = () => store.getNotices().at(-1)
    const { describeStandbyEnvironment, openNewTopic } = await import('../src/shell/new-topic-navigation.js')
    const en = createWebTranslator('en')
    const bodyFor = (cwd: string) => `coder still has an unsent draft on the standby page for gpu · ${cwd}. It was not brought into this new topic.`

    await withTabBar(store, async ({ host }) => {
      const addBtn = () => actClick(host.querySelector<HTMLButtonElement>('.workspace-tab-add-btn')!)
      const review = (id: number) => `/srv/review-${id}`
      const target = (id: number) => agentT('coder', env(review(id)))
      const openConv = (id: number) => actDo(() => store.actions.openTarget(convT(id)))
      const openDraft = (id: number) => actDo(() => store.actions.openTarget(target(id)))
      const write = (id: number, text: string) => act(() => { updateStandbyDraft(draftAt(review(id)), { text }) })
      const textAt = (id: number) => getStandbyDraft(draftAt(review(id))).text
      // [+] never lends a conversation's environment. Plugin and deep-link opens do.
      const openEnv = (id: number, panel: 'primary' | 'split' = 'primary') => actDo(() => openNewTopic({
        target: target(id), panel, openTarget: store.actions.openTarget, t: en, pushNotice: store.actions.pushNotice, store,
      }))
      const recover = () => actDo(() => { void lastNotice()!.action!.onAction() })
      async function displace(id: number, open: () => Promise<void>) {
        const previous = lastNotice()?.id
        await open()
        const notice = lastNotice()!
        assert.notEqual(notice.id, previous)
        assert.equal(notice.body, bodyFor(review(id)))
        return notice
      }

      // Opening another environment and following its recovery notice must retain both drafts.
      await openEnv(1)
      for (const [id, text] of [[1, 'A'], [2, 'B']] as const) {
        if (id === 1) assert.deepEqual(store.getPrimaryTarget(), target(id))
        write(id, text)
        if (id === 2) await openDraft(id)
        const notice = await displace(id, () => openEnv(id + 1))
        assert.deepEqual(store.getPrimaryTarget(), target(id + 1))
        assert.deepEqual([notice.level, notice.title, notice.action?.label], ['warning', 'Unsent draft on the previous standby page', 'Open that draft'])
        assert.equal(textAt(id), text)
        await recover()
        assert.deepEqual(store.getPrimaryTarget(), target(id))
        assert.equal(textAt(id), text)
        assert.equal(textAt(1), 'A')
      }
      // Repeated opens leave the same notice in place. [+] opens the default environment.
      let previous = lastNotice()
      await openEnv(2)
      assert.deepEqual([store.getPrimaryTarget(), lastNotice()?.id], [target(2), previous?.id])
      await openConv(2)
      await displace(2, addBtn)
      assert.deepEqual([store.getPrimaryTarget(), textAt(2)], [agentT('coder'), 'B'])
      await recover()
      assert.deepEqual(store.getPrimaryTarget(), target(2))

      // Without an open standby tab nothing is displaced right now (the orphaned draft is untouched
      // and simply shows up again when its page is reopened).
      await openConv(3)
      write(3, 'C')
      await openDraft(3)
      await actDo(() => store.actions.closeWorkspaceTab('agent:coder'))
      previous = lastNotice()
      await addBtn()
      assert.deepEqual([store.getPrimaryTarget(), textAt(3), lastNotice()?.id], [agentT('coder'), 'C', previous?.id])
      // A clean open standby (no text) is not reported either.
      act(() => { resetStandbyDrafts() })
      await openDraft(1)
      await openConv(1)
      await addBtn()
      assert.deepEqual([store.getPrimaryTarget(), lastNotice()?.id], [agentT('coder'), previous?.id])

      // Split panel: the right-stage `a:<profileId>` frame is displaced the same way (the primary
      // stays on its own /srv/review-1 standby; the split moves from /srv/review-2 to /srv/review-3).
      await openDraft(1)
      await actDo(() => { store.actions.openTarget(target(2), { split: true }) })
      act(() => { updateStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'coder', ...env('/srv/review-2') }), { text: 'split draft' }) })
      await displace(2, () => openEnv(3, 'split'))
      assert.ok(store.getRightStage().tabs.some((f) => f.kind === 'agent' && f.cwd === '/srv/review-3'))
      assert.deepEqual(store.getPrimaryTarget(), target(1))
      await actDo(() => store.actions.closeRightStage())
      act(() => { resetStandbyDrafts() })

      // C → B → C round trip through the notices: a recovery action must read the live slot, so the
      // draft it displaces on the way back gets its own notice instead of vanishing.
      for (const [id, text] of [[1, 'A'], [2, 'B'], [3, 'C']] as const) {
        write(id, text)
        await openDraft(id)
      }
      for (const [open, id, text, displaced] of [
        [() => openEnv(2), 2, 'B', 3], [recover, 3, 'C', 2], [recover, 2, 'B', 3],
      ] as const) {
        await displace(displaced, open)
        assert.deepEqual([store.getPrimaryTarget(), textAt(id)], [target(id), text])
      }
      assert.deepEqual([textAt(1), textAt(3)], ['A', 'C'])
      act(() => { resetStandbyDrafts() })

      // An environment changed on the standby page itself is described as chosen, not as the route it was opened with.
      assert.equal(describeStandbyEnvironment({ panel: 'primary', profileId: 'coder' }, { envCustomized: true, envNodeId: 'gpu', envCwd: '/srv/picked' }, en), 'gpu · /srv/picked')
      assert.equal(describeStandbyEnvironment({ panel: 'primary', profileId: 'coder', nodeId: 'local', cwd: '/srv/route' }, { envCustomized: false, envNodeId: undefined, envCwd: undefined }, en), '/srv/route')
      assert.equal(describeStandbyEnvironment({ panel: 'primary', profileId: 'coder' }, { envCustomized: false, envNodeId: undefined, envCwd: undefined }, en), 'the default environment')
    })
  })

  test('a conversation that is still loading or shows its load-error page keeps the tab-bar restore button: its own top bar (and Workbench toggle) is absent', async () => {
    const store = chatStore([])
    await withTabBar(store, async ({ host }) => {
      const restoreBtn = () => host.querySelector('[data-testid="workspace-tab-split-expand-btn"]')
      await actDo(() => { store.actions.openTarget({ kind: 'overview' }, { split: true }); store.actions.collapseRightStage() })
      // Summary unknown yet → ConversationPaneLoading, no top bar: restore lives here.
      assert.ok(restoreBtn() !== null)
      await actDo(() => store.updateLive((prev) => ({ ...prev, conversations: [makeConv(1, { title: 'Loaded later' })] })))
      assert.ok(restoreBtn() !== null)
      await actDo(() => store.setLoadErrors({ 'conversation:1': 'HTTP 503' }))
      assert.ok(restoreBtn() !== null)
      await actClick(restoreBtn()!)
      assert.equal(store.getRightOpen(), true)
      await actDo(() => store.actions.collapseRightStage())
      await actDo(() => store.setLoadErrors({}))
      assert.ok(restoreBtn() !== null && host.querySelector('.workspace-tab-split-picker-btn') === null)
    })
  })

  test('App.tsx placement & desktop inline rightMaximized hides/restores <WorkspaceTabBar />', async () => {
    cleanups.push(mockMatchMedia((q) => q.includes('min-width: 1024px'), { act: actDo }).restore)
    const convs = [makeConv(1, { title: 'Primary Working', status: 'working' }), makeConv(2, { title: 'Second Conv', status: 'idle' })]
    cleanups.push(stubFetchJson([
      { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
      snapshotRoute({ bootId: 'tabs-boot', conversations: convs }),
      {
        match: /^\/api\/conversations\/(\d+)(?:\?|$)/,
        respond: (call: RecordedFetchCall) => {
          const id = Number(call.pathname.split('/').pop())
          return { ...(convs.find((c) => c.id === id) ?? makeConv(id)), entries: [] }
        },
      },
      { match: '/api/profiles', respond: DEFAULT_PROFILES },
    ], { fallback: [] }).restore)

    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts')
    try {
      await withMountedRoot(e(HelmxStoreProvider, null, e(App)), async ({ host }) => {
        await waitForCondition(() => host.querySelector('main.helmx-main-stage > .workspace-header > .workspace-tab-bar') !== null && host.querySelector('.helmx-panes.has-right > .helmx-right-pane') !== null)
        const mainStage = host.querySelector<HTMLElement>('main.helmx-main-stage')!
        const panes = mainStage.querySelector<HTMLElement>(':scope > .helmx-panes.has-right')!
        const tabBar = mainStage.querySelector<HTMLElement>(':scope > .workspace-header > .workspace-tab-bar')!
        assert.ok(tabBar.parentElement?.nextElementSibling === panes)
        assert.ok(panes.querySelector('.helmx-primary-pane .workspace-tab-bar') === null)
        assert.ok(panes.querySelector('.helmx-right-pane .workspace-tab-bar') === null)
        assert.ok(panes.querySelector('.helmx-primary-pane .pane-topbar') !== null)
        assert.ok(panes.querySelector('.helmx-right-pane .right-stage-tab-bar.helmx-tab-strip-panel') !== null)
      })
    } finally {
      window.history.replaceState(null, '', '#/')
    }

    const maxStore = makeTestStore({ locale: 'en', primaryTarget: convT(1), conversations: [makeConv(1), makeConv(2)], rightTarget: convT(2) })
    await withTabBar(maxStore, async ({ host }) => {
      assert.ok(host.querySelector('.workspace-tab-bar') !== null)
      await actDo(() => maxStore.actions.setRightMaximized(true))
      assert.ok(host.querySelector('.workspace-tab-bar') === null)
      await actDo(() => maxStore.actions.setRightMaximized(false))
      assert.ok(host.querySelector('.workspace-tab-bar') !== null)
    })
  })

  test('recentlyClosed LIFO stack, composer-dirty auto-pin + logout reset, and store close-guard veto/force', () => {
    // 1. recentlyClosed cap=10, standby exclusion, pruning, sp.* restore
    const convs = Array.from({ length: 13 }, (_, idx) => makeConv(idx + 1))
    const catalog = makeCatalog({ conversations: convs })
    let state = syncWorkspacePrimaryTarget(syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), convT(1), catalog, { mode: 'pinned' }), agentT('assistant'), catalog)
    for (let id = 2; id <= 12; id++) state = syncWorkspacePrimaryTarget(state, convT(id), catalog, { mode: 'pinned' })
    state = syncWorkspacePrimaryTarget(state, notes({ note: 'saved.md' }), catalog, { mode: 'pinned' })
    state = closeWorkspaceTabSet(state, new Set(['agent:assistant']), catalog)
    assert.equal(state.recentlyClosed.some((x) => x.key === 'agent:assistant'), false)
    for (let id = 2; id <= 12; id++) state = closeWorkspaceTabSet(state, new Set([`c/${id}`]), catalog)
    state = closeWorkspaceTabSet(state, new Set(['screen:builtin:notes/library']), catalog)
    assert.deepEqual([state.recentlyClosed.length, state.recentlyClosed[0]?.key, state.recentlyClosed[1]?.key], [MAX_RECENTLY_CLOSED_WORKSPACE_TABS, 'screen:builtin:notes/library', 'c/12'])

    const reopened = reopenClosedWorkspaceTab(state, catalog)
    state = reopened.state
    assert.deepEqual([reopened.reopened?.key, state.strip.activeKey, getTab(state, 'screen:builtin:notes/library')?.preview], ['screen:builtin:notes/library', 'screen:builtin:notes/library', false])
    assert.deepEqual(resolveWorkspaceTabTarget(state, 'screen:builtin:notes/library'), notes({ note: 'saved.md' }))

    const older = reopenClosedWorkspaceTab(state, catalog, 'c/10')
    assert.deepEqual([older.reopened?.key, older.state.strip.activeKey, older.state.recentlyClosed.some((x) => x.key === 'c/12'), older.state.recentlyClosed.some((x) => x.key === 'c/10')], ['c/10', 'c/10', true, false])

    const prunedCatalog = makeCatalog({ conversations: convs.filter((c) => c.id !== 12), missingConversations: new Set([12]), plugins: [mkPlugin('builtin:notes', { enabled: false, status: 'disabled' })], groupedUi: groupUiContributions([]) })
    state = reconcileWorkspaceTabsCatalog(state, prunedCatalog)
    assert.equal(state.recentlyClosed.some((x) => x.key === 'c/12'), false)
    assert.equal(reopenClosedWorkspaceTab(state, prunedCatalog).reopened?.key, 'c/11')

    // 2. composer-dirty auto-pins without TabStrip dirty dot & logout clears memory + UiStateStore
    const sessionMem = createMemoryUiStateStorage()
    const localMem = createMemoryUiStateStorage()
    const store = makeTestStore({
      locale: 'en', primaryTarget: convT(1), conversations: [makeConv(1), makeConv(2)], profiles: DEFAULT_PROFILES,
      uiState: new UiStateStore({ sessionStorage: sessionMem, localStorage: localMem, autoBindUnload: false }),
    })
    store.actions.openTarget(convT(2), { tabMode: 'preview' })
    assert.deepEqual(tabPairs(store), [['c/1', false], ['c/2', true]])
    try {
      setComposerDirty('composer-2', { hasDraftText: true, editingEntry: false, hasAttachments: false, busy: false }, 2)
      assert.equal(getTab(store, 'c/2')?.preview, false)
      assert.notEqual(getTab(store, 'c/2')?.dirty, true)
      const localCheck = new UiStateStore({ sessionStorage: createMemoryUiStateStorage(), localStorage: localMem, autoBindUnload: false })
      assert.ok(loadWorkspaceScene(localCheck)?.tabs.some((t) => t.key === 'c/2'))
      localCheck.dispose()

      clearComposerDirty('composer-2')
      assert.equal(getTab(store, 'c/2')?.preview, false)
      store.actions.closeWorkspaceTab('c/2')
      assert.deepEqual(store.getWorkspaceTabs().recentlyClosed.map((x) => x.key), ['c/2'])

      store.prepareLogoutHistoryReset()
      store.finishLogoutStateReset()
      assert.deepEqual([store.getWorkspaceTabs().strip.tabs, store.getWorkspaceTabs().recentlyClosed, store.getWorkspaceTabs().targetByKey], [[], [], {}])
      const postLogout = new UiStateStore({ sessionStorage: sessionMem, localStorage: localMem, autoBindUnload: false })
      assert.equal(loadWorkspaceScene(postLogout), undefined)
      postLogout.dispose()
    } finally {
      clearComposerDirty('composer-2')
    }

    // 3. store close guards veto vs force close
    const guardStore = chatStore([1, 2, 3])
    guardStore.actions.openTarget(convT(2), { tabMode: 'pinned' })
    guardStore.actions.openTarget(convT(3), { tabMode: 'pinned' })
    let guardCalls = 0
    for (const key of ['c/1', 'c/2', 'c/3']) guardStore.registerWorkspaceTabCloseGuard(key, () => { guardCalls += 1; return false })
    guardStore.actions.closeAllWorkspaceTabs()
    assert.deepEqual([guardCalls, tabKeys(guardStore), guardStore.getWorkspaceTabs().recentlyClosed, guardStore.getWorkspaceTabs().strip.activeKey], [3, ['c/1', 'c/2', 'c/3'], [], 'c/1'])
    guardStore.actions.closeAllWorkspaceTabs({ force: true })
    assert.deepEqual([guardCalls, guardStore.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.fixed === true]), guardStore.getWorkspaceTabs().recentlyClosed.map((x) => x.key)], [3, [['agent:assistant', true]], ['c/1', 'c/3', 'c/2']])
  })

  test.each(['close', 'edit', 'edit while saving', 'replace guard'] as const)(
    'a pending %s confirmation only authorizes its original editor and placement', async operation => {
      const store = chatStore([1, 2, 3])
      const { openTarget, openRightConversation, closeWorkspaceTab } = store.actions
      openTarget(convT(2))
      openRightConversation(3)
      const approval = deferred<boolean>()
      const key = 'c/2'
      if (operation === 'edit while saving') store.setWorkspaceTabDynamicMeta(key, { dirty: true })
      let calls = 0
      store.registerWorkspaceTabCloseGuard(key, () => { calls++; return approval.promise })
      closeWorkspaceTab(key)
      closeWorkspaceTab(key)
      assert.equal(calls, 1)
      if (operation === 'edit') store.setWorkspaceTabDynamicMeta(key, { dirty: true })
      else if (operation === 'edit while saving') {
        store.navActions.editorChanged('primary', key)
        store.setWorkspaceTabDynamicMeta(key, { dirty: false })
      } else if (operation === 'replace guard') store.registerWorkspaceTabCloseGuard(key, () => false)
      else {
        closeWorkspaceTab(key, { force: true })
        openTarget(convT(2))
      }
      const before = store.getState()
      approval.resolve(true)
      await flushMacrotask()
      assert.equal(store.getWorkspaceTabs(), before.workspaceTabs)
      assert.equal(store.getNavSlice(), before.nav)
    },
  )

  test('a standby move transfers its full draft and refuses to overwrite a destination draft', () => {
    const store = makeTestStore({ conversations: [makeConv(1)], profiles: DEFAULT_PROFILES })
    const target = { kind: 'agent', profileId: 'assistant' } as const
    const primary = standbyDraftKey({ ...target, panel: 'primary' })
    const right = standbyDraftKey({ ...target, panel: 'split' })
    store.actions.openTarget(target, { tabMode: 'pinned' })
    updateStandbyDraft(primary, { text: 'first draft', model: 'example/model' })
    store.actions.moveWorkspaceTabToRightStage()
    assert.equal(getStandbyDraft(right).text, 'first draft')
    assert.equal(getStandbyDraft(primary).text, '')
    updateStandbyDraft(primary, { text: 'second draft' })
    store.actions.promoteRightTargetToPrimary()
    assert.equal(getStandbyDraft(primary).text, 'second draft')
    assert.equal(getStandbyDraft(right).text, 'first draft')
    updateStandbyDraft(primary, { text: '' })
    store.actions.promoteRightTargetToPrimary()
    assert.equal(getStandbyDraft(primary).text, 'first draft')
    assert.equal(getStandbyDraft(primary).model, 'example/model')
    assert.equal(getStandbyDraft(right).text, '')
    store.dispose()
    resetStandbyDrafts()
  })

  test('moving a previously saved standby draft under content protection keeps it in memory', () => {
    const protector = { ...makePlugin({ id: 'demo:protector', status: 'active' }), protectsContent: true as const }
    const store = makeTestStore({ profiles: DEFAULT_PROFILES, plugins: [protector] })
    const target = { kind: 'agent', profileId: 'assistant' } as const
    const primary = standbyDraftScopeKey(standbyDraftKey({ ...target, panel: 'primary' }))
    const rightKey = standbyDraftKey({ ...target, panel: 'split' })
    const right = standbyDraftScopeKey(rightKey)
    const draft = { text: 'draft saved before content protection', references: [], updatedAt: 1 }
    store.actions.openTarget(target, { tabMode: 'pinned' })
    store.uiState.set({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: primary }, draft, { tier: 'session' })
    store.actions.moveWorkspaceTabToRightStage()
    assert.equal(getStandbyDraft(rightKey).text, draft.text)
    assert.equal(readSavedComposerDraft(store.uiState, primary), null)
    assert.equal(readSavedComposerDraft(store.uiState, right), null)
    store.dispose()
    resetStandbyDrafts()
  })

  test('a confirmation from the previous session cannot close a reopened tab', async () => {
    const store = makeTestStore({ conversations: [makeConv(1), makeConv(2)], profiles: DEFAULT_PROFILES })
    const approval = deferred<boolean>()
    store.registerWorkspaceTabCloseGuard('c/1', () => approval.promise)
    store.actions.closeWorkspaceTab('c/1')
    store.prepareLogoutHistoryReset()
    store.finishLogoutStateReset()
    store.runInBatch(() => {
      store.commitInternal({ auth: { ...store.getAuthSlice(), authenticated: true } })
      store.updateLive((state) => ({ ...state, conversations: [makeConv(1), makeConv(2)] }))
      store.actions.openTarget(convT(1))
      store.actions.openTarget(convT(2))
    })
    const before = store.getWorkspaceTabs()
    assert.ok(getTab(store, 'c/1'))
    approval.resolve(true)
    await flushMacrotask()
    assert.equal(store.getWorkspaceTabs(), before)
  })

  test('sidebar pinned/preview nav shells, Omnibox Open badge + Reopen command, and resolveRightFrameIcon', async () => {
    const sidebarUi: HelmxStoreValue['uiContributions'] = [
      ...NOTES_UI,
      { pluginId: 'builtin:notes', surface: 'sidebar.item', spec: { id: 'notes-nav', label: { en: 'Notes', 'zh-CN': '笔记' }, icon: 'notebook-pen', target: 'screen:builtin:notes/library', quickEntry: true } },
      { pluginId: 'builtin:triggers', surface: 'screen', spec: { id: 'overview', label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock', client: { module: 'client.tsx', export: 'TriggersScreen' } } },
      { pluginId: 'builtin:triggers', surface: 'sidebar.item', spec: { id: 'triggers-nav', label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock', target: 'screen:builtin:triggers/overview', order: 10 } },
      { pluginId: 'builtin:workflow', surface: 'screen', spec: { id: 'library', label: { en: 'Workflows', 'zh-CN': '工作流' }, icon: 'workflow', client: { module: 'client.tsx', export: 'WorkflowScreen' } } },
      { pluginId: 'builtin:workflow', surface: 'sidebar.item', spec: { id: 'workflow-nav', label: { en: 'Workflows', 'zh-CN': '工作流' }, icon: 'workflow', target: 'screen:builtin:workflow/library', order: 20 } },
    ]
    const store = makeTestStore({
      locale: 'en', primaryTarget: convT(1),
      conversations: [makeConv(1, { title: 'Conv One', updatedAt: 400 }), makeConv(2, { title: 'Conv Two', updatedAt: 300 }), makeConv(3, { title: 'Conv Three', updatedAt: 200 })],
      profiles: DEFAULT_PROFILES, plugins: [mkPlugin('builtin:notes'), mkPlugin('builtin:triggers'), mkPlugin('builtin:workflow')], uiContributions: sidebarUi,
    })

    await withStoreRoot(store, e(Sidebar), async ({ host }) => {
      const preview = (k: string) => getTab(store, k)?.preview
      const findBtn = (sel: string, text: string) => Array.from(host.querySelectorAll<HTMLButtonElement>(sel)).find((b) => b.textContent?.includes(text))!

      const convTwoBtn = host.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="Conv Two"]')!
      await actClick(convTwoBtn)
      assert.equal(preview('c/2'), false)
      await actDo(() => host.querySelector('button.sidebar-overview-open[title="Conv Three"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
      assert.equal(preview('c/3'), false)
      await actClick(convTwoBtn, isApplePlatform() ? { metaKey: true } : { ctrlKey: true })
      assert.equal(preview('c/2'), false)

      const rowMenuBtn = host.querySelector('button.sidebar-overview-open[title="Conv One"]')!.closest('.sidebar-overview-head')!.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!
      const items = await openPointerMenu(rowMenuBtn)
      assert.equal(menuLabels(items).includes('Open in pinned tab'), false)
      const splitItem = items.find((el) => (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent)?.trim() === 'Open in workbench')
      assert.equal(splitItem?.querySelector('.helmx-kbd')?.textContent, 'Ctrl+Enter')
      await closeEscapeMenu()

      await actDo(() => host.querySelector('button.rail-quick-btn')!.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })))
      assert.equal(preview('screen:builtin:notes/library'), false)
      await actDo(() => store.actions.closeWorkspaceTab('screen:builtin:notes/library'))

      await actClick(host.querySelector('button.rail-space-btn[aria-label^="Views space"]'))
      assert.equal(preview('screen:builtin:triggers/overview'), true)
      assert.equal(Array.from(host.querySelectorAll('.sidebar-views-unpinned .nav-open')).some((b) => b.textContent?.includes('Notes')), false)
      assert.equal(Array.from(host.querySelectorAll('[data-testid="sidebar-pinned-views-section"] .nav-open')).some((b) => b.textContent?.includes('Notes')), true)

      const triggersBtn = findBtn('.sidebar-group .nav-open', 'Triggers')
      const workflowBtn = findBtn('.sidebar-group .nav-open', 'Workflows')
      await actClick(workflowBtn)
      assert.deepEqual([tabKeys(store).includes('screen:builtin:triggers/overview'), preview('screen:builtin:workflow/library')], [false, true])
      await actDo(() => workflowBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
      assert.equal(preview('screen:builtin:workflow/library'), false)
      await actClick(triggersBtn, { ctrlKey: true })
      assert.deepEqual([preview('screen:builtin:triggers/overview'), tabKeys(store).includes('screen:builtin:workflow/library')], [false, true])

      await actClick(host.querySelector('button.rail-space-btn[aria-label^="Settings space"]'))
      assert.equal(preview('settings:profiles'), true)
      await actClick(findBtn('.settings-nav .nav-open', 'Models'), { ctrlKey: true })
      assert.equal(preview('settings:models'), false)
      await actDo(() => findBtn('.settings-nav .nav-open', 'Plugin Center').dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })))
      assert.equal(preview('settings:plugins'), false)
    }, { tooltip: true })

    // Omnibox Open badge & Reopen command + resolveRightFrameIcon
    const groupedUi = groupUiContributions(NOTES_UI)
    const conv1 = makeConv(1, { title: 'Open Conv', status: 'idle' })
    const ctx = makeDomainCtx({
      activeTarget: convT(1), activeSurface: resolveOmniboxSurfaceContext(convT(1)), activeConversation: conv1,
      themePreference: 'dark', localePref: 'en', profiles: DEFAULT_PROFILES,
      conversations: [conv1, makeConv(2, { title: 'Working Conv', status: 'working' })],
      plugins: [mkPlugin('builtin:notes')], enabledPluginIds: new Set(['builtin:notes']), groupedUi, scopedPluginCommands: [],
      openWorkspaceTabKeys: new Set(['c/1', 'overview', 'screen:builtin:notes/library', 'settings:models']),
      reopenableWorkspaceTab: { key: 'c/3', label: 'Closed Conv 3' },
      reopenLastClosedWorkspaceTab: () => {},
    })
    const catalog = collectOmniboxDomainCatalog(ctx)
    assert.deepEqual(catalog.contextItems.find((item) => item.id === 'builtin:new-conversation')?.intent, { type: 'new-topic' })
    const OPEN = { label: 'Open', tone: 'neutral' }
    assert.deepEqual(catalog.conversationItems.find((i) => i.id === 'conv:1')?.statusBadge, OPEN)
    assert.equal(catalog.conversationItems.find((i) => i.id === 'conv:2')?.statusBadge, undefined)
    for (const [id, expected] of [
      ['builtin:open-overview', OPEN], ['builtin:overview-archived', undefined], ['view:builtin:notes/library', OPEN],
      ['builtin:open-provider-auth', OPEN], ['builtin:open-models-defaults', undefined],
    ] as const) assert.deepEqual(catalog.pageItems.find((i) => i.id === id)?.statusBadge, expected)
    assert.equal(catalog.pageItems.find((i) => i.intent.type === 'navigate' && i.intent.target.kind === 'agent')?.statusBadge, undefined)

    const preserved = collectOmniboxDomainCatalog(ctx, [{
      id: 'test-badge-preserve',
      buildPageItems: () => [{
        id: 'test:overview-custom-badge', kind: 'page', scope: 'pages', group: 'pages', title: 'Custom Overview',
        statusBadge: { label: 'Custom', tone: 'warn' }, searchTerms: { primary: ['Custom Overview'] }, intent: { type: 'navigate', target: { kind: 'overview' } },
      }],
    }])
    assert.deepEqual(preserved.pageItems[0]?.statusBadge, { label: 'Custom', tone: 'warn' })
    assert.equal(catalog.commandItems.find((i) => i.id === 'builtin:reopen-closed-tab')?.subtitle, 'Closed Conv 3')
    assert.equal(collectOmniboxDomainCatalog({ ...ctx, reopenableWorkspaceTab: null }).commandItems.some((i) => i.id === 'builtin:reopen-closed-tab'), false)

    const wbGroupedUi = {
      ...groupedUi,
      workbenchPanels: [
        { pluginId: 'builtin:changes', spec: { id: 'changes', label: 'Changes', icon: 'file-diff' } },
        { pluginId: 'sample', spec: { id: 'plain', label: 'Plain' } },
      ],
    }
    for (const [frame, ui, expected] of [
      [{ kind: 'overview' }, groupedUi, 'layout-grid'],
      [notes(), groupedUi, 'notebook-pen'],
      [screenT('builtin:unknown', 'missing'), groupedUi, 'layout-grid'],
      [{ kind: 'workbench', tab: 'artifacts' }, wbGroupedUi, 'paperclip'],
      [{ kind: 'workbench', tab: 'plugin:builtin:changes/changes' }, wbGroupedUi, 'file-diff'],
      [{ kind: 'workbench', tab: 'plugin:sample/plain' }, wbGroupedUi, 'layers'],
    ] as Array<[Parameters<typeof resolveRightFrameIcon>[0], typeof groupedUi, string]>) {
      assert.equal(resolveRightFrameIcon(frame, ui), expected)
    }
  })

  test('replaces the requested tab after the conversation directory catches up', () => {
    const store = chatStore([1, 2])
    store.navActions.acceptConversationSnapshot(new Set([1, 2]))
    store.actions.openTarget(convT(2), { tabMode: 'pinned' })
    store.actions.openTarget(convT(3), { history: 'replace', tabMode: 'pinned', replaceTarget: convT(2) })
    store.setLocale('zh-CN')
    assert.deepEqual(tabKeys(store), ['c/1', 'c/2'])
    assert.deepEqual(store.getPrimaryTarget(), convT(3))

    store.runInBatch(() => {
      store.navActions.observeConversationUpsert(3)
      store.updateLive((live) => ({ ...live, conversations: [...live.conversations, makeConv(3)] }))
    })
    assert.deepEqual(tabKeys(store), ['c/1', 'c/3'])
    assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/3')
    assert.equal(getTab(store, 'c/3')?.preview, false)
    store.dispose()
  })

  test('leaving a pending replacement cancels it even if the conversation arrives later', () => {
    const store = chatStore([1, 2])
    store.navActions.acceptConversationSnapshot(new Set([1, 2]))
    try {
      store.actions.openTarget(convT(2))
      store.actions.openTarget(convT(3), { tabMode: 'pinned', replaceTarget: convT(2) })
      store.actions.openTarget(convT(1))
      store.runInBatch(() => {
        store.navActions.observeConversationUpsert(3)
        store.updateLive(live => ({ ...live, conversations: changeSummary(live.conversations, 3, makeConv(3)) }))
      })
      assert.deepEqual(tabKeys(store), ['c/1', 'c/2'])
      assert.deepEqual(store.getPrimaryTarget(), convT(1))
      store.actions.openTarget(convT(3))
      assert.deepEqual(tabKeys(store), ['c/1', 'c/3', 'c/2'])
    } finally { store.dispose() }
  })

  test('retains tabs, workbench frames and closed history when summaries are evicted', () => {
    const store = chatStore([1, 2, 3, 4])
    try {
      store.navActions.acceptConversationSnapshot(new Set([1, 2, 3, 4]))
      const selection = { owner: 'host', key: 'selection', scopeKey: 'conv:2' }
      store.uiState.set(selection, 'keep', { tier: 'session' })
      store.actions.openRightWorkbench({ conversationId: 2, tab: 'artifacts' })
      store.actions.openTarget(convT(2))
      store.actions.openRightConversation(3)
      store.actions.openTarget(convT(4))
      store.actions.closeWorkspaceTab('c/4')
      const currentStage = store.getRightStage()

      store.updateLive(live => ({ ...live, conversations: live.conversations.filter(c => c.id === 1) }))
      assert.deepEqual(tabKeys(store), ['c/1', 'c/2'])
      assert.equal(getTab(store, 'c/2')?.label, 'Topic 2')
      assert.equal(store.getRightStage(), currentStage)
      assert.equal(store.uiState.get(selection, '', { tier: 'session' }), 'keep')
      store.actions.reopenLastClosedWorkspaceTab()
      assert.deepEqual(store.getPrimaryTarget(), convT(4))
      store.actions.activateWorkspaceTab('c/1')
      assert.equal(store.getRightStage().activeKey, 'wb:2:artifacts')
      store.actions.activateWorkspaceTab('c/2')
      assert.deepEqual(store.getRightTarget(), convT(3))
    } finally { store.dispose() }
  })

  test('a conversation created in another window cannot replace the draft or inherit its workbench', () => {
    const store = chatStore([1])
    store.actions.openTarget(agentT('assistant'))
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    updateStandbyDraft(key, { text: 'private draft' })
    store.actions.openRightConversation(1)
    store.updateLive(s => ({ ...s, conversations: [...s.conversations, makeConv(2)] }))
    store.actions.openTarget('assistant', { tabMode: 'pinned' })
    assert.deepEqual(store.getPrimaryTarget(), convT(2))
    assert.ok(tabKeys(store).includes('agent:assistant'))
    assert.equal(store.getRightStage().tabs.length, 0)
    store.actions.activateWorkspaceTab('agent:assistant')
    assert.equal(getStandbyDraft(key).text, 'private draft')
    assert.deepEqual(store.getRightTarget(), convT(1))
  })

  test('both tab strips prioritize actionable work over live execution and retain native failures', async () => {
    const pluginId = 'ext:tasks'
    const first = makeConv(1, { status: 'done', unread: true })
    const second = makeConv(2, { status: 'idle' })
    const store = chatStore([1, 2, 3])
    store.updateLive(s => applySnapshot(s, {
      bootId: 'test', seq: 0, pendingAsks: [], conversations: [first, second, makeConv(3)], plugins: [mkPlugin(pluginId)],
      ui: [{ pluginId, surface: 'plugin.slot', spec: { id: 'state', target: OVERVIEW_CARD_META_SLOT,
        trackingDoc: 'work', client: { module: 'work.tsx', export: 'Status' } } }],
      pluginDocs: [{ pluginId, name: 'work', value: { byConversation: {} } }],
    }))
    store.actions.openTarget(convT(3))
    store.actions.openTarget(convT(2), { split: true })
    const update = (...phases: string[]) => actDo(() => store.updateLive(s => applyEventFrame(s, { seq: s.seq + 1, event: {
      type: 'plugin.doc.updated', doc: { pluginId, name: 'work', value: { byConversation: {}, work: phases.map((phase, i) => ({
        ...(phase === 'assign' && { requiresUser: true }), phase: phase === 'assign' ? 'blocked' : phase, sourceConversationId: 3, ownerConversationId: 3, targetConversationId: i + 1, workId: `w${i}`, title: 'Task', updatedAt: 1,
      })) } },
    } })))
    function OpenTabs() {
      const { items } = useTaskSections('open', [], [], [])
      return <output>{items.find(item => item.key === 'right:c:2')?.statusTone}</output>
    }
    await withStoreRoot(store, <><WorkspaceTabBar /><RightStageShell inline activeConversationId={3} renderTargetPane={() => null} /><OpenTabs /></>, async ({ host }) => {
      const light = (key: string, tone: string) => host.querySelector(`[data-tab-key="${key}"] .helmx-status-light-${tone}`)?.getAttribute('title')
      const blocked = () => [light('c/1', 'blocked'), light('c:2', 'blocked')]
      assert.ok(light('c/1', 'done'))
      assert.deepEqual(blocked(), [undefined, undefined])
      await update('blocked', 'uncertain')
      assert.deepEqual(blocked(), [undefined, undefined])
      assert.ok(light('c/1', 'done'))
      await update('assign', 'assign')
      assert.deepEqual(blocked(), ['Needs attention', 'Needs attention'])
      assert.equal(host.querySelector('output')?.textContent, 'blocked')
      await update('assign', 'review')
      assert.deepEqual(blocked(), ['Needs attention', undefined])
      assert.equal(host.querySelector('output')?.textContent, '')
      await update('review', 'assign')
      assert.ok(light('c/1', 'done'))
      assert.deepEqual(blocked(), [undefined, 'Needs attention'])
      await update('assign', 'assign')
      await actDo(() => store.updateLive(s => ({ ...s, conversations: [{ ...first, status: 'working' }, { ...second, status: 'error' }, makeConv(3)] })))
      assert.ok(light('c/1', 'blocked') && light('c:2', 'failed'))
      await update('review', 'assign')
      assert.ok(light('c/1', 'working') && light('c:2', 'failed'))
      await update('assign', 'assign')
      await actDo(() => store.updateLive(s => ({ ...s, conversations: [first, second, makeConv(3)] })))
      assert.deepEqual(blocked(), ['Needs attention', 'Needs attention'])
      await update()
      assert.deepEqual(blocked(), [undefined, undefined])
      assert.ok(light('c/1', 'done'))
    })
  })

  test('async standby commit before SSE & live running light on WorkspaceTabBar + RightStageShell', async () => {
    const commitStore = chatStore([1])
    commitStore.actions.pinWorkspaceTab('c/1')
    commitStore.actions.openTarget(agentT('assistant'))
    commitStore.actions.openTarget(convT(9), { history: 'replace', tabMode: 'pinned', replaceTarget: agentT('assistant') })
    assert.deepEqual(commitStore.getPrimaryTarget(), convT(9))
    commitStore.updateLive((s) => ({ ...s, conversations: [...s.conversations, makeConv(9, { title: 'Async Committed', status: 'working' })] }))
    assert.deepEqual([commitStore.getWorkspaceTabs().strip.activeKey, tabKeys(commitStore).includes('agent:assistant'), getTab(commitStore, 'c/9')?.preview], ['c/9', false, false])

    const conv1 = makeConv(1, { title: 'Primary Idle', status: 'idle' })
    const conv2 = makeConv(2, { title: 'Split Idle', status: 'idle' })
    const ringStore = makeTestStore({
      locale: 'en', primaryTarget: convT(1), rightStage: { tabs: [{ kind: 'conversation', conversationId: 2 }], activeKey: 'c:2', mru: ['c:2'] },
      rightCollapsed: false, conversations: [conv1, conv2], pluginDocs: {}, profiles: DEFAULT_PROFILES,
      uiContributions: [{ pluginId: 'builtin:workflow', surface: 'workbench.panel', spec: { id: 'tasks', label: 'Tasks', badge: { doc: 'run-badges', byConversationField: 'byConversation' } } }],
    })
    await withStoreRoot(ringStore, e(React.Fragment, null, e(WorkspaceTabBar), e(RightStageShell, { inline: true, activeConversationId: 1, renderTargetPane: () => null })), async ({ host }) => {
      assert.ok(host.querySelector('[data-tab-key="c/1"] .helmx-status-light-working') === null)
      assert.ok(host.querySelector('[data-tab-key="c:2"] .helmx-status-light-working') === null)

      await actDo(() => ringStore.updateLive((s) => ({
        ...s, pluginDocs: { 'builtin:workflow/run-badges': { byConversation: { '1': { count: 2, tone: 'accent', footerText: '2 running' }, '2': { count: 1, tone: 'accent', footerText: '1 running' } } } },
      })))
      assert.equal(host.querySelector('[data-tab-key="c/1"] .helmx-status-light-working')?.getAttribute('title'), 'Running · background task: 2 running')
      assert.equal(host.querySelector('[data-tab-key="c:2"] .helmx-status-light-working')?.getAttribute('title'), 'Running · background task: 1 running')

      await actDo(() => ringStore.updateLive((s) => ({
        ...s, pluginDocs: { 'builtin:workflow/run-badges': { byConversation: { '1': { count: 2, tone: 'neutral' }, '2': { count: 1, tone: 'neutral' } } } },
      })))
      assert.ok(host.querySelector('[data-tab-key="c/1"] .helmx-status-light-working') === null)
      assert.ok(host.querySelector('[data-tab-key="c:2"] .helmx-status-light-working') === null)

      await actDo(() => ringStore.updateLive((s) => ({ ...s, conversations: [{ ...conv1, contextUsage: { tokens: 2500, compacting: true } }, conv2] })))
      assert.equal(host.querySelector('[data-tab-key="c/1"] .helmx-status-light-working')?.getAttribute('title'), 'Running · background task: Compacting context')
    })
  })

  test('document locations reuse the primary tab and never prune a pre-existing dirty split draft', () => {
    const pluginId = 'builtin:notes'
    const ui = makeMultiDocUi(pluginId, 'library', 'Notes', { keyParams: ['vault', 'path'] })
    const target = screenT(pluginId, 'library', { path: 'a.md' })
    const anchored = screenT(pluginId, 'library', { path: 'a.md', anchor: 'detail' })
    const uiState = { uiContributions: ui, plugins: [mkPlugin(pluginId)] }
    const store = makeTestStore({ ...uiState, primaryTarget: target })
    store.actions.openTarget(anchored, { split: true })
    assert.equal(store.getSnapshot().rightStage.tabs.length, 0)
    assert.deepEqual(store.getPrimaryTarget(), anchored)

    const frame = annotateRightStageFrame(anchored, groupUiContributions(ui).screens)
    const key = rightStageFrameKey(frame)
    const legacyStore = makeTestStore({ ...uiState, primaryTarget: target, rightStage: { tabs: [frame], activeKey: key, mru: [key] } })
    legacyStore.setWorkspaceTabDynamicMeta(key, { dirty: true }, 'split')
    legacyStore.actions.setScreenParams({ anchor: 'detail' })
    assert.deepEqual(legacyStore.getPrimaryTarget(), anchored)
    assert.equal(legacyStore.getSnapshot().rightStage.tabs.length, 1)
    assert.equal(rightStageFrameKey(legacyStore.getSnapshot().rightStage.tabs[0]!), key)
    legacyStore.dispose()
  })

  test('multi-doc screen workspaceTabs: keys, cold-boot rekey, hostPort, Activity Rail MRU, and base-directory replacement', async () => {
    const multiDocUi = makeMultiDocUi('builtin:notes', 'library', { en: 'Notes Library', 'zh-CN': '笔记库' }, {
      keyParams: ['vault', 'path'], itemIcon: 'file-text', titleParam: 'path', clientExport: 'NotesScreen',
      sidebar: { id: 'notes-library', quickEntry: true },
    })
    const groupedUi = groupUiContributions(multiDocUi)
    const screens = groupedUi.screens
    const baseEntry = notes()
    const docTarget = notes({ vault: 'my vault', path: 'inbox/hello world.md', extra: 'ignored' })
    const docKey = targetToWorkspaceTabKey(docTarget, screens)

    assert.equal(targetToWorkspaceTabKey(notes({ vault: 'work' }), screens), 'screen:builtin:notes/library')
    assert.equal(docKey, 'screen:builtin:notes/library?path=inbox%2Fhello%20world.md&vault=my%20vault')
    assert.equal(screenBaseKey('builtin:notes', 'library'), 'screen:builtin:notes/library')
    assert.equal(isPersistableWorkspaceTabKey(docKey), true)
    assert.deepEqual(parseScreenTabKey(docKey), { pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/hello world.md', vault: 'my vault' } })
    assert.deepEqual(parseWorkspaceTabKeyToTarget(docKey), notes({ path: 'inbox/hello world.md', vault: 'my vault' }))
    assert.equal(parseScreenTabKey('screen:builtin:notes/library?'), null)

    const catalog = makeCatalog({ conversations: [makeConv(1)], groupedUi })
    assert.deepEqual([buildWorkspaceTabItem(docKey, catalog, true).label, buildWorkspaceTabItem(docKey, catalog, true).icon], ['hello world.md', 'file-text'])
    assert.equal(buildWorkspaceTabItem(docKey, catalog, true, 'Hello World').label, 'Hello World')
    const dynItem = buildWorkspaceTabItem(docKey, catalog, true, 'Hello World', { title: 'Live Title', icon: 'sparkles', dirty: true })
    assert.deepEqual([dynItem.label, dynItem.icon, dynItem.dirty], ['Live Title', 'sparkles', true])

    const preCatalog: WorkspaceTabsCatalog = { ...catalog, pluginsLoaded: false, groupedUi: { screens: [], sidebarItems: [] } }
    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), docTarget, preCatalog, { mode: 'pinned' })
    const rekeyed = reconcileWorkspaceTabKeys(state, screens)
    assert.deepEqual([rekeyed.rekeyed.get('screen:builtin:notes/library'), rekeyed.state.strip.activeKey], [docKey, docKey])
    state = reconcileWorkspaceTabsCatalog(rekeyed.state, catalog)
    assert.deepEqual([tabKeys(state), state.strip.activeKey], [[docKey], docKey])

    const noteT = (path: string) => notes({ path })
    const store = makeTestStore({
      locale: 'en', primaryTarget: convT(1), conversations: [makeConv(1), makeConv(2)],
      profiles: DEFAULT_PROFILES, plugins: [mkPlugin('builtin:notes')], uiContributions: multiDocUi,
    })
    const hostPort = createPluginClientHostPort(store)
    hostPort.openTarget('screen:builtin:notes/library?vault=default&path=a.md', { tabMode: 'pinned', history: 'push' })
    const noteAKey = 'screen:builtin:notes/library?path=a.md&vault=default'
    assert.deepEqual([store.getWorkspaceTabs().strip.activeKey, getTab(store, noteAKey)?.preview, store.pendingHistoryMode], [noteAKey, false, 'push'])
    hostPort.closeTarget?.('screen:builtin:notes/library?vault=default&path=a.md', { force: true })
    assert.equal(tabKeys(store).includes(noteAKey), false)

    // Activity Rail MRU resolution
    const resolveNotes = () => resolveSidebarTabTarget(baseEntry, store.getWorkspaceTabs(), store.getGroupedUi().screens)
    store.actions.openTarget(noteT('a.md'), { tabMode: 'pinned' })
    store.actions.openTarget(noteT('b.md'), { tabMode: 'pinned' })
    assert.deepEqual(resolveNotes(), noteT('b.md'))
    store.actions.closeWorkspaceTab('screen:builtin:notes/library?path=b.md')
    assert.deepEqual(resolveNotes(), noteT('a.md'))
    store.actions.closeAllWorkspaceTabs()
    assert.deepEqual(resolveNotes(), baseEntry)

    store.actions.openTarget(noteT('c.md'), { tabMode: 'preview' })
    assert.deepEqual(resolveNotes(), noteT('c.md'))
    store.actions.openTarget(convT(1), { tabMode: 'preview' })
    assert.deepEqual(resolveNotes(), baseEntry)

    store.actions.openTarget(noteT('c.md'), { tabMode: 'pinned' })
    store.actions.openTarget(convT(1), { tabMode: 'pinned' })
    store.actions.closeWorkspaceTab('screen:builtin:notes/library?path=c.md')
    assert.deepEqual(resolveNotes(), baseEntry)

    store.actions.openTarget(convT(2), { tabMode: 'pinned' })
    store.actions.openTarget({ kind: 'profiles' }, { tabMode: 'pinned' })
    store.actions.openSpace('conversations')
    assert.deepEqual(store.getPrimaryTarget(), convT(2))
    store.actions.closeWorkspaceTab('c/2')
    store.actions.openSpace('settings')
    store.actions.openSpace('conversations')
    assert.deepEqual(store.getPrimaryTarget(), convT(1))
    store.actions.openSpace('settings')
    store.actions.closeWorkspaceTab('c/1')
    store.actions.openSpace('conversations')
    assert.deepEqual(store.getPrimaryTarget(), agentT('assistant'))

    // Desktop base directory turns into pinned child doc in-place, respects explicit directory pin, rail click returns when expanded
    const dirStore = makeTestStore({
      locale: 'en', primaryTarget: convT(1), conversations: [makeConv(1)],
      profiles: DEFAULT_PROFILES, plugins: [mkPlugin('builtin:notes')], uiContributions: multiDocUi,
    })
    dirStore.actions.pinWorkspaceTab('c/1')
    dirStore.actions.openTarget(baseEntry)
    dirStore.actions.openTarget(notes({ vault: 'default', path: 'guide/intro.md' }), { tabMode: 'pinned' })
    assert.deepEqual(tabPairs(dirStore), [['c/1', false], ['screen:builtin:notes/library?path=guide%2Fintro.md&vault=default', false]])

    dirStore.actions.openTarget(baseEntry, { tabMode: 'pinned' })
    dirStore.actions.openTarget(notes({ vault: 'default', path: 'guide/second.md' }), { tabMode: 'pinned' })
    assert.equal(tabKeys(dirStore).includes('screen:builtin:notes/library'), true)

    dirStore.actions.setSidebarCollapsed(true)
    await withMountedRoot(
      <HostStoreProviders value={dirStore}><TooltipProvider><ScreenSidebarSlotProvider><Sidebar drawerMode={false} drawerOpen={false} onClose={() => {}} /><WorkspaceTabBar /></ScreenSidebarSlotProvider></TooltipProvider></HostStoreProviders>,
      async ({ host }) => {
        const railBtn = host.querySelector<HTMLButtonElement>('.rail-quick-btn')!
        const before = dirStore.getLocationState().primaryTarget
        await actClick(railBtn)
        assert.deepEqual(dirStore.getLocationState().primaryTarget, before)
        await actDo(() => dirStore.actions.setSidebarCollapsed(false))
        await actClick(railBtn)
        assert.deepEqual(dirStore.getLocationState().primaryTarget, baseEntry)
      },
    )
  })

  test('dynamic statusTone/statusLabel & declarative workspaceTabs.itemStatus / sidebarItem.badge / pruneMissing', async () => {
    // 1. Dynamic statusTone on WorkspaceTabs + RightStageShell (including hidden Activity)
    const termUi = makeMultiDocUi('ext:term', 'workspace', { en: 'Terminal', 'zh-CN': '终端' }, {
      icon: 'terminal', itemIcon: 'terminal', titleParam: 'session', clientExport: 'TerminalScreen',
    })
    const groupedUi = groupUiContributions(termUi)
    const catalog = makeCatalog({ conversations: [], plugins: [mkPlugin('ext:term')], groupedUi, locale: 'zh-CN' })
    const tabKey = 'screen:ext:term/workspace?session=s1'

    const workItem = buildWorkspaceTabItem(tabKey, catalog, false, undefined, { title: 'bash', statusTone: 'working', statusLabel: '工作中' })
    const clearItem = buildWorkspaceTabItem(tabKey, catalog, false, undefined, { title: 'bash', statusTone: null, statusLabel: '工作中' })
    assert.deepEqual([workItem.statusTone, workItem.statusLabel, clearItem.statusTone, clearItem.statusLabel], ['working', '工作中', undefined, undefined])

    let state = syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), screenT('ext:term', 'workspace', { session: 's1' }), catalog, { mode: 'pinned' })
    state = applyWorkspaceTabDynamicMeta(state, tabKey, { title: 'bash', statusTone: 'working', statusLabel: '工作中' }, catalog)
    assert.deepEqual([state.strip.tabs[0]?.statusTone, state.strip.tabs[0]?.statusLabel], ['working', '工作中'])
    state = applyWorkspaceTabDynamicMeta(state, tabKey, { title: 'bash', statusTone: null }, catalog)
    assert.deepEqual([state.strip.tabs[0]?.statusTone, state.strip.tabs[0]?.statusLabel], [undefined, undefined])

    const rightFrame = { kind: 'screen' as const, pluginId: 'ext:term', screenId: 'workspace', params: { session: 's1' }, rightStageKey: 'views:ext:term/workspace?session=s1' }
    const rightKey = 'views:ext:term/workspace?session=s1'
    const rightMeta = new Map<string, ScreenTabMetaUpdate>([[rightKey, { title: 'zsh', statusTone: 'blocked', statusLabel: '等待输入' }]])
    const rightArgs = { rightStage: { tabs: [rightFrame], activeKey: rightKey, mru: [rightKey] }, conversations: [], dynamicMetaByKey: rightMeta, groupedUi, locale: 'zh-CN' as const, t: createWebTranslator('zh-CN') }
    assert.deepEqual([buildRightStageTabStripItems(rightArgs)[0]?.label, buildRightStageTabStripItems(rightArgs)[0]?.statusTone], ['zsh', 'blocked'])
    rightMeta.set(rightKey, { title: 'zsh', statusTone: null })
    assert.equal(buildRightStageTabStripItems(rightArgs)[0]?.statusTone, undefined)

    let pushRightMeta: ((meta: ScreenTabMetaUpdate) => void) | null = null
    const rightStore = makeTestStore({
      localePreference: 'zh-CN', primaryTarget: convT(1), conversations: [makeConv(1)], profiles: DEFAULT_PROFILES,
      plugins: [mkPlugin('ext:term')], uiContributions: termUi,
      rightStage: { tabs: [rightFrame, { kind: 'overview' }], activeKey: rightKey, mru: [rightKey, 'overview'] }, rightCollapsed: false,
    })
    await withStoreRoot(rightStore, e(RightStageShell, {
      inline: true, activeConversationId: 1,
      renderTargetPane: (target, opts) => {
        if (target.kind === 'screen') pushRightMeta = opts?.onTabMetaChange ?? null
        return e('div', { 'data-right-pane': target.kind }, target.kind)
      },
    }), async ({ host }) => {
      await flushMicrotasks()
      const rightTab = () => host.querySelector<HTMLElement>(`.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="${rightKey}"]`)
      await actDo(() => pushRightMeta?.({ title: 'zsh', statusTone: 'working' as StatusLightTone, statusLabel: '工作中' }))
      assert.equal(rightTab()?.querySelector('.helmx-tab-strip-status[data-tone="working"]')?.getAttribute('title'), '工作中')
      await actDo(() => rightStore.actions.activateRightTab('overview'))
      assert.ok(rightTab()?.querySelector('.helmx-tab-strip-status[data-tone="working"]') !== null)
      await actDo(() => pushRightMeta?.({ title: 'zsh', statusTone: 'done', statusLabel: '已完成' }))
      assert.ok(rightTab()?.querySelector('.helmx-tab-strip-status[data-tone="done"]') !== null)
      await actDo(() => pushRightMeta?.({ title: 'zsh', statusTone: null }))
      assert.ok(rightTab()?.querySelector('.helmx-tab-strip-status') === null)
    }, { tooltip: true })

    // 2. Declarative itemStatus + directory aggregation + sidebarItem.badge + collectMissingWorkspaceTabStatusDocs
    const mixedUi: HelmxStoreValue['uiContributions'] = [
      ...makeMultiDocUi('ext:runner', 'workspace', { en: 'Runner', 'zh-CN': '运行器' }, {
        icon: 'terminal', itemIcon: 'terminal', titleParam: 'id',
        itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' }, sidebar: { id: 'runner', quickEntry: true },
      }),
      { pluginId: 'ext:monitor', surface: 'sidebar.item', spec: { id: 'monitor', label: { en: 'Monitor', 'zh-CN': '监控' }, icon: 'activity', target: 'screen:ext:monitor/dashboard', badge: { doc: 'alerts', countField: 'count', toneField: 'tone', dotField: 'running', summaryField: 'summary' } } },
      { pluginId: 'ext:monitor', surface: 'screen', spec: { id: 'dashboard', label: { en: 'Monitor', 'zh-CN': '监控' }, icon: 'activity' } },
    ]
    const statusStore = makeTestStore({
      locale: 'zh-CN', primaryTarget: convT(1), conversations: [makeConv(1)], plugins: [mkPlugin('ext:runner'), mkPlugin('ext:monitor')],
      uiContributions: mixedUi, profiles: DEFAULT_PROFILES,
      pluginDocs: {
        'ext:runner/summary': { terminals: [{ id: 'job-1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } }, { id: 'job-2', statusTone: 'idle', statusLabel: { en: 'Offline', 'zh-CN': '离线' } }] },
        'ext:monitor/alerts': { count: 0, running: false },
      },
    })
    const pushDoc = (k: string, v: unknown) => statusStore.updateLive((s) => ({ ...s, pluginDocs: { ...s.pluginDocs, [k]: v } }))
    const bgLight = () => resolveBackgroundTabsStatusLight(statusStore.getWorkspaceTabs().strip.tabs, statusStore.getWorkspaceTabs().strip.activeKey)

    const jobKey = 'screen:ext:runner/workspace?id=job-1'
    const dirKey = 'screen:ext:runner/workspace'
    const monKey = 'screen:ext:monitor/dashboard'
    statusStore.actions.openTarget(screenT('ext:runner', 'workspace', { id: 'job-1' }), { tabMode: 'pinned' })
    statusStore.actions.openTarget(convT(1))
    assert.deepEqual([getTab(statusStore, jobKey)?.statusTone, getTab(statusStore, jobKey)?.statusLabel], ['working', '工作中'])
    statusStore.setWorkspaceTabDynamicMeta(jobKey, { title: 'Build Job', statusTone: 'failed', statusLabel: '旧异常' })
    assert.deepEqual([getTab(statusStore, jobKey)?.label, getTab(statusStore, jobKey)?.statusTone], ['Build Job', 'working'])
    pushDoc('ext:runner/summary', { terminals: [{ id: 'job-1', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } }] })
    assert.equal(getTab(statusStore, jobKey)?.statusTone, 'done')
    statusStore.actions.openTarget(screenT('ext:runner', 'workspace', { id: 'job-1' }))
    assert.equal(getTab(statusStore, jobKey)?.statusTone, undefined)
    pushDoc('ext:runner/summary', { terminals: [{ id: 'job-1', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } }] })
    assert.equal(getTab(statusStore, jobKey)?.statusTone, 'blocked')
    pushDoc('ext:runner/summary', { terminals: [{ id: 'job-1', statusTone: null }] })
    assert.equal(getTab(statusStore, jobKey)?.statusTone, undefined)

    // Directory aggregation + single-page badge
    pushDoc('ext:runner/summary', { terminals: [{ id: 'job-1', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } }, { id: 'job-2', statusTone: 'idle' }] })
    statusStore.actions.closeWorkspaceTab(jobKey)
    statusStore.actions.openTarget(screenT('ext:runner', 'workspace'), { tabMode: 'pinned' })
    statusStore.actions.openTarget(convT(1))
    assert.deepEqual([getTab(statusStore, dirKey)?.statusTone, bgLight()?.statusTone], ['working', 'working'])

    statusStore.actions.openTarget(screenT('ext:runner', 'workspace', { id: 'job-1' }), { tabMode: 'pinned' })
    assert.deepEqual([getTab(statusStore, dirKey)?.statusTone, bgLight()], [undefined, null])

    pushDoc('ext:runner/summary', { terminals: [{ id: 'job-1', statusTone: 'working' }, { id: 'job-2', statusTone: 'blocked', statusLabel: '待确认' }] })
    assert.deepEqual([getTab(statusStore, dirKey)?.statusTone, bgLight()?.statusTone], ['blocked', 'blocked'])

    pushDoc('ext:runner/summary', { terminals: [{ id: 'job-2', statusTone: 'done', statusLabel: '已完成' }] })
    statusStore.actions.openTarget(screenT('ext:runner', 'workspace'))
    assert.equal(getTab(statusStore, dirKey)?.statusTone, undefined)

    statusStore.actions.openTarget(screenT('ext:monitor', 'dashboard'), { tabMode: 'pinned' })
    statusStore.actions.openTarget(convT(1))
    assert.equal(getTab(statusStore, monKey)?.statusTone, undefined)
    pushDoc('ext:monitor/alerts', { count: 2, tone: 'error', summary: { en: '2 alerts', 'zh-CN': '2 条告警' } })
    assert.deepEqual([getTab(statusStore, monKey)?.statusTone, getTab(statusStore, monKey)?.statusLabel, bgLight()?.statusTone], ['failed', '2 条告警', 'failed'])

    const missing = collectMissingWorkspaceTabStatusDocs(statusStore.getWorkspaceTabs().strip.tabs, statusStore.getGroupedUi().screens, {}, statusStore.getGroupedUi().sidebarItems)
    assert.deepEqual(missing.map((r) => `${r.pluginId}/${r.doc}`).sort(), ['ext:monitor/alerts', 'ext:runner/summary'])
  })

  test('replaceWorkspaceTab invariants, standby auto-pin / dirty protection / mobile preview, and reorderWorkspaceTab', () => {
    // 1. replaceWorkspaceTab invariants
    const [notesScreen] = makeMultiDocUi('builtin:notes', 'library', 'Notes')
    const catalog = makeCatalog({ conversations: [makeConv(1)], plugins: [mkPlugin('builtin:notes')], groupedUi: { screens: [notesScreen as WorkspaceTabsCatalog['groupedUi']['screens'][number]], sidebarItems: [] } })
    let state = syncWorkspacePrimaryTarget(syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), convT(1), catalog, { mode: 'pinned' }), agentT('assistant'), catalog)
    state = syncWorkspacePrimaryTarget(state, agentT('coder'), catalog, { replaceTabKey: 'agent:assistant' })
    assert.deepEqual(tabPairs(state), [['c/1', false], ['agent:coder', true]])
    state = syncWorkspacePrimaryTarget(state, agentT('coder', { nodeId: 'remote-1', cwd: '/srv' }), catalog, { replaceTabKey: 'agent:coder' })
    assert.deepEqual(state.targetByKey['agent:coder'], agentT('coder', { nodeId: 'remote-1', cwd: '/srv' }))

    state = syncWorkspacePrimaryTarget(state, notes({ path: 'old.md' }), catalog, { mode: 'pinned' })
    const renamed = syncWorkspacePrimaryTarget(state, notes({ path: 'new.md' }), catalog, { replaceTabKey: 'screen:builtin:notes/library?path=old.md' })
    assert.deepEqual([tabKeys(renamed).includes('screen:builtin:notes/library?path=old.md'), getTab(renamed, 'screen:builtin:notes/library?path=new.md')?.preview, renamed.recentlyClosed.some((x) => x.key === 'screen:builtin:notes/library?path=old.md')], [false, false, false])

    let mix = syncWorkspacePrimaryTarget(syncWorkspacePrimaryTarget(syncWorkspacePrimaryTarget(createEmptyWorkspaceTabsState(), convT(1), catalog, { mode: 'pinned' }), agentT('assistant'), catalog, { mode: 'pinned' }), agentT('coder'), catalog)
    const merged = syncWorkspacePrimaryTarget(mix, agentT('coder'), catalog, { replaceTabKey: 'agent:assistant' })
    assert.deepEqual([tabPairs(merged), merged.strip.activeKey], [[['c/1', false], ['agent:coder', false]], 'agent:coder'])

    // 2. standby right-stage migration, draft auto-pin, dirty sole standby protection, pre-catalog demotion, narrow viewport
    let narrowViewport = false
    cleanups.push(mockMatchMedia((q) => (q.includes('max-width') ? narrowViewport : !narrowViewport)).restore)
    const s1 = chatStore([1, 2], { primaryTarget: agentT('assistant') })
    s1.actions.openRightConversation(2)
    s1.actions.openTarget(agentT('coder'), { history: 'replace', replaceTarget: agentT('assistant') })
    assert.deepEqual([tabKeys(s1), s1.getRightStage().tabs.length], [['agent:coder'], 1])
    s1.actions.openTarget(convT(1), { tabMode: 'pinned' })
    s1.actions.openTarget(agentT('assistant'))
    assert.deepEqual(tabPairs(s1), [['c/1', false], ['agent:assistant', true]])
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), { text: 'unsent draft' })
    assert.deepEqual(tabPairs(s1), [['c/1', false], ['agent:assistant', false]])
    s1.actions.openTarget(convT(2))
    assert.deepEqual(tabKeys(s1), ['c/1', 'agent:assistant', 'c/2'])

    resetStandbyDrafts()
    const dirtySole = chatStore([1], { primaryTarget: agentT('assistant') })
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), { text: '', conversationId: 77 })
    dirtySole.actions.openTarget(convT(1))
    assert.deepEqual(dirtySole.getWorkspaceTabs().strip.tabs.map((t) => [t.key, t.fixed, t.preview]), [['agent:assistant', false, false], ['c/1', false, false]])

    const twoPluginsUi: HelmxStoreValue['uiContributions'] = [
      ...makeMultiDocUi('builtin:notes', 'library', 'Notes', { clientExport: 'NotesScreen' }),
      ...makeMultiDocUi('builtin:terminal', 'main', 'Terminal', { icon: 'terminal', titleParam: 'id', clientExport: 'TerminalScreen' }),
    ]
    const mdStore = chatStore([1], { primaryTarget: notes(), plugins: [mkPlugin('builtin:notes'), mkPlugin('builtin:terminal')], uiContributions: [] })
    assert.deepEqual(tabPairs(mdStore), [['screen:builtin:notes/library', false]])
    mdStore.updateLive((s) => ({ ...s, uiContributions: twoPluginsUi }))
    assert.deepEqual(tabPairs(mdStore), [['screen:builtin:notes/library', true]])
    mdStore.actions.openTarget(screenT('builtin:terminal', 'main'))
    assert.deepEqual(tabPairs(mdStore), [['screen:builtin:notes/library', true], ['screen:builtin:terminal/main', true]])
    mdStore.actions.openTarget(screenT('builtin:terminal', 'main', { id: 'term-1' }))
    assert.deepEqual(tabPairs(mdStore), [['screen:builtin:notes/library', true], ['screen:builtin:terminal/main?id=term-1', false]])

    const singleViewsUi: HelmxStoreValue['uiContributions'] = [
      { pluginId: 'builtin:triggers', surface: 'screen', spec: { id: 'manager', label: 'Triggers', icon: 'clock', client: { module: 'client.tsx', export: 'TriggersScreen' } } },
      { pluginId: 'builtin:workflow', surface: 'screen', spec: { id: 'library', label: 'Workflows', icon: 'workflow', client: { module: 'client.tsx', export: 'WorkflowScreen' } } },
      { pluginId: 'ext:quick', surface: 'screen', spec: { id: 'board', label: 'Quick Board', icon: 'layout-grid', client: { module: 'client.tsx', export: 'QuickBoardScreen' } } },
      { pluginId: 'ext:quick', surface: 'sidebar.item', spec: { id: 'board-nav', label: 'Quick Board', icon: 'layout-grid', target: 'screen:ext:quick/board', quickEntry: true } },
    ]
    const grp = groupUiContributions(singleViewsUi)
    assert.equal(isAutoReplaceableNavTarget(screenT('builtin:triggers', 'manager'), grp.screens, grp.sidebarItems), true)
    assert.equal(isAutoReplaceableNavTarget(screenT('ext:quick', 'board'), grp.screens, grp.sidebarItems), false)
    assert.equal(isAutoReplaceableNavTarget(agentT('assistant')), true)

    const coldView = chatStore([1], { primaryTarget: screenT('builtin:triggers', 'manager'), plugins: [mkPlugin('builtin:triggers'), mkPlugin('builtin:workflow'), mkPlugin('ext:quick')], uiContributions: [] })
    coldView.updateLive((s) => ({ ...s, uiContributions: singleViewsUi }))
    assert.deepEqual(tabPairs(coldView), [['screen:builtin:triggers/manager', true]])
    coldView.actions.openTarget({ kind: 'profiles' })
    coldView.actions.openTarget(screenT('builtin:workflow', 'library'))
    assert.deepEqual(tabPairs(coldView), [['screen:builtin:workflow/library', true], ['settings:profiles', true]])
    coldView.actions.openTarget(screenT('ext:quick', 'board'))
    assert.deepEqual(tabPairs(coldView), [['screen:builtin:workflow/library', true], ['screen:ext:quick/board', false], ['settings:profiles', true]])

    resetStandbyDrafts()
    narrowViewport = true
    const mob = chatStore([1, 2])
    mob.actions.openTarget(agentT('assistant'))
    mob.actions.openTarget(agentT('coder'))
    assert.deepEqual(tabPairs(mob), [['c/1', false], ['agent:coder', true]])
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'coder' }), { text: 'mobile draft' })
    mob.actions.openTarget(convT(1))
    mob.actions.openTarget(agentT('assistant'))
    assert.deepEqual(tabPairs(mob), [['c/1', false], ['agent:assistant', true], ['agent:coder', false]])
    mob.actions.openTarget(convT(2))
    assert.deepEqual(tabPairs(mob), [['c/1', false], ['c/2', false], ['agent:coder', false]])

    // 3. reorderWorkspaceTab & reorderRightTab
    narrowViewport = false
    const reStore = chatStore([1, 2, 3])
    reStore.actions.openTarget(convT(2))
    reStore.actions.openTarget(convT(3))
    reStore.actions.openTarget({ kind: 'profiles' })
    const pureMoved = reorderWorkspaceTab(reStore.getWorkspaceTabs(), 'settings:profiles', 1)
    assert.deepEqual([tabKeys(pureMoved), pureMoved.strip.tabs[1]?.preview, pureMoved.strip.activeKey], [['c/1', 'settings:profiles', 'c/2', 'c/3'], true, 'settings:profiles'])

    reStore.actions.reorderWorkspaceTab('c/3', 0)
    assert.deepEqual([tabKeys(reStore), reStore.getWorkspaceTabs().strip.activeKey, reStore.getWorkspaceTabs().strip.tabs[3]?.preview], [['c/3', 'c/1', 'c/2', 'settings:profiles'], 'settings:profiles', true])
    reStore.uiState.flushAll()
    assert.deepEqual(loadWorkspaceScene(reStore.uiState)?.tabs.map((x) => x.key), ['c/3', 'c/1', 'c/2', 'settings:profiles'])
    reStore.actions.closeWorkspaceTabsToRight('c/1')
    assert.deepEqual(tabKeys(reStore), ['c/3', 'c/1'])

    reStore.actions.activateWorkspaceTab('c/1')
    reStore.actions.openRightWorkbench({ tab: 'artifacts', conversationId: 1 })
    reStore.actions.openRightConversation(2)
    reStore.actions.openFilePreview({ conversationId: 1, path: 'README.md', mode: 'preview' })
    reStore.actions.reorderRightTab('file:1:README.md', 0)
    assert.deepEqual([reStore.getNavSlice().rightStage.tabs.map(rightStageFrameKey), reStore.getNavSlice().rightStage.previewKey], [['file:1:README.md', 'wb:1:artifacts', 'c:2'], 'file:1:README.md'])
  })

  test('fresh navigation survives rekey and initial directory hydration, then follows real deletions', () => {
    const store = chatStore([1], { plugins: [mkPlugin('ext:term')], uiContributions: [] })
    const uiContributions = makeMultiDocUi('ext:term', 'workspace', 'Terminals', {
      titleParam: 'id', itemStatus: { doc: 'summary', keyParam: 'id', pruneMissing: true },
    })
    const target = screenT('ext:term', 'workspace', { id: 'late' })
    const key = 'screen:ext:term/workspace?id=late'
    const updateDirectory = (items: { id: string; title: string }[]) => store.updateLive(live => ({
      ...live, uiContributions, pluginDocs: { 'ext:term/summary': { items } },
    }))
    try {
      store.actions.openTarget(target)
      assert.equal(stripOf(store).activeKey, 'screen:ext:term/workspace')
      updateDirectory([])
      assert.equal(stripOf(store).activeKey, key)
      assert.deepEqual(store.getPrimaryTarget(), target)
      updateDirectory([{ id: 'late', title: 'Late terminal' }])
      assert.equal(getTab(store, key)?.label, 'Late terminal')
      const before = store.getNotices().length
      updateDirectory([])
      assert.deepEqual(tabKeys(store), ['c/1'])
      assert.deepEqual(store.getPrimaryTarget(), convT(1))
      assert.equal(store.pendingHistoryMode, 'replace')
      assert.equal(store.getNotices().length, before + 1)
      assert.ok(store.getNotices().at(-1)?.title.includes('Late terminal'))
      updateDirectory([])
      assert.equal(store.getNotices().length, before + 1)
    } finally { store.dispose() }
  })

  test('pruneMissing (live + cold-boot hydration) and deleted profile pruning with dirty/error protection', () => {
    const pruneUi: HelmxStoreValue['uiContributions'] = [
      ...makeMultiDocUi('ext:term', 'workspace', { en: 'Terminals', 'zh-CN': '终端' }, {
        icon: 'terminal', itemIcon: 'terminal', titleParam: 'id',
        itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id', pruneMissing: true },
      }),
      ...makeMultiDocUi('ext:statusonly', 'board', { en: 'Board', 'zh-CN': '看板' }, {
        icon: 'layers', titleParam: 'id',
        itemStatus: { doc: 'summary', itemsField: 'items', keyParam: 'id' },
      }),
    ]
    const store = makeTestStore({
      locale: 'en', primaryTarget: convT(1), conversations: [makeConv(1)],
      plugins: [mkPlugin('ext:term'), mkPlugin('ext:statusonly')], uiContributions: pruneUi, profiles: DEFAULT_PROFILES,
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
    const pushTerm = (terminals: ReadonlyArray<Record<string, unknown>>) =>
      store.updateLive((s) => ({ ...s, pluginDocs: { ...s.pluginDocs, 'ext:term/summary': { terminals } } }))
    const termT = (id: string) => screenT('ext:term', 'workspace', { id })
    const termK = (id: string) => `screen:ext:term/workspace?id=${id}`

    store.actions.openTarget(termT('t-bg'), { tabMode: 'pinned' })
    store.actions.openTarget(termT('t-dirty'), { tabMode: 'pinned' })
    store.setWorkspaceTabDynamicMeta(termK('t-dirty'), { dirty: true })
    store.actions.openTarget(termT('t-closed'), { tabMode: 'pinned' })
    store.actions.closeWorkspaceTab(termK('t-closed'))
    store.actions.openTarget(screenT('ext:statusonly', 'board', { id: 'card-1' }), { tabMode: 'pinned' })
    store.actions.openTarget(termT('t-active'), { tabMode: 'pinned' })
    store.actions.openTarget(termT('t-right'), { split: true })
    store.actions.openTarget(termT('t-new'), { tabMode: 'pinned' })
    assert.ok(tabKeys(store).includes(termK('t-new')))

    store.updateLive((s) => ({ ...s, pluginDocs: { ...s.pluginDocs, 'ext:statusonly/summary': { items: [] } } }))
    assert.ok(tabKeys(store).includes('screen:ext:statusonly/board?id=card-1'))

    store.actions.activateWorkspaceTab(termK('t-active'))
    const noticesBefore = store.getNotices().length
    pushTerm([{ id: 't-active', title: 'Active Shell', statusTone: 'working' }, { id: 't-new', title: 'New Shell', statusTone: 'idle' }])
    assert.deepEqual([tabKeys(store).includes(termK('t-bg')), tabKeys(store).includes(termK('t-dirty')), tabKeys(store).includes(termK('t-new')), store.getWorkspaceTabs().recentlyClosed.some((x) => x.key === termK('t-closed')), store.getNavSlice().rightStage.tabs.length, store.getNotices().length], [false, true, true, false, 0, noticesBefore])

    pushTerm([{ id: 't-new', title: 'New Shell', statusTone: 'idle' }])
    assert.equal(tabKeys(store).includes(termK('t-active')), false)
    assert.notDeepEqual(store.getPrimaryTarget(), termT('t-active'))
    assert.equal(store.getNotices().at(-1)?.level, 'info')
    assert.ok(store.getNotices().at(-1)?.title.includes('Active Shell'))

    store.setWorkspaceTabDynamicMeta(termK('t-dirty'), { dirty: false })
    store.actions.activateWorkspaceTab(termK('t-new'))
    store.actions.closeOtherWorkspaceTabs(termK('t-new'), { force: true })
    pushTerm([])
    assert.deepEqual([store.getPrimaryTarget(), tabKeys(store)], [screenT('ext:term', 'workspace'), ['screen:ext:term/workspace']])

    // Cold-boot hydration prunes dead tabs while preserving fresh bogus deep links
    const termOnlyUi = pruneUi.slice(0, 1)
    const bootCold = (hash: string, bootId: string, pluginDocs?: Record<string, unknown>, seed?: () => UiStateStore): HelmxExternalStore => {
      clearWindowUiStateStorage()
      const uiState = seed ? seed() : new UiStateStore({ autoBindUnload: false })
      return makeTestStore({
        uiState, primaryTarget: parseLocationHash(hash).primaryTarget, kernelBootId: bootId,
        profiles: DEFAULT_PROFILES, conversations: [makeConv(1)], plugins: [mkPlugin('ext:term')],
        uiContributions: termOnlyUi, pluginDocs,
      })
    }
    const storeA = bootCold('#/views/ext:term/workspace?sp.id=dead-active', 'boot-1', undefined, () => {
      const uiState = new UiStateStore({ autoBindUnload: false })
      uiState.set(WORKSPACE_SCENE_ADDRESS, {
        version: 2, activeKey: termK('dead-active'),
        tabs: [
          { key: 'c/1', label: 'Main Chat', targetToken: 'c/1' },
          { key: termK('dead-bg'), label: 'Old BG', targetToken: 'views/ext:term/workspace?sp.id=dead-bg' },
          { key: termK('dead-active'), label: 'Old Active', targetToken: 'views/ext:term/workspace?sp.id=dead-active' },
        ],
        mru: [termK('dead-active'), 'c/1', termK('dead-bg')],
        recentlyClosed: [{ key: termK('dead-closed'), label: 'Old Closed', targetToken: 'views/ext:term/workspace?sp.id=dead-closed' }],
      }, { tier: 'session', debounceMs: 0 })
      return uiState
    })
    try {
      assert.deepEqual(tabKeys(storeA), ['c/1', termK('dead-bg'), termK('dead-active')])
      storeA.updateLive((s) => ({ ...s, pluginDocs: { 'ext:term/summary': { terminals: [{ id: 'live-1', title: 'Live' }] } } }))
      assert.deepEqual([tabKeys(storeA), storeA.getPrimaryTarget(), storeA.getWorkspaceTabs().recentlyClosed.length], [['c/1'], convT(1), 0])
    } finally {
      storeA.dispose()
    }

    const storeB = bootCold('#/views/ext:term/workspace?sp.id=typo-id', 'boot-2', { 'ext:term/summary': { terminals: [{ id: 'live-1', title: 'Live' }] } })
    try {
      assert.deepEqual([storeB.getPrimaryTarget(), tabKeys(storeB)], [termT('typo-id'), [termK('typo-id')]])
    } finally {
      storeB.dispose()
    }

    // Deleted profile auto-prunes clean agent tabs, protects dirty standby & load errors
    resetStandbyDrafts()
    const profStore = chatStore([1], { profiles: coderProfiles })
    profStore.actions.openTarget(agentT('coder'), { tabMode: 'pinned' })
    profStore.actions.openTarget(agentT('assistant'), { tabMode: 'pinned' })
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), { text: 'unsaved draft' })
    profStore.actions.activateWorkspaceTab('c/1')

    profStore.runInBatch(() => {
      profStore.setLoadErrors({ 'assets:profiles': '500' })
      profStore.patchCatalog({ profiles: [], profilesLoaded: true })
    })
    assert.deepEqual(tabKeys(profStore), ['c/1', 'agent:coder', 'agent:assistant'])
    profStore.runInBatch(() => {
      const reviewer = { id: 'reviewer', name: 'Reviewer', systemPrompt: '' }
      profStore.setLoadErrors({})
      profStore.patchCatalog({ profiles: [reviewer], profilesLoaded: true })
    })
    assert.deepEqual(tabKeys(profStore), ['c/1', 'agent:assistant'])
  })
})
