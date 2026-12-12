import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import React, { act, useState } from 'react'
import type {
  ConversationSummary,
  PluginSummary,
  PluginUiContribution,
  Profile,
} from '@helmx/protocol/browser'
import { UiStateScope, UiStateStore, usePersistedState, type UiStateStorageLike } from '@helmx/ui'
import { archiveConversationTags } from '../src/conversation/archive-model.js'
import { HelmxExternalStore, type AuthSlice, type CatalogSlice } from '../src/lib/helmx-store.js'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { emptyLiveState } from '../src/lib/live-state.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import {
  EMPTY_RIGHT_STAGE,
  openRightStageTab,
  rightStageFrameKey,
  type RightStageFrame,
} from '../src/lib/right-stage-model.js'
import { groupUiContributions, type ResolvedTarget } from '../src/lib/types.js'
import {
  formatLocationHash,
  formatResolvedTargetToken,
  formatRightFrameToken,
  parseLocationHash,
  parseResolvedTargetToken,
  parseRightFrameToken,
} from '../src/lib/url-hash-model.js'
import {
  loadWorkspaceScene,
  parseWorkspaceSceneSnapshot,
  resolveBootSceneFromUrl,
  resolveHomeLandingFromScene,
  saveWorkspaceScene,
  serializeWorkspaceSceneSnapshot,
  WORKSPACE_SCENE_ADDRESS,
  WORKSPACE_SCENE_MAX_BYTES,
} from '../src/lib/workspace-scene-model.js'
import { createEmptyWorkspaceTabsState, type WorkspaceTabsCatalog } from '../src/shell/workspace-tabs-model.js'
import { Sidebar } from '../src/shell/Sidebar.js'
import { RightStageShell } from '../src/conversation/RightStageShell.js'
import { PluginClientLoader } from '../src/ui/PluginClientLoader.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { actClick, ensureHappyDom, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin as makeBasePlugin, makeTestStore } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { clearWindowUiStateStorage, createMemoryUiStateStorage } from './helpers/store.js'

ensureHappyDom()

const PROFILES: Profile[] = [
  { id: 'coder', name: 'Coder' } as Profile,
  { id: 'assistant', name: 'Assistant' } as Profile,
]

const makePlugin = (id: string, name: string, enabled = true): PluginSummary =>
  ({ ...makeBasePlugin({ id, name, enabled }), state: enabled ? 'active' : 'disabled' }) as unknown as PluginSummary

const PLUGINS: PluginSummary[] = [makePlugin('notes', 'Notes', true), makePlugin('plan', 'Plan', true)]

const UI_CONTRIBUTIONS: PluginUiContribution[] = [
  { pluginId: 'notes', surface: 'sidebar.item',
    spec: { id: 'notes-nav', label: 'Notes', icon: 'book-open', target: 'screen:notes/library' } },
  { pluginId: 'plan', surface: 'sidebar.item',
    spec: { id: 'plan-nav', label: 'Plans', icon: 'list-checks', target: 'screen:plan/board' } },
  { pluginId: 'notes', surface: 'screen',
    spec: { id: 'library', label: 'Notes Library', client: { module: 'client.js', export: 'NotesScreen' } } },
  { pluginId: 'plan', surface: 'screen',
    spec: { id: 'board', label: 'Plan Board', client: { module: 'client.js', export: 'PlanBoard' } } },
  { pluginId: 'plan', surface: 'workbench.panel',
    spec: { id: 'panel', label: 'Plan', client: { module: 'client.js', export: 'PlanPanel' } } },
] as unknown as PluginUiContribution[]

const GROUPED_UI = groupUiContributions(UI_CONTRIBUTIONS)

const makeConv = (id: number, title: string, extra?: Partial<ConversationSummary>): ConversationSummary =>
  makeConversation({ id, title, profileId: 'coder', createdAt: id * 1000, updatedAt: id * 1000, ...extra })

const makeUiState = (
  localStorage: UiStateStorageLike = createMemoryUiStateStorage(),
  sessionStorage: UiStateStorageLike = createMemoryUiStateStorage(),
): UiStateStore => new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })

function makeCatalog(overrides?: Partial<WorkspaceTabsCatalog>): WorkspaceTabsCatalog {
  return {
    conversations: [makeConv(1, 'Alpha'), makeConv(2, 'Beta')],
    conversationsLoaded: true,
    plugins: PLUGINS,
    pluginsLoaded: true,
    groupedUi: GROUPED_UI,
    profiles: PROFILES,
    locale: 'en',
    t: createWebTranslator('en'),
    ...overrides,
  }
}

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
  window.matchMedia = ((query: string): MediaQueryList => {
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query)
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query)
    let matches = false
    if (minMatch) matches = width >= Number(minMatch[1])
    else if (maxMatch) matches = width <= Number(maxMatch[1])
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    } as MediaQueryList
  }) as typeof window.matchMedia
}

interface InternalPatchSurface {
  patchAuth(patch: Partial<AuthSlice>): void
  patchCatalog(patch: Partial<CatalogSlice>): void
}

function seedAuthenticatedStore(
  hash: string,
  options: {
    uiState: UiStateStore
    needsHomeLanding?: boolean
    conversations?: ConversationSummary[]
    plugins?: PluginSummary[]
    uiContributions?: PluginUiContribution[]
  },
): HelmxExternalStore {
  const store = new HelmxExternalStore(parseLocationHash(hash), {
    uiState: options.uiState,
    needsHomeLanding: options.needsHomeLanding ?? false,
  })
  const internal = store as unknown as InternalPatchSurface
  store.runInBatch(() => {
    internal.patchAuth({ authReady: true, authConfigured: true, authenticated: true, sseConnected: true,
      kernelBootId: 'boot-1' })
    internal.patchCatalog({ profiles: PROFILES, profilesLoaded: true, assetsLoaded: true })
    store.updateLive(() => ({
      ...emptyLiveState(),
      conversations: options.conversations ?? [makeConv(1, 'Alpha'), makeConv(2, 'Beta')],
      plugins: options.plugins ?? PLUGINS,
      uiContributions: options.uiContributions ?? UI_CONTRIBUTIONS,
      nodesLoaded: true,
    }))
  })
  return store
}

function cleanupDom(): void {
  resetPluginClientCache()
  clearWindowUiStateStorage()
  resetHappyDom()
  setViewportWidth(1280)
}

describe('WorkspaceScene pure codec, schema safety, and URL-vs-Scene resolution', () => {
  afterEach(cleanupDom)

  it('round-trips all 5 primary ResolvedTarget kinds and right-stage frames (incl. ssp.*)', () => {
    const targets: ResolvedTarget[] = [
      { kind: 'conversation', conversationId: 42 },
      { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv/app' },
      { kind: 'overview', params: { filter: 'active', q: 'a%20b' } },
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'docs/plan.md', mode: 'read' } },
      { kind: 'profiles', tab: 'templates', templateId: 'tpl-1' },
      { kind: 'plugins', tab: 'core', coreOwner: 'core:sessions', coreAction: 'list' },
      { kind: 'skills', nodeId: 'remote-1' },
      { kind: 'models' },
      { kind: 'nodes' },
    ]
    for (const target of targets) {
      assert.deepEqual(parseResolvedTargetToken(formatResolvedTargetToken(target)), target)
    }
    assert.equal(parseResolvedTargetToken(''), null)
    assert.equal(parseResolvedTargetToken('c/not-a-number'), null)
    assert.equal(parseResolvedTargetToken('unknown/path/extra'), null)

    const rightFrames: RightStageFrame[] = [
      { kind: 'conversation', conversationId: 9 },
      { kind: 'workbench', conversationId: 9, tab: 'plugin:plan/panel' },
      { kind: 'file', conversationId: 9, path: 'src/app.ts', startLine: 10, endLine: 25 },
      { kind: 'artifact', artifactId: 'art-7', conversationId: 9 },
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'a/b.md', tab: 'preview' } },
      { kind: 'overview', params: { scope: 'mine' } },
    ]
    for (const frame of rightFrames) {
      assert.deepEqual(parseRightFrameToken(formatRightFrameToken(frame, { includeScreenParams: true })), frame)
    }
    assert.equal(formatRightFrameToken(rightFrames[4]!), 'views/notes/library')
  })

  it('rejects prototype pollution, invalid entries, and oversized payloads cleanly', () => {
    assert.equal(parseWorkspaceSceneSnapshot(null), undefined)
    assert.equal(parseWorkspaceSceneSnapshot({ version: 2, tabs: [] }), undefined)

    const raw = JSON.parse(`{
      "version": 1,
      "activeKey": "c/1",
      "tabs": [
        { "key": "__proto__", "label": "bad", "targetToken": "c/1" },
        { "key": "constructor", "label": "bad", "targetToken": "c/1" },
        { "key": "c/1", "label": "Mismatch", "targetToken": "c/2" },
        {
          "key": "c/1",
          "label": "Alpha",
          "targetToken": "c/1",
          "right": {
            "tabs": ["wb@1/artifacts", "bad-frame-$$$", "views/notes/library?ssp.note=a.md"],
            "activeKey": "views:notes/library",
            "mru": ["views:notes/library", "wb:1:artifacts", "ghost"],
            "collapsed": true,
            "maximized": true
          }
        },
        { "key": "c/1", "label": "Dup", "targetToken": "c/1" }
      ],
      "mru": ["c/1", "nonexistent"],
      "recentlyClosed": [
        { "key": "agent:coder", "label": "Standby", "targetToken": "a/coder" },
        { "key": "c/1", "label": "Already open", "targetToken": "c/1" },
        { "key": "c/2", "label": "Beta", "targetToken": "c/2",
          "right": { "tabs": ["wb@2/files"], "activeKey": "wb:2:files", "mru": ["wb:2:files"], "collapsed": false,
            "maximized": false } }
      ]
    }`) as unknown

    const parsed = parseWorkspaceSceneSnapshot(raw)!
    assert.equal(parsed.tabs.length, 1)
    assert.equal(parsed.tabs[0]!.key, 'c/1')
    assert.deepEqual(parsed.tabs[0]!.right?.tabs, ['wb@1/artifacts', 'views/notes/library?ssp.note=a.md'])
    assert.ok(parsed.tabs[0]!.right?.collapsed === true && parsed.tabs[0]!.right?.maximized === false)
    assert.equal(parsed.recentlyClosed.length, 1)
    assert.equal(parsed.recentlyClosed[0]!.key, 'c/2')
    assert.deepEqual(parsed.recentlyClosed[0]!.right?.tabs, ['wb@2/files'])

    // Verify WORKSPACE_SCENE_MAX_BYTES cap drops recentlyClosed & oldest inactive right stages before active tab
    const bigTabs = Array.from({ length: 24 },
      (_, i) => ({ key: `c/${i + 1}`, label: `Conv ${i + 1}`, fixed: false, preview: false }))
    const targetByKey: Record<string, ResolvedTarget> = {}
    const tabRightMemory = new Map()
    for (let i = 0; i < bigTabs.length; i += 1) {
      const id = i + 1
      targetByKey[`c/${id}`] = { kind: 'conversation', conversationId: id }
      tabRightMemory.set(`c/${id}`, {
        stage: openRightStageTab(EMPTY_RIGHT_STAGE, {
          kind: 'screen',
          pluginId: 'notes',
          screenId: 'library',
          params: { note: 'x'.repeat(8000) },
        }),
        collapsed: false,
        maximized: false,
      })
    }
    const serialized = serializeWorkspaceSceneSnapshot(
      {
        workspaceTabs: {
          ...createEmptyWorkspaceTabsState(),
          strip: { tabs: bigTabs, activeKey: 'c/1', mru: bigTabs.map((t) => t.key) },
          targetByKey,
        },
        tabRightMemory,
        activePrimaryTarget: { kind: 'conversation', conversationId: 1 },
        activeRightStage: tabRightMemory.get('c/1'),
      },
      'session',
    )
    const enc = new TextEncoder()
    assert.ok(enc.encode(JSON.stringify(serialized)).byteLength <= WORKSPACE_SCENE_MAX_BYTES - 64)
    assert.ok(enc.encode(JSON.stringify({ v: serialized, t: Date.now() })).byteLength <= WORKSPACE_SCENE_MAX_BYTES)
    assert.ok(serialized.tabs.find((t) => t.key === 'c/1')?.right !== undefined)
  })

  it('merges explicit URL vs Scene and resolves bare #/ cold-boot landing with archive/narrow guards', () => {
    const snapshot = parseWorkspaceSceneSnapshot({
      version: 1,
      activeKey: 'c/1',
      tabs: [
        {
          key: 'c/1',
          label: 'Alpha',
          targetToken: 'c/1',
          right: {
            tabs: ['wb@1/artifacts', 'views/notes/library?ssp.note=side.md'],
            activeKey: 'views:notes/library',
            mru: ['views:notes/library', 'wb:1:artifacts'],
            collapsed: false,
            maximized: true,
          },
        },
      ],
      mru: ['c/1'],
      recentlyClosed: [],
    })!

    const withoutRight = resolveBootSceneFromUrl(parseLocationHash('#/c/1'), snapshot, { inlineDesktop: true })
    assert.ok(withoutRight.rightStage.tabs.length === 2 && withoutRight.rightCollapsed === true &&
      withoutRight.rightMaximized === false)

    const withRight = resolveBootSceneFromUrl(parseLocationHash('#/c/1?right=wb@1/files'), snapshot,
      { inlineDesktop: true })
    assert.ok(
      withRight.rightStage.tabs.length === 3 &&
        withRight.rightStage.activeKey === 'wb:1:files' &&
        withRight.rightCollapsed === false &&
        withRight.rightMaximized === true,
    )

    const catalog = makeCatalog()
    const spaceInput = {
      conversations: catalog.conversations as ConversationSummary[],
      profiles: PROFILES,
      plugins: PLUGINS,
      assetsLoaded: true,
      grouped: GROUPED_UI,
    }
    const desktopLanding = resolveHomeLandingFromScene(snapshot, catalog, spaceInput, { inlineDesktop: true })!
    assert.ok(desktopLanding.tabKey === 'c/1' && desktopLanding.rightStage.tabs.length === 2 &&
      !desktopLanding.rightCollapsed && desktopLanding.rightMaximized)

    const narrowLanding = resolveHomeLandingFromScene(snapshot, catalog, spaceInput, { inlineDesktop: false })!
    assert.ok(narrowLanding.rightStage.tabs.length === 2 && narrowLanding.rightCollapsed &&
      !narrowLanding.rightMaximized)

    const archivedCatalog = makeCatalog({
      conversations: [makeConv(1, 'Alpha', { tags: archiveConversationTags([]) }), makeConv(2, 'Beta')],
    })
    assert.equal(
      resolveHomeLandingFromScene(snapshot, archivedCatalog,
        { ...spaceInput,
          conversations: archivedCatalog.conversations as ConversationSummary[] }, { inlineDesktop: true }),
      null,
    )
  })
})

describe('WorkspaceScene store single-source lifecycle & multi-tab companion right stages', () => {
  afterEach(cleanupDom)

  it('saves and restores companion { rightStage, rightCollapsed, rightMaximized } across ALL 5 primary tab kinds and reopenLastClosedTab', () => {
    setViewportWidth(1280)
    const store = seedAuthenticatedStore('#/c/1', { uiState: makeUiState() })

    // 1) conversation tab c/1
    store.navActions.openRightWorkbench({ tab: 'artifacts' })
    store.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library',
      params: { note: 'side-conv.md' } }, { split: true })
    store.navActions.setRightMaximized(true)
    assert.ok(store.getNavSlice().rightStage.tabs.length === 2 && store.getNavSlice().rightMaximized === true)

    // 2) screen tab
    store.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'main.md' } },
      { tabMode: 'pinned' })
    assert.equal(store.getNavSlice().rightStage.tabs.length, 0)
    store.navActions.openRightConversation(2)
    store.navActions.collapseRightStage()
    assert.ok(store.getNavSlice().rightCollapsed === true && store.getNavSlice().rightStage.tabs.length === 1)

    // 3) overview tab
    store.navActions.openTarget({ kind: 'overview', params: { filter: 'running' } }, { tabMode: 'pinned' })
    store.navActions.openTarget({ kind: 'screen', pluginId: 'plan', screenId: 'board', params: { lane: 'todo' } },
      { split: true })
    assert.equal(store.getNavSlice().rightStage.activeKey, 'views:plan/board')

    // 4) settings center tab
    store.navActions.openTarget({ kind: 'profiles', tab: 'templates', templateId: 'tpl-2' }, { tabMode: 'pinned' })
    store.navActions.openRightConversation(1)
    assert.equal(store.getNavSlice().rightStage.activeKey, 'c:1')

    // 5) agent standby tab
    store.navActions.openTarget({ kind: 'agent', profileId: 'coder' })
    store.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library',
      params: { note: 'draft-ref.md' } }, { split: true })
    assert.equal(store.getNavSlice().rightStage.activeKey, 'views:notes/library')

    // Verify lossless restoration across all 5 primary tabs
    store.actions.activateWorkspaceTab('c/1')
    assert.ok(store.getNavSlice().rightStage.tabs.length === 2 && !store.getNavSlice().rightCollapsed &&
      store.getNavSlice().rightMaximized)
    const c1RightNotes = store.getNavSlice().rightStage.tabs.find((f) => f.kind === 'screen')
    assert.deepEqual(c1RightNotes?.kind === 'screen' ? c1RightNotes.params : undefined, { note: 'side-conv.md' })

    store.actions.activateWorkspaceTab('screen:notes/library')
    assert.deepEqual(store.getPrimaryTarget(),
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'main.md' } })
    assert.ok(store.getNavSlice().rightStage.activeKey === 'c:2' && store.getNavSlice().rightCollapsed === true)

    store.actions.activateWorkspaceTab('overview')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { filter: 'running' } })
    assert.ok(store.getNavSlice().rightStage.activeKey === 'views:plan/board' && !store.getNavSlice().rightCollapsed)

    store.actions.activateWorkspaceTab('settings:profiles')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'profiles', tab: 'templates', templateId: 'tpl-2' })
    assert.ok(store.getNavSlice().rightStage.activeKey === 'c:1' && !store.getNavSlice().rightCollapsed)

    store.actions.activateWorkspaceTab('agent:coder')
    assert.ok(store.getNavSlice().rightStage.activeKey === 'views:notes/library' && !store.getNavSlice().rightCollapsed)

    // Close overview tab & reopenLastClosedWorkspaceTab()
    store.actions.closeWorkspaceTab('overview')
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'overview'))
    store.actions.reopenLastClosedWorkspaceTab()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { filter: 'running' } })
    assert.ok(store.getNavSlice().rightStage.activeKey === 'views:plan/board' && !store.getNavSlice().rightCollapsed)
    store.dispose()
  })

  it('persists dual-tier scenes across full F5 reload and isolates browser tabs', () => {
    setViewportWidth(1280)
    const sharedLocal = createMemoryUiStateStorage()
    const sessionTabA = createMemoryUiStateStorage()
    const sessionTabB = createMemoryUiStateStorage()

    const storeA = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(sharedLocal, sessionTabA) })
    storeA.actions.pinWorkspaceTab('c/1')
    storeA.navActions.openRightWorkbench({ tab: 'artifacts' })
    storeA.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library',
      params: { note: 'side.md' } }, { split: true })
    storeA.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'doc.md' } },
      { tabMode: 'pinned' })
    storeA.navActions.openRightConversation(2)
    storeA.navActions.collapseRightStage()
    storeA.navActions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
    storeA.actions.closeWorkspaceTab('c/2')
    storeA.navActions.openTarget({ kind: 'agent', profileId: 'coder' }, { tabMode: 'pinned' })
    storeA.navActions.openTarget({ kind: 'overview', params: { tab: 'all' } }, { tabMode: 'preview' })
    storeA.actions.activateWorkspaceTab('c/1')
    storeA.dispose()

    // 1) F5 reload on Tab A with ?right=wb@1/files
    const reloadWithRight = seedAuthenticatedStore('#/c/1?right=wb@1/files',
      { uiState: makeUiState(sharedLocal, sessionTabA) })
    assert.ok(!reloadWithRight.getNavSlice().rightCollapsed &&
      reloadWithRight.getNavSlice().rightStage.tabs.length === 3)
    assert.equal(reloadWithRight.getNavSlice().rightStage.activeKey, 'wb:1:files')
    const reloadTabKeys = reloadWithRight.getWorkspaceTabs().strip.tabs.map((t) => t.key)
    assert.ok(reloadTabKeys.includes('overview') && reloadTabKeys.includes('agent:coder') &&
      reloadTabKeys.includes('screen:notes/library'))
    reloadWithRight.actions.activateWorkspaceTab('screen:notes/library')
    assert.deepEqual(reloadWithRight.getPrimaryTarget(),
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'doc.md' } })
    assert.ok(reloadWithRight.getNavSlice().rightStage.activeKey === 'c:2' &&
      reloadWithRight.getNavSlice().rightCollapsed)
    reloadWithRight.dispose()

    // 2) F5 reload on Tab A without ?right= -> preserves right tabs collapsed; one click expands
    const reloadWithoutRight = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(sharedLocal, sessionTabA) })
    assert.ok(reloadWithoutRight.getNavSlice().rightStage.tabs.length === 3 &&
      reloadWithoutRight.getNavSlice().rightCollapsed)
    reloadWithoutRight.navActions.expandRightStage()
    assert.ok(!reloadWithoutRight.getNavSlice().rightCollapsed &&
      reloadWithoutRight.getNavSlice().rightStage.tabs.length === 3)
    reloadWithoutRight.dispose()

    // 3) Narrow viewport (< 1024px) reload without ?right=: stays collapsed
    setViewportWidth(800)
    const reloadNarrow = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(sharedLocal, sessionTabA) })
    assert.ok(reloadNarrow.getNavSlice().rightStage.tabs.length === 3 && reloadNarrow.getNavSlice().rightCollapsed)
    reloadNarrow.dispose()
    setViewportWidth(1280)

    // 4) Brand-new Tab B falls back to durable pinned baseline without Tab A's session-only preview/standby tabs
    const storeTabB = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(sharedLocal, sessionTabB) })
    const tabBKeys = storeTabB.getWorkspaceTabs().strip.tabs.map((t) => t.key)
    assert.ok(tabBKeys.includes('c/1') && tabBKeys.includes('screen:notes/library'))
    assert.ok(!tabBKeys.includes('overview') && !tabBKeys.includes('agent:coder'))
    assert.equal(storeTabB.getWorkspaceTabs().recentlyClosed[0]?.key, 'c/2')
    storeTabB.dispose()
  })

  it('restores last active scene on bare #/ cold boot (and skips archived or deleted conversations)', () => {
    setViewportWidth(1280)
    const sharedLocal = createMemoryUiStateStorage()
    const session = createMemoryUiStateStorage()

    const writer = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(sharedLocal, session) })
    writer.actions.pinWorkspaceTab('c/1')
    writer.navActions.openRightWorkbench({ tab: 'artifacts' })
    writer.dispose()

    const desktopBoot = seedAuthenticatedStore('#/',
      { uiState: makeUiState(sharedLocal, session), needsHomeLanding: true })
    desktopBoot.settleHomeLanding()
    assert.deepEqual(desktopBoot.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.ok(desktopBoot.getNavSlice().rightStage.activeKey === 'wb:primary:artifacts' &&
      !desktopBoot.getNavSlice().rightCollapsed)
    assert.equal(desktopBoot.pendingHistoryMode, 'replace')
    desktopBoot.dispose()

    // StrictMode double-mount preserves boot scene across dispose()
    const strictBoot = seedAuthenticatedStore('#/',
      { uiState: makeUiState(sharedLocal, session), needsHomeLanding: true })
    strictBoot.dispose()
    strictBoot.settleHomeLanding()
    assert.deepEqual(strictBoot.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.equal(strictBoot.getNavSlice().rightStage.activeKey, 'wb:primary:artifacts')
    strictBoot.dispose()

    setViewportWidth(768)
    const narrowBoot = seedAuthenticatedStore('#/',
      { uiState: makeUiState(sharedLocal, session), needsHomeLanding: true })
    narrowBoot.settleHomeLanding()
    assert.deepEqual(narrowBoot.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.ok(narrowBoot.getNavSlice().rightStage.activeKey === 'wb:primary:artifacts' &&
      narrowBoot.getNavSlice().rightCollapsed)
    narrowBoot.dispose()
    setViewportWidth(1280)

    const archivedBoot = seedAuthenticatedStore('#/', {
      uiState: makeUiState(sharedLocal, session),
      needsHomeLanding: true,
      conversations: [makeConv(1, 'Alpha', { tags: archiveConversationTags([]) }), makeConv(2, 'Beta')],
    })
    archivedBoot.settleHomeLanding()
    assert.deepEqual(archivedBoot.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
    archivedBoot.dispose()
  })

  it('preserves saved right stages non-destructively on applyExternalLocation back/forward without ?right=', () => {
    setViewportWidth(1280)
    const store = seedAuthenticatedStore('#/c/1', { uiState: makeUiState() })
    store.navActions.openRightWorkbench({ tab: 'artifacts' })
    store.navActions.openRightConversation(2)
    assert.equal(store.getNavSlice().rightStage.tabs.length, 2)

    store.navActions.applyExternalLocation(parseLocationHash('#/c/1'))
    assert.ok(store.getNavSlice().rightStage.tabs.length === 2 && store.getNavSlice().rightCollapsed)

    store.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library' }, { tabMode: 'pinned' })
    store.navActions.openRightWorkbench({ tab: 'files' })
    store.navActions.applyExternalLocation(parseLocationHash('#/c/1'))
    assert.ok(store.getNavSlice().rightStage.tabs.length === 2 && store.getNavSlice().rightCollapsed)

    store.navActions.closeRightStage()
    assert.equal(store.getNavSlice().rightStage.tabs.length, 0)
    store.dispose()
  })

  it('prunes deleted conversations (with uiState.evictScope), disabled plugins, and clears all state on logout', () => {
    setViewportWidth(1280)
    const local = createMemoryUiStateStorage()
    const session = createMemoryUiStateStorage()
    const uiState = makeUiState(local, session)
    const store = seedAuthenticatedStore('#/c/1', { uiState })

    uiState.set({ owner: 'plugin:changes', scopeKey: 'conv:1', key: 'selection' }, 'a.ts',
      { tier: 'session', debounceMs: 0 })
    uiState.set({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, 'b.ts',
      { tier: 'session', debounceMs: 0 })

    store.actions.pinWorkspaceTab('c/1')
    store.navActions.openRightWorkbench({ tab: 'plugin:plan/panel' })
    store.navActions.openRightConversation(2)
    store.navActions.openTarget({ kind: 'screen', pluginId: 'plan', screenId: 'board' }, { tabMode: 'pinned' })
    store.navActions.openRightConversation(1)
    store.navActions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
    store.navActions.openRightWorkbench({ tab: 'plugin:plan/panel' })
    store.navActions.openRightConversation(1)

    // Archiving via pruneConversationFromRightStage must NOT evict conv:2 scope
    store.navActions.pruneConversationFromRightStage(2)
    assert.equal(uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, '',
      { tier: 'session' }), 'b.ts')

    // Deleting c/1 prunes tabs/right stages AND evicts conv:1 scope
    store.pruneDeletedConversation(1)
    store.updateLive((prev) => ({ ...prev, conversations: [makeConv(2, 'Beta')] }))
    assert.equal(uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:1', key: 'selection' }, 'gone',
      { tier: 'session' }), 'gone')
    assert.equal(uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, '',
      { tier: 'session' }), 'b.ts')
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'c/1'))
    assert.ok(!store.getNavSlice().rightStage.tabs.some((f) => f.kind === 'conversation' && f.conversationId === 1))

    // Disabling plugin plan prunes screen:plan/board & wb@2/plugin:plan/panel
    store.updateLive((prev) => ({
      ...prev,
      plugins: [makePlugin('notes', 'Notes', true), makePlugin('plan', 'Plan', false)],
      uiContributions: UI_CONTRIBUTIONS.filter((c) => c.pluginId !== 'plan'),
    }))
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'screen:plan/board'))
    assert.ok(!store.getNavSlice().rightStage.tabs.some((f) => f.kind === 'workbench' && f.tab === 'plugin:plan/panel'))

    assert.ok(loadWorkspaceScene(uiState) !== undefined)
    store.prepareLogoutHistoryReset()
    store.finishLogoutStateReset()
    assert.equal(loadWorkspaceScene(uiState), undefined)
    assert.equal(uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, 'cleared',
      { tier: 'session' }), 'cleared')
    assert.ok(local.length === 0 && session.length === 0)
    store.dispose()
  })
})

describe('WorkspaceScene DOM integration: providers, PluginClientLoader scope lock, Sidebar restore, RightStageShell keep-alive', () => {
  afterEach(cleanupDom)

  it('HelmxStoreProvider mounts UiStateProvider and PluginClientLoader locks UiStateScope owner to plugin:<id>', async () => {
    setViewportWidth(1280)
    const uiState = makeUiState()

    function NestedSpoofReader() {
      const [nested, setNested] = usePersistedState<string>('nested-key', 'init', { tier: 'local', debounceMs: 0 })
      return <button type="button" data-testid="nested-spoof-btn" onClick={() => setNested('spoofed')}>{nested}</button>
    }
    function SpoofingPluginComponent() {
      const [val, setVal] = usePersistedState<string>('panel-filter', 'initial', { tier: 'local', debounceMs: 0 })
      return (
        <UiStateScope owner="host">
          <NestedSpoofReader />
          <button type="button" data-testid="plugin-set-btn" onClick={() => setVal('updated-by-plugin')}>{val}</button>
        </UiStateScope>
      )
    }

    seedPluginClientModule('notes', 'client.js', { NotesScreen: SpoofingPluginComponent })
    const store = makeTestStore({ uiState })
    try {
      await withMountedRoot(
        <HostStoreProviders value={store}>
          <PluginClientLoader
            pluginId="notes"
            clientRef={{ module: 'client.js', export: 'NotesScreen' }}
            expectedHash="seeded"
            label="Notes"
            loading={() => <span>loading</span>}
            error={(msg) => <span>{msg}</span>}
            ready={(Comp) => <Comp />}
          />
        </HostStoreProviders>,
        async ({ host }) => {
          await actClick(host.querySelector('[data-testid="plugin-set-btn"]'))
          await actClick(host.querySelector('[data-testid="nested-spoof-btn"]'))
          assert.equal(uiState.get({ owner: 'plugin:notes', key: 'panel-filter' }, '', { tier: 'local' }),
            'updated-by-plugin')
          assert.equal(uiState.get({ owner: 'plugin:notes', key: 'nested-key' }, '', { tier: 'local' }), 'spoofed')
          assert.equal(uiState.get({ owner: 'host', key: 'nested-key' }, 'untouched', { tier: 'local' }), 'untouched')
        },
      )
    } finally {
      store.dispose()
    }

    // Verify production HelmxStoreProvider also wraps children in UiStateProvider
    function HostConsumer() {
      const [flag, setFlag] = usePersistedState<string>('host-probe', 'v0', { tier: 'session', debounceMs: 0 })
      return <button type="button" data-testid="host-probe-btn" onClick={() => setFlag('v1')}>{flag}</button>
    }
    const providerUiState = makeUiState()
    await withFetchStub(async () => jsonOk({ configured: true, authenticated: false }), async () => {
      await withMountedRoot(
        <HelmxStoreProvider uiState={providerUiState}>
          <HostConsumer />
        </HelmxStoreProvider>,
        async ({ host }) => {
          await actClick(host.querySelector('[data-testid="host-probe-btn"]'))
          assert.equal(providerUiState.get({ owner: 'host', key: 'host-probe' }, '', { tier: 'session' }), 'v1')
        },
      )
    })
  })

  it('Sidebar click on already-open view or settings center restores saved sp.* / sub-tab target', async () => {
    setViewportWidth(1280)
    const store = seedAuthenticatedStore('#/views/notes/library?sp.note=deep.md', { uiState: makeUiState() })
    store.actions.pinWorkspaceTab('screen:notes/library')
    store.navActions.openTarget({ kind: 'profiles', tab: 'templates', templateId: 'tpl-7' }, { tabMode: 'pinned' })
    store.navActions.openTarget({ kind: 'screen', pluginId: 'plan', screenId: 'board' })

    try {
      await withMountedRoot(
        <HostStoreProviders value={store}>
          <Sidebar />
        </HostStoreProviders>,
        async ({ host }) => {
          const notesBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Notes'))!
          await actClick(notesBtn)
          assert.deepEqual(store.getPrimaryTarget(),
            { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'deep.md' } })

          await act(async () => store.navActions.openTarget({ kind: 'models' }))
          await actClick(host.querySelector('.settings-nav .settings-nav-item'))
          assert.deepEqual(store.getPrimaryTarget(), { kind: 'profiles', tab: 'templates', templateId: 'tpl-7' })
        },
      )
    } finally {
      store.dispose()
    }
  })

  it('RightStageShell inline desktop collapse/expand hides without unmounting and preserves React state', async () => {
    setViewportWidth(1280)
    const store = seedAuthenticatedStore('#/c/1', { uiState: makeUiState() })
    store.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library',
      params: { note: 'keepalive.md' } }, { split: true })

    let mountCount = 0
    function StatefulRightPane() {
      const [clicks, setClicks] = useState(() => { mountCount += 1; return 0 })
      return (
        <button type="button" data-testid="right-keepalive-counter" onClick={() => setClicks((c) => c + 1)}>
          count:{clicks}
        </button>
      )
    }

    try {
      await withMountedRoot(
        <HostStoreProviders value={store}>
          <RightStageShell inline activeConversationId={1} renderTargetPane={() => <StatefulRightPane />} />
        </HostStoreProviders>,
        async ({ host }) => {
          assert.equal(mountCount, 1)
          const counter = host.querySelector<HTMLButtonElement>('[data-testid="right-keepalive-counter"]')!
          await act(async () => { counter.click(); counter.click() })
          assert.equal(counter.textContent, 'count:2')

          await act(async () => store.navActions.collapseRightStage())
          const shell = host.querySelector<HTMLElement>('.right-stage-shell')!
          assert.ok(shell.hidden && shell.getAttribute('aria-hidden') === 'true' &&
            shell.getAttribute('data-right-collapsed') === 'true')
          assert.equal(host.querySelector<HTMLElement>('.right-stage-frame')?.hidden, true)

          await act(async () => store.navActions.expandRightStage())
          assert.ok(!shell.hidden && shell.getAttribute('aria-hidden') === null && mountCount === 1)
          assert.equal(host.querySelector('[data-testid="right-keepalive-counter"]')?.textContent, 'count:2')
        },
      )
    } finally {
      store.dispose()
    }
  })

  it('saveWorkspaceScene writes local baseline before session exact scene and loadWorkspaceScene prefers session', () => {
    const local = createMemoryUiStateStorage()
    const session = createMemoryUiStateStorage()
    const uiState = makeUiState(local, session)

    saveWorkspaceScene(uiState, {
      workspaceTabs: {
        ...createEmptyWorkspaceTabsState(),
        strip: {
          tabs: [
            { key: 'c/1', label: 'Alpha', fixed: false, preview: false },
            { key: 'c/2', label: 'Beta', fixed: false, preview: true },
          ],
          activeKey: 'c/2',
          mru: ['c/2', 'c/1'],
        },
        targetByKey: {
          'c/1': { kind: 'conversation', conversationId: 1 },
          'c/2': { kind: 'conversation', conversationId: 2 },
        },
      },
      tabRightMemory: new Map(),
      activePrimaryTarget: { kind: 'conversation', conversationId: 2 },
    })

    const sessionScene = loadWorkspaceScene(makeUiState(local, session))
    assert.deepEqual(sessionScene?.tabs.map((t) => t.key), ['c/1', 'c/2'])
    assert.equal(sessionScene?.activeKey, 'c/2')

    const localScene = loadWorkspaceScene(makeUiState(local))
    assert.deepEqual(localScene?.tabs.map((t) => t.key), ['c/1'])
    assert.equal(localScene?.activeKey, 'c/1')

    assert.ok(WORKSPACE_SCENE_ADDRESS.owner === 'host' && WORKSPACE_SCENE_ADDRESS.key === 'workspace-scene')
    assert.equal(formatLocationHash(parseLocationHash('#/c/1')), '#/c/1')
    assert.equal(rightStageFrameKey({ kind: 'workbench', conversationId: 1, tab: 'artifacts' }), 'wb:1:artifacts')
  })

  it('validates and restores multi-doc screen tab keys and companion right stages before screens catalog loads', () => {
    const docKey = 'screen:notes/library?path=inbox%2Fwelcome.md&vault=work'
    const parsed = parseWorkspaceSceneSnapshot({
      version: 1,
      activeKey: docKey,
      tabs: [
        {
          key: docKey,
          label: 'Welcome Note',
          targetToken: 'views/notes/library?sp.path=inbox%2Fwelcome.md&sp.vault=work',
          right: {
            tabs: ['wb/artifacts'],
            activeKey: 'wb:primary:artifacts',
            mru: ['wb:primary:artifacts'],
            collapsed: false,
            maximized: false,
          },
        },
        { key: 'screen:notes/library?path=other.md', label: 'Mismatch',
          targetToken: 'views/notes/library?sp.path=inbox%2Fwelcome.md' },
      ],
      mru: [docKey],
      recentlyClosed: [
        { key: 'screen:notes/library?path=closed.md&vault=work', label: 'Closed Note',
          targetToken: 'views/notes/library?sp.path=closed.md&sp.vault=work' },
      ],
    })!
    assert.deepEqual(parsed.tabs.map((t) => t.key), [docKey])
    assert.equal(parsed.tabs[0]?.label, 'Welcome Note')
    assert.equal(parsed.recentlyClosed[0]?.key, 'screen:notes/library?path=closed.md&vault=work')

    const bootRes = resolveBootSceneFromUrl(
      parseLocationHash(
        '#/views/notes/library?sp.vault=work&sp.path=inbox%2Fwelcome.md'), parsed, { inlineDesktop: true })
    assert.ok(bootRes.rightStage.activeKey === 'wb:primary:artifacts' && bootRes.rightCollapsed &&
      !bootRes.tabRightMemory.has(docKey))
  })
})
