import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import React, { act, useState } from 'react'
import type { ConversationSummary, PluginSummary, PluginUiContribution, Profile } from '@helmx/protocol/browser'
import { UiStateScope, UiStateStore, usePersistedState, type UiStateStorageLike } from '@helmx/ui'
import { archiveConversationTags } from '../src/conversation/archive-model.js'
import { HelmxExternalStore, type AuthSlice, type CatalogSlice } from '../src/lib/helmx-store.js'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { emptyLiveState } from '../src/lib/live-state.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import {
  EMPTY_RIGHT_STAGE, openRightStageTab, rightStageFrameKey, type RightStageFrame,
} from '../src/lib/right-stage-model.js'
import { groupUiContributions, type ResolvedTarget } from '../src/lib/types.js'
import {
  formatLocationHash, formatResolvedTargetToken, formatRightFrameToken,
  parseLocationHash, parseResolvedTargetToken, parseRightFrameToken,
} from '../src/lib/url-hash-model.js'
import {
  loadWorkspaceScene, parseWorkspaceSceneSnapshot, resolveBootSceneFromUrl, resolveHomeLandingFromScene,
  saveWorkspaceScene, serializeWorkspaceSceneSnapshot, WORKSPACE_SCENE_ADDRESS, WORKSPACE_SCENE_MAX_BYTES,
} from '../src/lib/workspace-scene-model.js'
import { createEmptyWorkspaceTabsState, type WorkspaceTabsCatalog } from '../src/shell/workspace-tabs-model.js'
import { Sidebar } from '../src/shell/Sidebar.js'
import { RightStageShell } from '../src/conversation/RightStageShell.js'
import { PluginClientLoader } from '../src/ui/PluginClientLoader.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { actClick, ensureHappyDom, mockMatchMedia, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin as makeBasePlugin, makeTestStore } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { clearWindowUiStateStorage, createMemoryUiStateStorage } from './helpers/store.js'

ensureHappyDom()

const PROFILES: Profile[] = [{ id: 'coder', name: 'Coder' } as Profile, { id: 'assistant', name: 'Assistant' } as Profile]
const makePlugin = (id: string, name: string, enabled = true): PluginSummary =>
  ({ ...makeBasePlugin({ id, name, enabled }), state: enabled ? 'active' : 'disabled' }) as unknown as PluginSummary
const PLUGINS: PluginSummary[] = [makePlugin('notes', 'Notes'), makePlugin('plan', 'Plan')]
const UI_CONTRIBUTIONS = [
  { pluginId: 'notes', surface: 'sidebar.item', spec: { id: 'notes-nav', label: 'Notes', icon: 'book-open', target: 'screen:notes/library' } },
  { pluginId: 'plan', surface: 'sidebar.item', spec: { id: 'plan-nav', label: 'Plans', icon: 'list-checks', target: 'screen:plan/board' } },
  { pluginId: 'notes', surface: 'screen', spec: { id: 'library', label: 'Notes Library', client: { module: 'client.js', export: 'NotesScreen' } } },
  { pluginId: 'plan', surface: 'screen', spec: { id: 'board', label: 'Plan Board', client: { module: 'client.js', export: 'PlanBoard' } } },
  { pluginId: 'plan', surface: 'workbench.panel', spec: { id: 'panel', label: 'Plan', client: { module: 'client.js', export: 'PlanPanel' } } },
] as unknown as PluginUiContribution[]
const GROUPED_UI = groupUiContributions(UI_CONTRIBUTIONS)
const makeConv = (id: number, title: string, extra?: Partial<ConversationSummary>): ConversationSummary =>
  makeConversation({ id, title, profileId: 'coder', createdAt: id * 1000, updatedAt: id * 1000, ...extra })
const makeUiState = (
  localStorage: UiStateStorageLike = createMemoryUiStateStorage(),
  sessionStorage: UiStateStorageLike = createMemoryUiStateStorage(),
): UiStateStore => new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
const makeCatalog = (overrides?: Partial<WorkspaceTabsCatalog>): WorkspaceTabsCatalog => ({
  conversations: [makeConv(1, 'Alpha'), makeConv(2, 'Beta')],
  conversationsLoaded: true, plugins: PLUGINS, pluginsLoaded: true,
  groupedUi: GROUPED_UI, profiles: PROFILES, locale: 'en', t: createWebTranslator('en'), ...overrides,
})

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
  mockMatchMedia((query) => {
    const min = /\(min-width:\s*(\d+)px\)/.exec(query)
    const max = /\(max-width:\s*(\d+)px\)/.exec(query)
    return min ? width >= Number(min[1]) : max ? width <= Number(max[1]) : false
  })
}

function seedAuthenticatedStore(
  hash: string,
  options: {
    uiState: UiStateStore; needsHomeLanding?: boolean
    conversations?: ConversationSummary[]; plugins?: PluginSummary[]; uiContributions?: PluginUiContribution[]
  },
): HelmxExternalStore {
  const store = new HelmxExternalStore(parseLocationHash(hash), {
    uiState: options.uiState, needsHomeLanding: options.needsHomeLanding ?? false,
  })
  const internal = store as unknown as {
    patchAuth(p: Partial<AuthSlice>): void; patchCatalog(p: Partial<CatalogSlice>): void
  }
  store.runInBatch(() => {
    internal.patchAuth({ authReady: true, authConfigured: true, authenticated: true, sseConnected: true, kernelBootId: 'boot-1' })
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
  resetPluginClientCache(); clearWindowUiStateStorage(); resetHappyDom(); setViewportWidth(1280)
}

describe('WorkspaceScene pure codec, schema safety, and URL-vs-Scene resolution', () => {
  afterEach(cleanupDom)

  it('round-trips all ResolvedTarget & RightStageFrame tokens (incl. ssp.*)', () => {
    const targets: ResolvedTarget[] = [
      { kind: 'conversation', conversationId: 42 },
      { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv/app' },
      { kind: 'overview', params: { filter: 'active', q: 'a%20b' } },
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'docs/plan.md', mode: 'read' } },
      { kind: 'profiles', tab: 'templates', templateId: 'tpl-1' },
      { kind: 'plugins', tab: 'core', coreOwner: 'core:sessions', coreAction: 'list' },
      { kind: 'skills', nodeId: 'remote-1' }, { kind: 'models' }, { kind: 'nodes' },
    ]
    for (const target of targets) assert.deepEqual(parseResolvedTargetToken(formatResolvedTargetToken(target)), target)
    for (const bad of ['', 'c/not-a-number', 'unknown/path/extra']) assert.equal(parseResolvedTargetToken(bad), null)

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

  it('rejects prototype pollution, invalid/duplicate entries, oversized payloads, and mismatched multi-doc keys', () => {
    assert.equal(parseWorkspaceSceneSnapshot(null), undefined)
    assert.equal(parseWorkspaceSceneSnapshot({ version: 2, tabs: [] }), undefined)

    const raw = JSON.parse(`{
      "version": 1, "activeKey": "c/1",
      "tabs": [
        { "key": "__proto__", "label": "bad", "targetToken": "c/1" },
        { "key": "constructor", "label": "bad", "targetToken": "c/1" },
        { "key": "c/1", "label": "Mismatch", "targetToken": "c/2" },
        { "key": "c/1", "label": "Alpha", "targetToken": "c/1",
          "right": { "tabs": ["wb@1/artifacts", "bad-frame-$$$", "views/notes/library?ssp.note=a.md"],
            "activeKey": "views:notes/library", "mru": ["views:notes/library", "wb:1:artifacts", "ghost"],
            "collapsed": true, "maximized": true } },
        { "key": "c/1", "label": "Dup", "targetToken": "c/1" }
      ],
      "mru": ["c/1", "nonexistent"],
      "recentlyClosed": [
        { "key": "agent:coder", "label": "Standby", "targetToken": "a/coder" },
        { "key": "c/1", "label": "Already open", "targetToken": "c/1" },
        { "key": "c/2", "label": "Beta", "targetToken": "c/2",
          "right": { "tabs": ["wb@2/files"], "activeKey": "wb:2:files", "mru": ["wb:2:files"], "collapsed": false, "maximized": false } }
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

    const bigTabs = Array.from({ length: 24 }, (_, i) => ({ key: `c/${i + 1}`, label: `Conv ${i + 1}`, fixed: false, preview: false }))
    const targetByKey: Record<string, ResolvedTarget> = {}
    const tabRightMemory = new Map()
    for (let id = 1; id <= 24; id += 1) {
      targetByKey[`c/${id}`] = { kind: 'conversation', conversationId: id }
      tabRightMemory.set(`c/${id}`, {
        stage: openRightStageTab(EMPTY_RIGHT_STAGE, { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'x'.repeat(8000) } }),
        collapsed: false, maximized: false,
      })
    }
    const serialized = serializeWorkspaceSceneSnapshot({
      workspaceTabs: { ...createEmptyWorkspaceTabsState(), strip: { tabs: bigTabs, activeKey: 'c/1', mru: bigTabs.map((t) => t.key) }, targetByKey },
      tabRightMemory, activePrimaryTarget: { kind: 'conversation', conversationId: 1 }, activeRightStage: tabRightMemory.get('c/1'),
    }, 'session')
    const enc = new TextEncoder()
    assert.ok(enc.encode(JSON.stringify(serialized)).byteLength <= WORKSPACE_SCENE_MAX_BYTES - 64)
    assert.ok(enc.encode(JSON.stringify({ v: serialized, t: Date.now() })).byteLength <= WORKSPACE_SCENE_MAX_BYTES)
    assert.ok(serialized.tabs.find((t) => t.key === 'c/1')?.right !== undefined)

    // Multi-doc screen tab keys and companion right stages before screens catalog loads
    const docKey = 'screen:notes/library?path=inbox%2Fwelcome.md&vault=work'
    const multiDoc = parseWorkspaceSceneSnapshot({
      version: 1, activeKey: docKey,
      tabs: [
        { key: docKey, label: 'Welcome Note', targetToken: 'views/notes/library?sp.path=inbox%2Fwelcome.md&sp.vault=work',
          right: { tabs: ['wb/artifacts'], activeKey: 'wb:primary:artifacts', mru: ['wb:primary:artifacts'], collapsed: false, maximized: false } },
        { key: 'screen:notes/library?path=other.md', label: 'Mismatch', targetToken: 'views/notes/library?sp.path=inbox%2Fwelcome.md' },
      ],
      mru: [docKey],
      recentlyClosed: [{ key: 'screen:notes/library?path=closed.md&vault=work', label: 'Closed Note',
        targetToken: 'views/notes/library?sp.path=closed.md&sp.vault=work' }],
    })!
    assert.deepEqual(multiDoc.tabs.map((t) => t.key), [docKey])
    assert.equal(multiDoc.tabs[0]?.label, 'Welcome Note')
    assert.equal(multiDoc.recentlyClosed[0]?.key, 'screen:notes/library?path=closed.md&vault=work')
    const bootRes = resolveBootSceneFromUrl(
      parseLocationHash('#/views/notes/library?sp.vault=work&sp.path=inbox%2Fwelcome.md'), multiDoc, { inlineDesktop: true })
    assert.ok(bootRes.rightStage.activeKey === 'wb:primary:artifacts' && bootRes.rightCollapsed && !bootRes.tabRightMemory.has(docKey))
  })

  it('merges explicit URL vs Scene and resolves bare #/ cold-boot landing with archive/narrow guards', () => {
    const snapshot = parseWorkspaceSceneSnapshot({
      version: 1, activeKey: 'c/1', mru: ['c/1'], recentlyClosed: [],
      tabs: [{
        key: 'c/1', label: 'Alpha', targetToken: 'c/1',
        right: { tabs: ['wb@1/artifacts', 'views/notes/library?ssp.note=side.md'], activeKey: 'views:notes/library',
          mru: ['views:notes/library', 'wb:1:artifacts'], collapsed: false, maximized: true },
      }],
    })!
    const withoutRight = resolveBootSceneFromUrl(parseLocationHash('#/c/1'), snapshot, { inlineDesktop: true })
    assert.ok(withoutRight.rightStage.tabs.length === 2 && withoutRight.rightCollapsed && !withoutRight.rightMaximized)

    const withRight = resolveBootSceneFromUrl(parseLocationHash('#/c/1?right=wb@1/files'), snapshot, { inlineDesktop: true })
    assert.ok(withRight.rightStage.tabs.length === 3 && withRight.rightStage.activeKey === 'wb:1:files' &&
      !withRight.rightCollapsed && withRight.rightMaximized)

    const catalog = makeCatalog()
    const spaceInput = { conversations: catalog.conversations as ConversationSummary[], profiles: PROFILES, plugins: PLUGINS, assetsLoaded: true, grouped: GROUPED_UI }
    const desktopLanding = resolveHomeLandingFromScene(snapshot, catalog, spaceInput, { inlineDesktop: true })!
    assert.ok(desktopLanding.tabKey === 'c/1' && desktopLanding.rightStage.tabs.length === 2 && !desktopLanding.rightCollapsed && desktopLanding.rightMaximized)
    const narrowLanding = resolveHomeLandingFromScene(snapshot, catalog, spaceInput, { inlineDesktop: false })!
    assert.ok(narrowLanding.rightStage.tabs.length === 2 && narrowLanding.rightCollapsed && !narrowLanding.rightMaximized)

    const archivedCatalog = makeCatalog({ conversations: [makeConv(1, 'Alpha', { tags: archiveConversationTags([]) }), makeConv(2, 'Beta')] })
    assert.equal(resolveHomeLandingFromScene(snapshot, archivedCatalog,
      { ...spaceInput, conversations: archivedCatalog.conversations as ConversationSummary[] }, { inlineDesktop: true }), null)
  })
})

describe('WorkspaceScene store single-source lifecycle & multi-tab companion right stages', () => {
  afterEach(cleanupDom)

  it('saves and restores companion right stages across ALL 5 primary tab kinds and reopenLastClosedTab', () => {
    setViewportWidth(1280)
    const store = seedAuthenticatedStore('#/c/1', { uiState: makeUiState() })

    store.navActions.openRightWorkbench({ tab: 'artifacts' })
    store.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'side-conv.md' } }, { split: true })
    store.navActions.setRightMaximized(true)
    assert.ok(store.getNavSlice().rightStage.tabs.length === 2 && store.getNavSlice().rightMaximized)

    store.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'main.md' } }, { tabMode: 'pinned' })
    assert.equal(store.getNavSlice().rightStage.tabs.length, 0)
    store.navActions.openRightConversation(2)
    store.navActions.collapseRightStage()
    assert.ok(store.getNavSlice().rightCollapsed && store.getNavSlice().rightStage.tabs.length === 1)

    store.navActions.openTarget({ kind: 'overview', params: { filter: 'running' } }, { tabMode: 'pinned' })
    store.navActions.openTarget({ kind: 'screen', pluginId: 'plan', screenId: 'board', params: { lane: 'todo' } }, { split: true })
    assert.equal(store.getNavSlice().rightStage.activeKey, 'views:plan/board')

    store.navActions.openTarget({ kind: 'profiles', tab: 'templates', templateId: 'tpl-2' }, { tabMode: 'pinned' })
    store.navActions.openRightConversation(1)
    assert.equal(store.getNavSlice().rightStage.activeKey, 'c:1')

    store.navActions.openTarget({ kind: 'agent', profileId: 'coder' })
    store.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'draft-ref.md' } }, { split: true })
    assert.equal(store.getNavSlice().rightStage.activeKey, 'views:notes/library')

    const checks: Array<[string, ResolvedTarget | null, string, boolean, boolean?]> = [
      ['c/1', null, 'views:notes/library', false, true],
      ['screen:notes/library', { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'main.md' } }, 'c:2', true],
      ['overview', { kind: 'overview', params: { filter: 'running' } }, 'views:plan/board', false],
      ['settings:profiles', { kind: 'profiles', tab: 'templates', templateId: 'tpl-2' }, 'c:1', false],
      ['agent:coder', null, 'views:notes/library', false],
    ]
    for (const [key, expectedPrimary, activeRight, collapsed, maximized] of checks) {
      store.actions.activateWorkspaceTab(key)
      if (expectedPrimary) assert.deepEqual(store.getPrimaryTarget(), expectedPrimary)
      assert.equal(store.getNavSlice().rightStage.activeKey, activeRight)
      assert.equal(store.getNavSlice().rightCollapsed, collapsed)
      if (maximized !== undefined) {
        assert.equal(store.getNavSlice().rightMaximized, maximized)
        const noteFrame = store.getNavSlice().rightStage.tabs.find((f) => f.kind === 'screen')
        assert.deepEqual(noteFrame?.kind === 'screen' ? noteFrame.params : undefined, { note: 'side-conv.md' })
      }
    }

    store.actions.closeWorkspaceTab('overview')
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'overview'))
    store.actions.reopenLastClosedWorkspaceTab()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { filter: 'running' } })
    assert.ok(store.getNavSlice().rightStage.activeKey === 'views:plan/board' && !store.getNavSlice().rightCollapsed)
    store.dispose()
  })

  it('restores a split document preview by keyParams even when its hash carries extra view state', () => {
    setViewportWidth(1280)
    const local = createMemoryUiStateStorage()
    const session = createMemoryUiStateStorage()
    const uiContributions = [{ pluginId: 'notes', surface: 'screen', spec: { id: 'library', label: 'Notes', workspaceTabs: { keyParams: ['note'], titleParam: 'note' } } }]
    const source = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(local, session), uiContributions })
    const note = (note: string, anchor: string): ResolvedTarget => ({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note, anchor } })
    source.actions.openTarget(note('a.md', 'intro'), { split: true, tabMode: 'pinned' })
    source.actions.openTarget(note('b.md', 'heading'), { split: true, tabMode: 'preview' })
    const keyA = 'views:notes/library?note=a.md'
    const keyB = 'views:notes/library?note=b.md'
    assert.equal(source.getRightStage().previewKey, keyB)
    const hash = formatLocationHash(source.getLocationState())
    source.dispose()

    const restored = seedAuthenticatedStore(hash, { uiState: makeUiState(local, session), uiContributions })
    assert.deepEqual(restored.getRightStage().tabs.map(rightStageFrameKey), [keyA, keyB])
    assert.deepEqual(restored.getRightStage().mru, [keyB, keyA])
    assert.equal(restored.getRightStage().previewKey, keyB)
    assert.deepEqual(restored.getNavSlice().rightTarget, note('b.md', 'heading'))
    restored.actions.closeRightTab(keyB)
    assert.deepEqual(restored.getNavSlice().rightTarget, note('a.md', 'intro'))
    restored.dispose()
  })

  it('persists dual-tier scenes across F5 reload, browser tabs, bare #/ cold boot, and back/forward navigation', () => {
    setViewportWidth(1280)
    const sharedLocal = createMemoryUiStateStorage()
    const sessionTabA = createMemoryUiStateStorage()
    const sessionTabB = createMemoryUiStateStorage()

    const storeA = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(sharedLocal, sessionTabA) })
    storeA.actions.pinWorkspaceTab('c/1')
    storeA.navActions.openRightWorkbench({ tab: 'artifacts' })
    storeA.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'side.md' } }, { split: true })
    storeA.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'doc.md' } }, { tabMode: 'pinned' })
    storeA.navActions.openRightConversation(2)
    storeA.navActions.collapseRightStage()
    storeA.navActions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
    storeA.actions.closeWorkspaceTab('c/2')
    storeA.navActions.openTarget({ kind: 'agent', profileId: 'coder' }, { tabMode: 'pinned' })
    storeA.navActions.openTarget({ kind: 'overview', params: { tab: 'all' } }, { tabMode: 'preview' })
    storeA.actions.activateWorkspaceTab('c/1')
    storeA.dispose()

    const reloadWithRight = seedAuthenticatedStore('#/c/1?right=wb@1/files', { uiState: makeUiState(sharedLocal, sessionTabA) })
    assert.ok(!reloadWithRight.getNavSlice().rightCollapsed && reloadWithRight.getNavSlice().rightStage.tabs.length === 3)
    assert.equal(reloadWithRight.getNavSlice().rightStage.activeKey, 'wb:1:files')
    const reloadKeys = reloadWithRight.getWorkspaceTabs().strip.tabs.map((t) => t.key)
    assert.ok(reloadKeys.includes('overview') && reloadKeys.includes('agent:coder') && reloadKeys.includes('screen:notes/library'))
    reloadWithRight.actions.activateWorkspaceTab('screen:notes/library')
    assert.deepEqual(reloadWithRight.getPrimaryTarget(), { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'doc.md' } })
    assert.ok(reloadWithRight.getNavSlice().rightStage.activeKey === 'c:2' && reloadWithRight.getNavSlice().rightCollapsed)
    reloadWithRight.dispose()

    const reloadNoRight = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(sharedLocal, sessionTabA) })
    assert.ok(reloadNoRight.getNavSlice().rightStage.tabs.length === 3 && reloadNoRight.getNavSlice().rightCollapsed)
    reloadNoRight.navActions.expandRightStage()
    assert.ok(!reloadNoRight.getNavSlice().rightCollapsed && reloadNoRight.getNavSlice().rightStage.tabs.length === 3)
    reloadNoRight.dispose()

    setViewportWidth(800)
    const reloadNarrow = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(sharedLocal, sessionTabA) })
    assert.ok(reloadNarrow.getNavSlice().rightStage.tabs.length === 3 && reloadNarrow.getNavSlice().rightCollapsed)
    reloadNarrow.dispose()
    setViewportWidth(1280)

    const storeTabB = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(sharedLocal, sessionTabB) })
    const tabBKeys = storeTabB.getWorkspaceTabs().strip.tabs.map((t) => t.key)
    assert.ok(tabBKeys.includes('c/1') && tabBKeys.includes('screen:notes/library') && !tabBKeys.includes('overview') && !tabBKeys.includes('agent:coder'))
    assert.equal(storeTabB.getWorkspaceTabs().recentlyClosed[0]?.key, 'c/2')
    storeTabB.dispose()

    // A locked stage keeps its workbench source and parameters when a third conversation becomes primary and after reload.
    const lockedLocal = createMemoryUiStateStorage(), lockedSession = createMemoryUiStateStorage()
    const lockedWriter = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(lockedLocal, lockedSession) })
    lockedWriter.actions.openRightConversation(2)
    lockedWriter.actions.openRightWorkbench({ tab: 'artifacts', conversationId: 1, params: { file: 'README.md' } })
    lockedWriter.actions.setRightLocked(true)
    lockedWriter.actions.openTarget({ kind: 'overview' })
    const lockedHash = formatLocationHash(lockedWriter.getLocationState())
    assert.match(lockedHash, /right=wb%401%2Fartifacts&ssp.file=README.md/)
    lockedWriter.dispose()
    const lockedReload = seedAuthenticatedStore(lockedHash, { uiState: makeUiState(lockedLocal, lockedSession) })
    assert.equal(lockedReload.getNavSlice().rightLocked, true)
    assert.deepEqual(lockedReload.getRightStage().tabs, [
      { kind: 'conversation', conversationId: 2 },
      { kind: 'workbench', conversationId: 1, tab: 'artifacts', params: { file: 'README.md' } },
    ])
    lockedReload.dispose()

    // Cold boot #/ (desktop, StrictMode double-mount, narrow, archived fallback)
    const bootLocal = createMemoryUiStateStorage(), bootSession = createMemoryUiStateStorage()
    const writer = seedAuthenticatedStore('#/c/1', { uiState: makeUiState(bootLocal, bootSession) })
    writer.actions.pinWorkspaceTab('c/1'); writer.navActions.openRightWorkbench({ tab: 'artifacts' }); writer.dispose()

    const desktopBoot = seedAuthenticatedStore('#/', { uiState: makeUiState(bootLocal, bootSession), needsHomeLanding: true })
    desktopBoot.settleHomeLanding()
    assert.deepEqual(desktopBoot.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.ok(desktopBoot.getNavSlice().rightStage.activeKey === 'wb:1:artifacts' && !desktopBoot.getNavSlice().rightCollapsed)
    assert.equal(desktopBoot.pendingHistoryMode, 'replace')
    desktopBoot.dispose()

    const strictBoot = seedAuthenticatedStore('#/', { uiState: makeUiState(bootLocal, bootSession), needsHomeLanding: true })
    strictBoot.dispose(); strictBoot.settleHomeLanding()
    assert.deepEqual(strictBoot.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.equal(strictBoot.getNavSlice().rightStage.activeKey, 'wb:1:artifacts')
    strictBoot.dispose()

    setViewportWidth(768)
    const narrowBoot = seedAuthenticatedStore('#/', { uiState: makeUiState(bootLocal, bootSession), needsHomeLanding: true })
    narrowBoot.settleHomeLanding()
    assert.ok(narrowBoot.getNavSlice().rightStage.activeKey === 'wb:1:artifacts' && narrowBoot.getNavSlice().rightCollapsed)
    narrowBoot.dispose()
    setViewportWidth(1280)

    const archivedBoot = seedAuthenticatedStore('#/', {
      uiState: makeUiState(bootLocal, bootSession), needsHomeLanding: true,
      conversations: [makeConv(1, 'Alpha', { tags: archiveConversationTags([]) }), makeConv(2, 'Beta')],
    })
    archivedBoot.settleHomeLanding()
    assert.deepEqual(archivedBoot.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
    archivedBoot.dispose()

    // Non-destructive applyExternalLocation back/forward without ?right=
    const navStore = seedAuthenticatedStore('#/c/1', { uiState: makeUiState() })
    navStore.navActions.openRightWorkbench({ tab: 'artifacts' })
    navStore.navActions.openRightConversation(2)
    navStore.navActions.applyExternalLocation(parseLocationHash('#/c/1'))
    assert.ok(navStore.getNavSlice().rightStage.tabs.length === 2 && navStore.getNavSlice().rightCollapsed)
    navStore.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library' }, { tabMode: 'pinned' })
    navStore.navActions.openRightWorkbench({ tab: 'files' })
    navStore.navActions.applyExternalLocation(parseLocationHash('#/c/1'))
    assert.ok(navStore.getNavSlice().rightStage.tabs.length === 2 && navStore.getNavSlice().rightCollapsed)
    navStore.navActions.closeRightStage()
    assert.equal(navStore.getNavSlice().rightStage.tabs.length, 0)
    navStore.dispose()
  })

  it('prunes deleted conversations (evicting uiState scope), disabled plugins, and clears all state on logout', () => {
    setViewportWidth(1280)
    const local = createMemoryUiStateStorage(), session = createMemoryUiStateStorage()
    const uiState = makeUiState(local, session)
    const store = seedAuthenticatedStore('#/c/1', { uiState })

    uiState.set({ owner: 'plugin:changes', scopeKey: 'conv:1', key: 'selection' }, 'a.ts', { tier: 'session', debounceMs: 0 })
    uiState.set({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, 'b.ts', { tier: 'session', debounceMs: 0 })
    store.actions.pinWorkspaceTab('c/1')
    store.navActions.openRightWorkbench({ tab: 'plugin:plan/panel' })
    store.navActions.openRightConversation(2)
    store.navActions.openTarget({ kind: 'screen', pluginId: 'plan', screenId: 'board' }, { tabMode: 'pinned' })
    store.navActions.openRightConversation(1)
    store.navActions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
    store.navActions.openRightWorkbench({ tab: 'plugin:plan/panel' })
    store.navActions.openRightConversation(1)

    store.navActions.pruneConversationFromRightStage(2)
    assert.equal(uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, '', { tier: 'session' }), 'b.ts')

    store.pruneDeletedConversation(1)
    store.updateLive((prev) => ({ ...prev, conversations: [makeConv(2, 'Beta')] }))
    assert.equal(uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:1', key: 'selection' }, 'gone', { tier: 'session' }), 'gone')
    assert.equal(uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, '', { tier: 'session' }), 'b.ts')
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'c/1'))
    assert.ok(!store.getNavSlice().rightStage.tabs.some((f) => f.kind === 'conversation' && f.conversationId === 1))

    store.updateLive((prev) => ({
      ...prev, plugins: [makePlugin('notes', 'Notes', true), makePlugin('plan', 'Plan', false)],
      uiContributions: UI_CONTRIBUTIONS.filter((c) => c.pluginId !== 'plan'),
    }))
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'screen:plan/board'))
    assert.ok(!store.getNavSlice().rightStage.tabs.some((f) => f.kind === 'workbench' && f.tab === 'plugin:plan/panel'))

    assert.ok(loadWorkspaceScene(uiState) !== undefined)
    store.prepareLogoutHistoryReset(); store.finishLogoutStateReset()
    assert.equal(loadWorkspaceScene(uiState), undefined)
    assert.equal(uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, 'cleared', { tier: 'session' }), 'cleared')
    assert.ok(local.length === 0 && session.length === 0)
    store.dispose()
  })
})

describe('WorkspaceScene DOM integration & save/load preference', () => {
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
          <PluginClientLoader pluginId="notes" clientRef={{ module: 'client.js', export: 'NotesScreen' }} expectedHash="seeded"
            label="Notes" loading={() => <span>loading</span>} error={(msg) => <span>{msg}</span>} ready={(Comp) => <Comp />} />
        </HostStoreProviders>,
        async ({ host }) => {
          await actClick(host.querySelector('[data-testid="plugin-set-btn"]'))
          await actClick(host.querySelector('[data-testid="nested-spoof-btn"]'))
          assert.equal(uiState.get({ owner: 'plugin:notes', key: 'panel-filter' }, '', { tier: 'local' }), 'updated-by-plugin')
          assert.equal(uiState.get({ owner: 'plugin:notes', key: 'nested-key' }, '', { tier: 'local' }), 'spoofed')
          assert.equal(uiState.get({ owner: 'host', key: 'nested-key' }, 'untouched', { tier: 'local' }), 'untouched')
        },
      )
    } finally { store.dispose() }

    function HostConsumer() {
      const [flag, setFlag] = usePersistedState<string>('host-probe', 'v0', { tier: 'session', debounceMs: 0 })
      return <button type="button" data-testid="host-probe-btn" onClick={() => setFlag('v1')}>{flag}</button>
    }
    const providerUiState = makeUiState()
    await withFetchStub(async () => jsonOk({ configured: true, authenticated: false }), async () => {
      await withMountedRoot(<HelmxStoreProvider uiState={providerUiState}><HostConsumer /></HelmxStoreProvider>, async ({ host }) => {
        await actClick(host.querySelector('[data-testid="host-probe-btn"]'))
        assert.equal(providerUiState.get({ owner: 'host', key: 'host-probe' }, '', { tier: 'session' }), 'v1')
      })
    })
  })

  it('Sidebar click restores saved sp.*/sub-tab target and RightStageShell inline collapse preserves React state', async () => {
    setViewportWidth(1280)
    const store = seedAuthenticatedStore('#/views/notes/library?sp.note=deep.md', { uiState: makeUiState() })
    store.actions.pinWorkspaceTab('screen:notes/library')
    store.navActions.openTarget({ kind: 'profiles', tab: 'templates', templateId: 'tpl-7' }, { tabMode: 'pinned' })
    store.navActions.openTarget({ kind: 'screen', pluginId: 'plan', screenId: 'board' })
    try {
      await withMountedRoot(<HostStoreProviders value={store}><Sidebar /></HostStoreProviders>, async ({ host }) => {
        const notesBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Notes'))!
        await actClick(notesBtn)
        assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'deep.md' } })
        await act(async () => store.navActions.openTarget({ kind: 'models' }))
        await actClick(host.querySelector('.settings-nav .settings-nav-item'))
        assert.deepEqual(store.getPrimaryTarget(), { kind: 'profiles', tab: 'templates', templateId: 'tpl-7' })
      })
    } finally { store.dispose() }

    const rsStore = seedAuthenticatedStore('#/c/1', { uiState: makeUiState() })
    rsStore.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'keepalive.md' } }, { split: true })
    let mountCount = 0
    function StatefulRightPane() {
      const [clicks, setClicks] = useState(() => { mountCount += 1; return 0 })
      return <button type="button" data-testid="right-keepalive-counter" onClick={() => setClicks((c) => c + 1)}>count:{clicks}</button>
    }
    try {
      await withMountedRoot(
        <HostStoreProviders value={rsStore}>
          <RightStageShell inline activeConversationId={1} renderTargetPane={() => <StatefulRightPane />} />
        </HostStoreProviders>,
        async ({ host }) => {
          assert.equal(mountCount, 1)
          const counter = host.querySelector<HTMLButtonElement>('[data-testid="right-keepalive-counter"]')!
          await act(async () => { counter.click(); counter.click() })
          assert.equal(counter.textContent, 'count:2')
          await act(async () => rsStore.navActions.collapseRightStage())
          const shell = host.querySelector<HTMLElement>('.right-stage-shell')!
          assert.ok(shell.hidden && shell.getAttribute('aria-hidden') === 'true' && shell.getAttribute('data-right-collapsed') === 'true')
          // The active document frame is hidden but stays mounted (its `<Activity>` keeps running underneath).
          const frame = host.querySelector<HTMLElement>('.right-stage-frame')!
          assert.ok(frame.hidden && frame.getAttribute('data-right-frame-visible') === 'false' && frame.isConnected && mountCount === 1)
          await act(async () => rsStore.navActions.expandRightStage())
          assert.ok(!shell.hidden && shell.getAttribute('aria-hidden') === null && mountCount === 1)
          assert.equal(host.querySelector('[data-testid="right-keepalive-counter"]')?.textContent, 'count:2')
        },
      )
    } finally { rsStore.dispose() }
  })

  it('saveWorkspaceScene writes local baseline + session exact scene and loadWorkspaceScene prefers session', () => {
    const local = createMemoryUiStateStorage(), session = createMemoryUiStateStorage()
    saveWorkspaceScene(makeUiState(local, session), {
      workspaceTabs: {
        ...createEmptyWorkspaceTabsState(),
        strip: { tabs: [{ key: 'c/1', label: 'Alpha', fixed: false, preview: false }, { key: 'c/2', label: 'Beta', fixed: false, preview: true }], activeKey: 'c/2', mru: ['c/2', 'c/1'] },
        targetByKey: { 'c/1': { kind: 'conversation', conversationId: 1 }, 'c/2': { kind: 'conversation', conversationId: 2 } },
      },
      tabRightMemory: new Map(), activePrimaryTarget: { kind: 'conversation', conversationId: 2 },
    })
    assert.deepEqual(loadWorkspaceScene(makeUiState(local, session))?.tabs.map((t) => t.key), ['c/1', 'c/2'])
    assert.equal(loadWorkspaceScene(makeUiState(local, session))?.activeKey, 'c/2')
    assert.deepEqual(loadWorkspaceScene(makeUiState(local))?.tabs.map((t) => t.key), ['c/1'])
    assert.equal(loadWorkspaceScene(makeUiState(local))?.activeKey, 'c/1')
    assert.ok(WORKSPACE_SCENE_ADDRESS.owner === 'host' && WORKSPACE_SCENE_ADDRESS.key === 'workspace-scene')
    assert.equal(formatLocationHash(parseLocationHash('#/c/1')), '#/c/1')
    assert.equal(rightStageFrameKey({ kind: 'workbench', conversationId: 1, tab: 'artifacts' }), 'wb:1:artifacts')
  })
})
