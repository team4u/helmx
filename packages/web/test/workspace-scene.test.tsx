import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { createViewport } from './helpers/shell-viewport.js'
import { afterAll, afterEach, describe, it, onTestFinished } from 'vitest'
import React, { act, useState } from 'react'
import type { ConversationSummary, PluginSummary, PluginUiContribution, Profile } from '@helmx/protocol/browser'
import { UiStateScope, UiStateStore, usePersistedState, type UiStateStorageLike } from '@helmx/ui'
import { deferred } from '@helmx/test-kit'
import { archiveConversationTags } from '../src/conversation/archive-model.js'
import { beginStandbySend, clearStandbyDraft, getStandbyDraft, resetStandbyDrafts, updateStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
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
  parseLocationHash, parseResolvedTargetToken, parseRightFrameToken, shouldPushLocationHistory,
} from '../src/lib/url-hash-model.js'
import {
  hydrateTabRightMemoryFromScene, hydrateWorkspaceTabsFromScene, loadWorkspaceScene, parseWorkspaceSceneSnapshot, resolveBootSceneFromUrl, resolveHomeLandingFromScene,
  saveWorkspaceScene, serializeWorkspaceSceneSnapshot, WORKSPACE_SCENE_ADDRESS, WORKSPACE_SCENE_MAX_BYTES,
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
const noteScreen = (note: string) => ({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note } } as const)
const GROUPED_UI = groupUiContributions(UI_CONTRIBUTIONS)
const makeConv = (id: number, title: string, extra?: Partial<ConversationSummary>): ConversationSummary =>
  makeConversation({ id, title, profileId: 'coder', createdAt: id * 1000, updatedAt: id * 1000, ...extra })
const makeUiState = (
  localStorage: UiStateStorageLike = createMemoryUiStateStorage(),
  sessionStorage: UiStateStorageLike = createMemoryUiStateStorage(),
): UiStateStore => new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
const makeCatalog = (overrides?: Partial<WorkspaceTabsCatalog>): WorkspaceTabsCatalog => ({
  conversations: [makeConv(1, 'Alpha'), makeConv(2, 'Beta')],
  plugins: PLUGINS, pluginsLoaded: true,
  groupedUi: GROUPED_UI, profiles: PROFILES, locale: 'en', t: createWebTranslator('en'), ...overrides,
})

const viewport = createViewport()
const setViewportWidth = (width: number) => viewport.set(width, false)

function seedAuthenticatedStore(
  hash: string,
  options: {
    uiState?: UiStateStore; needsHomeLanding?: boolean
    conversations?: ConversationSummary[]; plugins?: PluginSummary[]; uiContributions?: PluginUiContribution[]
  } = {},
): HelmxExternalStore {
  const store = new HelmxExternalStore(parseLocationHash(hash), {
    uiState: options.uiState ?? makeUiState(), needsHomeLanding: options.needsHomeLanding ?? false,
  })
  const internal = store as unknown as {
    patchAuth(p: Partial<AuthSlice>): void; patchCatalog(p: Partial<CatalogSlice>): void
  }
  store.runInBatch(() => {
    internal.patchAuth({ authReady: true, authConfigured: true, authenticated: true, sseConnected: true, kernelBootId: 'boot-1' })
    internal.patchCatalog({ profiles: PROFILES, profilesLoaded: true, assetsLoaded: true })
    const conversations = options.conversations ?? [makeConv(1, 'Alpha'), makeConv(2, 'Beta')]
    store.navActions.acceptConversationSnapshot(new Set(conversations.map(c => c.id)))
    store.updateLive(() => ({
      ...emptyLiveState(),
      conversations,
      plugins: options.plugins ?? PLUGINS,
      uiContributions: options.uiContributions ?? UI_CONTRIBUTIONS,
      nodesLoaded: true,
    }))
  })
  return store
}

// Each load gets a fresh UiStateStore. Refresh reuses the session storage, a new
// browser tab shares only the durable baseline.
function browserTab(local = createMemoryUiStateStorage()) {
  const session = createMemoryUiStateStorage()
  return (hash: string, options?: Parameters<typeof seedAuthenticatedStore>[1]) =>
    seedAuthenticatedStore(hash, { needsHomeLanding: hash === '#/', uiState: makeUiState(local, session), ...options })
}

function expectStage(store: HelmxExternalStore, count: number, collapsed: boolean, active?: string) {
  const nav = store.getNavSlice()
  assert.equal(nav.rightStage.tabs.length, count)
  assert.equal(nav.rightCollapsed, collapsed)
  assert.equal(nav.rightOpen, count > 0 && !collapsed)
  if (active) assert.equal(nav.rightStage.activeKey, active)
}

const topic = (digit: string) => ({ kind: 'agent' as const, profileId: 'coder', draftId: digit.repeat(32) })
const firstTopic = topic('a')
const secondTopic = { ...topic('b'), cwd: '/other' }
const firstTopicKey = `agent:draft:${firstTopic.draftId}`
const secondTopicKey = `agent:draft:${secondTopic.draftId}`

function cleanupDom(): void {
  resetStandbyDrafts()
  resetPluginClientCache(); clearWindowUiStateStorage(); resetHappyDom(); setViewportWidth(1280)
}

afterEach(cleanupDom)
afterAll(viewport.restore)

describe('WorkspaceScene pure codec, schema safety, and URL-vs-Scene resolution', () => {
  it('round-trips all ResolvedTarget & RightStageFrame tokens (incl. ssp.*)', () => {
    const targets: ResolvedTarget[] = [
      { kind: 'conversation', conversationId: 42 },
      { kind: 'agent', profileId: 'coder', nodeId: 'remote-1', cwd: '/srv/app' },
      { ...firstTopic, nodeId: 'remote-1', cwd: '/srv/app' },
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
      { ...secondTopic, nodeId: 'remote-1', cwd: '/srv/app' },
    ]
    for (const frame of rightFrames) {
      assert.deepEqual(parseRightFrameToken(formatRightFrameToken(frame, { includeScreenParams: true })), frame)
    }
    assert.equal(formatRightFrameToken(rightFrames[4]!), 'views/notes/library')
  })

  it('isolates main and workbench draft queries and pushes history only for a new draft identity', () => {
    const location = { primaryTarget: firstTopic, rightFrame: secondTopic, activeModal: null }
    const hash = formatLocationHash(location)
    assert.equal(hash, `#/a/coder?draft=${firstTopic.draftId}&right=a%2Fcoder%3Fdraft%3D${secondTopic.draftId}%26cwd%3D%252Fother`)
    assert.deepEqual(parseLocationHash(hash), location)
    assert.equal(shouldPushLocationHistory(location, { ...location, primaryTarget: topic('c') }), true)
    assert.equal(shouldPushLocationHistory(location, { ...location, primaryTarget: { ...firstTopic, cwd: '/changed' } }), false)
    for (const invalid of ['abc', 'G'.repeat(32), 'a'.repeat(33), `${firstTopic.draftId}&draft=${secondTopic.draftId}`]) {
      const token = `a/coder?draft=${invalid}&cwd=%2Fsame`
      const intent = { kind: 'agent', profileId: 'coder', cwd: '/same' }
      assert.deepEqual(parseResolvedTargetToken(token), intent)
      assert.deepEqual(parseRightFrameToken(token), intent)
    }
  })
  it('rejects prototype pollution, invalid/duplicate entries, oversized payloads, and mismatched multi-doc keys', () => {
    assert.equal(parseWorkspaceSceneSnapshot(null), undefined)
    assert.equal(parseWorkspaceSceneSnapshot({ version: 99, tabs: [] }), undefined)

    const raw = JSON.parse(`{
      "version": 2, "activeKey": "c/1",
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
        { "key": "${firstTopicKey}", "label": "Mismatch", "targetToken": "a/coder?draft=${secondTopic.draftId}" },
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
      version: 2, activeKey: docKey,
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
      version: 2, activeKey: 'c/1', mru: ['c/1'], recentlyClosed: [],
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
    const memory = hydrateTabRightMemoryFromScene(snapshot)
    const desktopLanding = resolveHomeLandingFromScene(snapshot, catalog, spaceInput, { inlineDesktop: true, memory })!
    assert.ok(desktopLanding.tabKey === 'c/1' && desktopLanding.rightStage.tabs.length === 2 && !desktopLanding.rightCollapsed && desktopLanding.rightMaximized)
    const narrowLanding = resolveHomeLandingFromScene(snapshot, catalog, spaceInput, { inlineDesktop: false, memory })!
    assert.ok(narrowLanding.rightStage.tabs.length === 2 && narrowLanding.rightCollapsed && !narrowLanding.rightMaximized)

    const partialCatalog = makeCatalog({ conversations: [] })
    assert.deepEqual(hydrateWorkspaceTabsFromScene(snapshot, partialCatalog).strip.tabs.map(t => t.label), ['Alpha'])
    assert.deepEqual(hydrateWorkspaceTabsFromScene(snapshot, {
      ...partialCatalog, missingConversations: new Set([1]),
    }).strip.tabs, [])
    assert.equal(resolveHomeLandingFromScene(snapshot, partialCatalog, { ...spaceInput, conversations: [] }, { inlineDesktop: true, memory }), null)

    const archivedCatalog = makeCatalog({ conversations: [makeConv(1, 'Alpha', { tags: archiveConversationTags([]) }), makeConv(2, 'Beta')] })
    assert.equal(resolveHomeLandingFromScene(snapshot, archivedCatalog,
      { ...spaceInput, conversations: archivedCatalog.conversations as ConversationSummary[] }, { inlineDesktop: true, memory }), null)
  })
})

describe('WorkspaceScene store single-source lifecycle & multi-tab companion right stages', () => {
  it('isolates scoped standby tabs and their right frames through hash and session restore', () => {
    const reload = browserTab()
    const agent = { kind: 'agent' as const, profileId: 'coder', nodeId: 'remote-1', cwd: '/same' }
    const store = reload('#/c/1')
    const open = (draftScope: { pluginId: string; id: string }, split: boolean) => {
      const intent = { ...agent, draftScope }
      store.actions.openTarget(intent, { tabMode: 'pinned', split })
      const actual = split ? store.getRightTarget() : store.getPrimaryTarget()
      assert.ok(actual?.kind === 'agent' && actual.draftId)
      assert.match(actual.draftId, /^[0-9a-f]{32}$/)
      const target = { ...intent, draftId: actual.draftId }
      assert.deepEqual(actual, target)
      return target
    }
    const a = open({ pluginId: 'org:team', id: 'x/y?中文#1' }, false)
    const b = open({ pluginId: 'org:team', id: 'x%2Fy?中文#1' }, true)
    const c = open({ pluginId: 'other', id: a.draftScope.id }, true)
    assert.equal(new Set([a.draftId, b.draftId, c.draftId]).size, 3)
    const loc = { primaryTarget: a, rightFrame: b, activeModal: null }
    const hash = formatLocationHash(loc)
    assert.deepEqual(parseLocationHash(hash), loc)
    assert.ok(shouldPushLocationHistory(loc, { ...loc, primaryTarget: c }))
    assert.ok(!shouldPushLocationHistory(loc, { ...loc, primaryTarget: { ...a, cwd: '/new' } }))
    for (const bad of ['a/coder/scope/team', 'a/coder/scope//x', 'a/coder/scope/__proto__/id', 'a/coder/scope/team/%00']) {
      assert.equal(parseResolvedTargetToken(bad), null)
      assert.equal(parseRightFrameToken(bad), null)
    }
    const firstKey = `agent:draft:${a.draftId}`
    assert.equal(store.getWorkspaceTabs().strip.activeKey, firstKey)
    expectStage(store, 2, false, `a:draft:${c.draftId}`)
    assert.deepEqual(store.getRightStage().tabs, [b, c])
    store.actions.openTarget(b, { tabMode: 'pinned' })
    assert.equal(store.getWorkspaceTabs().strip.activeKey, `agent:draft:${b.draftId}`)
    assert.equal(store.getRightStage().tabs.length, 0)
    store.actions.openTarget(a, { tabMode: 'pinned' })
    assert.deepEqual(store.getRightStage().tabs, [b, c])
    store.dispose()
    resetStandbyDrafts()
    const restored = reload(hash)
    assert.deepEqual(restored.getPrimaryTarget(), a)
    assert.deepEqual(restored.getRightTarget(), b)
    expectStage(restored, 2, false, `a:draft:${b.draftId}`)
    assert.deepEqual(restored.getRightStage().tabs, [b, c])
    assert.deepEqual(restored.getWorkspaceTabs().targetByKey[firstKey], a)
    restored.dispose()
  })

  it('saves and restores companion right stages across ALL 5 primary tab kinds and reopenLastClosedTab', () => {
    setViewportWidth(1280)
    const store = seedAuthenticatedStore('#/c/1')

    const nav = store.navActions
    const scenarios: Array<[string, ResolvedTarget, RightStageFrame, string, 'maximized' | 'collapsed' | 'open']> = [
      ['c/1', { kind: 'conversation', conversationId: 1 }, noteScreen('side-conv.md'), 'views:notes/library', 'maximized'],
      ['screen:notes/library', noteScreen('main.md'), { kind: 'conversation', conversationId: 2 }, 'c:2', 'collapsed'],
      ['overview', { kind: 'overview', params: { filter: 'running' } },
        { kind: 'screen', pluginId: 'plan', screenId: 'board', params: { lane: 'todo' } }, 'views:plan/board', 'open'],
      ['settings:profiles', { kind: 'profiles', tab: 'templates', templateId: 'tpl-2' }, { kind: 'conversation', conversationId: 1 }, 'c:1', 'open'],
      [firstTopicKey, firstTopic, noteScreen('draft-ref.md'), 'views:notes/library', 'open'],
    ]
    for (const phase of ['open', 'restore']) {
      for (const [key, target, right, activeKey, mode] of scenarios) {
        if (phase === 'restore') store.actions.activateWorkspaceTab(key)
        else {
          if (key === 'c/1') nav.openRightWorkbench({ tab: 'artifacts' })
          else nav.openTarget(target, target.kind === 'agent' ? undefined : { tabMode: 'pinned' })
          if (mode === 'collapsed') expectStage(store, 0, false)
          if (right.kind === 'conversation') nav.openRightConversation(right.conversationId)
          else if (right.kind === 'screen') nav.openTarget(right, { split: true })
          if (mode === 'maximized') nav.setRightMaximized(true)
          if (mode === 'collapsed') nav.collapseRightStage()
        }
        assert.deepEqual(store.getPrimaryTarget(), target, `${phase} ${key}`)
        expectStage(store, mode === 'maximized' ? 2 : 1, mode === 'collapsed', activeKey)
        assert.equal(store.getRightMaximized(), mode === 'maximized')
        assert.deepEqual(store.getRightStage().tabs.at(-1), right)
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
    const load = browserTab()
    const uiContributions = [{ pluginId: 'notes', surface: 'screen', spec: { id: 'library', label: 'Notes', workspaceTabs: { keyParams: ['note'], titleParam: 'note' } } }]
    const source = load('#/c/1', { uiContributions })
    const note = (note: string, anchor: string): ResolvedTarget => ({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note, anchor } })
    source.actions.openTarget(note('a.md', 'intro'), { split: true, tabMode: 'pinned' })
    source.actions.openTarget(note('b.md', 'heading'), { split: true, tabMode: 'preview' })
    const keyA = 'views:notes/library?note=a.md'
    const keyB = 'views:notes/library?note=b.md'
    assert.equal(source.getRightStage().previewKey, keyB)
    const hash = formatLocationHash(source.getLocationState())
    source.dispose()

    const restored = load(hash, { uiContributions })
    assert.deepEqual(restored.getRightStage().tabs.map(rightStageFrameKey), [keyA, keyB])
    assert.deepEqual(restored.getRightStage().mru, [keyB, keyA])
    assert.equal(restored.getRightStage().previewKey, keyB)
    assert.deepEqual(restored.getNavSlice().rightTarget, note('b.md', 'heading'))
    restored.actions.closeRightTab(keyB)
    assert.deepEqual(restored.getNavSlice().rightTarget, note('a.md', 'intro'))
    restored.dispose()
  })

  it('persists dual-tier scenes across refresh, browser tabs and locked workbench navigation', () => {
    setViewportWidth(1280)
    const sharedLocal = createMemoryUiStateStorage()
    const reload = browserTab(sharedLocal)
    const anotherTab = browserTab(sharedLocal)
    const storeA = reload('#/c/1')
    storeA.actions.pinWorkspaceTab('c/1')
    storeA.navActions.openRightWorkbench({ tab: 'artifacts' })
    storeA.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'side.md' } }, { split: true })
    storeA.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'doc.md' } }, { tabMode: 'pinned' })
    storeA.navActions.openRightConversation(2)
    storeA.navActions.collapseRightStage()
    storeA.navActions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
    storeA.actions.closeWorkspaceTab('c/2')
    storeA.navActions.openTarget({ kind: 'agent', profileId: 'coder' }, { tabMode: 'pinned' })
    const draft = storeA.getPrimaryTarget()
    assert.ok(draft.kind === 'agent' && draft.draftId)
    assert.match(draft.draftId, /^[a-f0-9]{32}$/)
    const draftKey = `agent:draft:${draft.draftId}`
    assert.equal(storeA.getWorkspaceTabs().strip.activeKey, draftKey)
    storeA.navActions.openTarget({ kind: 'overview', params: { tab: 'all' } }, { tabMode: 'preview' })
    storeA.actions.activateWorkspaceTab('c/1')
    storeA.dispose()

    const reloadWithRight = reload('#/c/1?right=wb@1/files')
    expectStage(reloadWithRight, 3, false, 'wb:1:files')
    const reloadKeys = reloadWithRight.getWorkspaceTabs().strip.tabs.map((t) => t.key)
    assert.ok(reloadKeys.includes('overview') && reloadKeys.includes(draftKey) && reloadKeys.includes('screen:notes/library'))
    assert.deepEqual(reloadWithRight.getWorkspaceTabs().targetByKey[draftKey], draft)
    reloadWithRight.actions.activateWorkspaceTab('screen:notes/library')
    assert.deepEqual(reloadWithRight.getPrimaryTarget(), { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'doc.md' } })
    assert.ok(reloadWithRight.getNavSlice().rightStage.activeKey === 'c:2' && reloadWithRight.getNavSlice().rightCollapsed)
    reloadWithRight.dispose()

    for (const width of [1280, 800]) {
      setViewportWidth(width)
      const restored = reload('#/c/1')
      expectStage(restored, 3, true)
      if (width === 1280) {
        restored.navActions.expandRightStage()
        expectStage(restored, 3, false)
      }
      restored.dispose()
    }
    setViewportWidth(1280)
    const storeTabB = anotherTab('#/c/1')
    const tabBKeys = storeTabB.getWorkspaceTabs().strip.tabs.map((t) => t.key)
    assert.ok(tabBKeys.includes('c/1') && tabBKeys.includes('screen:notes/library') && !tabBKeys.includes('overview'))
    assert.ok(!tabBKeys.some(key => key.startsWith('agent:')))
    assert.equal(storeTabB.getWorkspaceTabs().recentlyClosed[0]?.key, 'c/2')
    storeTabB.dispose()

    // A locked stage keeps its workbench source and parameters when a third conversation becomes primary and after reload.
    const loadLocked = browserTab()
    const lockedWriter = loadLocked('#/c/1')
    lockedWriter.actions.openRightConversation(2)
    lockedWriter.actions.openRightWorkbench({ tab: 'artifacts', conversationId: 1, params: { file: 'README.md' } })
    lockedWriter.actions.setRightLocked(true)
    lockedWriter.actions.openTarget({ kind: 'overview' })
    const lockedHash = formatLocationHash(lockedWriter.getLocationState())
    assert.match(lockedHash, /right=wb%401%2Fartifacts&ssp.file=README.md/)
    lockedWriter.dispose()
    const lockedReload = loadLocked(lockedHash)
    assert.equal(lockedReload.getNavSlice().rightLocked, true)
    assert.deepEqual(lockedReload.getRightStage().tabs, [
      { kind: 'conversation', conversationId: 2 },
      { kind: 'workbench', conversationId: 1, tab: 'artifacts', params: { file: 'README.md' } },
    ])
    lockedReload.dispose()
  })

  // Retain the same storage through desktop, StrictMode remount, narrow and archived boots.
  it.each(['unlock', 'close source', 'close last right tab', 'delete source'])('restores each workbench after reload and %s', operation => {
    setViewportWidth(1280)
    const reload = browserTab()
    const writer = reload('#/c/1')
    writer.actions.openRightWorkbench({ tab: 'artifacts', conversationId: 1 })
    writer.actions.openTarget('conversation:2')
    writer.actions.openRightWorkbench({ tab: 'files', conversationId: 2 })
    writer.actions.activateWorkspaceTab('c/1')
    writer.actions.setRightLocked(true)
    writer.actions.activateWorkspaceTab('c/2')
    const hash = formatLocationHash(writer.getLocationState())
    writer.dispose()
    const store = reload(hash)
    onTestFinished(() => store.dispose())
    assert.equal(store.getNavSlice().rightLockKey, 'c/1')
    expectStage(store, 1, false, 'wb:1:artifacts')
    switch (operation) {
      case 'unlock': store.actions.setRightLocked(false); break
      case 'close source': store.actions.closeWorkspaceTab('c/1'); break
      case 'close last right tab': store.actions.closeRightStage(); break
      case 'delete source':
        store.runInBatch(() => {
          store.updateLive(live => ({ ...live, conversations: live.conversations.filter(c => c.id !== 1) }))
          store.navActions.applyConversationDeletion(1, undefined)
        })
        break
    }
    assert.equal(store.getNavSlice().rightLocked, false)
    expectStage(store, 1, false, 'wb:2:files')
    if (operation === 'delete source') return
    if (operation === 'close source') store.actions.reopenLastClosedWorkspaceTab()
    else store.actions.activateWorkspaceTab('c/1')
    if (operation === 'close last right tab') expectStage(store, 0, false)
    else expectStage(store, 1, false, 'wb:1:artifacts')
  })

  it('resolves a locked duplicate when selecting the primary conversation from the workbench', () => {
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    store.actions.openRightConversation(2)
    store.actions.openRightWorkbench({ conversationId: 1, tab: 'artifacts' })
    store.actions.setRightLocked(true)
    store.actions.openTarget('conversation:2')
    store.actions.activateRightTab('c:2')
    assert.equal(store.getFocusedPanel(), 'primary')
    expectStage(store, 2, false, 'wb:1:artifacts')
    store.actions.closeRightTab('wb:1:artifacts')
    expectStage(store, 1, true, 'c:2')
  })

  it('restores closed topics, companion frames and independent text only in the same session', () => {
    const shared = createMemoryUiStateStorage()
    const reload = browserTab(shared)
    const writer = reload('#/c/1')
    writer.actions.pinWorkspaceTab('c/1')
    writer.actions.openTarget(secondTopic, { split: true })
    updateStandbyDraft(secondTopic.draftId, { text: 'right draft' })
    writer.actions.openTarget(firstTopic, { tabMode: 'pinned' })
    updateStandbyDraft(firstTopic.draftId, { text: 'closed draft', model: 'example/model' })
    writer.actions.openRightConversation(2)
    writer.actions.closeWorkspaceTab(firstTopicKey)
    assert.equal(writer.getWorkspaceTabs().recentlyClosed[0]?.key, firstTopicKey)
    const hash = formatLocationHash(writer.getLocationState())
    writer.dispose()
    resetStandbyDrafts()

    const fresh = browserTab(shared)('#/c/1')
    assert.deepEqual(fresh.getWorkspaceTabs().strip.tabs.map(t => t.key), ['c/1'])
    assert.deepEqual(fresh.getWorkspaceTabs().recentlyClosed, [])
    expectStage(fresh, 0, false)
    assert.equal(getStandbyDraft(firstTopic.draftId).text, '')
    assert.equal(getStandbyDraft(secondTopic.draftId).text, '')
    fresh.dispose()

    const restored = reload(hash)
    onTestFinished(() => restored.dispose())
    const closed = restored.getWorkspaceTabs().recentlyClosed[0]
    assert.equal(closed?.key, firstTopicKey)
    assert.deepEqual(closed?.target, firstTopic)
    assert.deepEqual(restored.getRightTarget(), secondTopic)
    assert.equal(getStandbyDraft(secondTopic.draftId).text, 'right draft')
    restored.actions.reopenLastClosedWorkspaceTab()
    assert.deepEqual(restored.getPrimaryTarget(), firstTopic)
    expectStage(restored, 1, false, 'c:2')
    assert.equal(getStandbyDraft(firstTopic.draftId).text, 'closed draft')
    assert.equal(getStandbyDraft(firstTopic.draftId).model, 'example/model')
    assert.deepEqual(restored.getWorkspaceTabs().recentlyClosed, [])
  })

  it.each(['before', 'after'])('settles only the submitted background topic %s SSE and keeps its workbench and focus', order => {
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    store.actions.openTarget(firstTopic, { tabMode: 'pinned' })
    store.actions.openRightConversation(2)
    beginStandbySend(firstTopic.draftId)
    store.actions.openTarget(secondTopic, { tabMode: 'pinned' })
    updateStandbyDraft(secondTopic.draftId, { text: 'still editing' })
    store.actions.openTarget(noteScreen('active.md'), { split: true })
    const upsert = () => {
      store.observeConversationUpsert(9, 1)
      store.updateLive(s => ({ ...s, conversations: [...s.conversations, makeConv(9, 'Submitted')] }))
    }
    if (order === 'after') upsert()
    const before = store.getLocationState()
    const focus = store.getFocusedPanel()
    const tabs = store.getWorkspaceTabs().strip
    clearStandbyDraft(firstTopic.draftId)
    assert.equal(store.settleTopicTab(firstTopic, 9), false)
    assert.deepEqual(store.getLocationState(), before)
    assert.equal(store.getFocusedPanel(), focus)
    const after = store.getWorkspaceTabs().strip
    assert.equal(after.activeKey, secondTopicKey)
    const replace = (key: string) => key === firstTopicKey ? 'c/9' : key
    assert.deepEqual(after.tabs.map(t => t.key), tabs.tabs.map(t => replace(t.key)))
    assert.deepEqual(after.mru, tabs.mru.map(replace))
    assert.equal(getStandbyDraft(secondTopic.draftId).text, 'still editing')
    if (order === 'before') upsert()
    assert.equal(store.getWorkspaceTabs().strip.tabs.find(t => t.key === 'c/9')?.label, 'Submitted')
    store.actions.activateWorkspaceTab('c/9')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
    expectStage(store, 1, false, 'c:2')
  })

  it('deduplicates a split request for the current draft but settles a distinct visible draft in place', () => {
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    store.actions.openTarget(firstTopic, { tabMode: 'pinned' })
    updateStandbyDraft(firstTopic.draftId, { text: 'keep editing' })
    store.actions.openTarget(firstTopic, { split: true })
    expectStage(store, 0, false)
    assert.equal(store.getFocusedPanel(), 'primary')
    store.actions.openTarget(secondTopic, { split: true })
    expectStage(store, 1, false, `a:draft:${secondTopic.draftId}`)
    beginStandbySend(secondTopic.draftId)
    clearStandbyDraft(secondTopic.draftId)
    assert.equal(store.settleTopicTab(secondTopic, 9), true)
    assert.equal(store.pendingHistoryMode, 'replace')
    assert.deepEqual(store.getPrimaryTarget(), firstTopic)
    assert.equal(getStandbyDraft(firstTopic.draftId).text, 'keep editing')
    expectStage(store, 1, false, 'c:9')
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 9 })
  })

  it('reopens a topic closed during submission as its committed conversation with the same workbench', () => {
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    store.actions.openTarget(firstTopic)
    store.actions.openRightConversation(2)
    beginStandbySend(firstTopic.draftId)
    store.actions.closeWorkspaceTab(firstTopicKey)
    assert.equal(store.getWorkspaceTabs().recentlyClosed[0]?.key, firstTopicKey)
    store.observeConversationUpsert(9, 1)
    clearStandbyDraft(firstTopic.draftId)
    assert.equal(store.settleTopicTab(firstTopic, 9), false)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.deepEqual(store.getWorkspaceTabs().recentlyClosed.map(t => t.key), ['c/9'])
    store.actions.reopenLastClosedWorkspaceTab()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
    expectStage(store, 1, false, 'c:2')
  })

  it.each(['parked', 'closed'])('settles a moved draft in a %s workbench without changing the active topic', placement => {
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    store.actions.openTarget(firstTopic, { tabMode: 'pinned' })
    beginStandbySend(firstTopic.draftId)
    store.actions.moveWorkspaceTabToRightStage()
    expectStage(store, 1, false, `a:draft:${firstTopic.draftId}`)
    store.actions.openTarget(secondTopic, { tabMode: 'pinned' })
    if (placement === 'closed') {
      store.actions.closeWorkspaceTab('c/1')
      assert.equal(store.getWorkspaceTabs().recentlyClosed[0]?.right?.stage.activeKey, `a:draft:${firstTopic.draftId}`)
    }
    clearStandbyDraft(firstTopic.draftId)
    assert.equal(store.settleTopicTab(firstTopic, 9), false)
    assert.deepEqual(store.getPrimaryTarget(), secondTopic)
    expectStage(store, 0, false)
    if (placement === 'closed') {
      assert.equal(store.getWorkspaceTabs().recentlyClosed[0]?.right?.stage.activeKey, 'c:9')
      store.actions.reopenLastClosedWorkspaceTab()
    } else store.actions.activateWorkspaceTab('c/1')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    expectStage(store, 1, false, 'c:9')
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 9 })
  })

  it('rekeys a hidden workbench on replacement and restores a standby tab’s own workbench on deletion', () => {
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    store.actions.openRightWorkbench({ conversationId: 1, tab: 'artifacts' })
    store.actions.openTarget(firstTopic, { tabMode: 'pinned' })
    store.actions.openRightConversation(2)
    store.actions.activateWorkspaceTab('c/1')
    store.navActions.applyPrimaryTarget(firstTopic)
    expectStage(store, 1, false, 'c:2')
    store.actions.activateWorkspaceTab('c/1')
    store.actions.setRightLocked(true)
    store.actions.openTarget(firstTopic)
    store.actions.openTarget(noteScreen('a'), { replaceTarget: firstTopic })
    store.actions.setRightLocked(false)
    expectStage(store, 1, false, 'c:2')
  })

  it.each([
    ['desktop', 1280, false, '#/c/1'],
    ['remount', 1280, false, '#/c/1'],
    ['narrow', 768, false, '#/c/1'],
    ['archived', 1280, true, '#/a/assistant'],
    ['mobile archived', 768, true, '#/overview'],
  ])('lands after the catalog is ready in the %s scene', (mode, width, archived, expected) => {
    setViewportWidth(1280)
    const load = browserTab()
    const writer = load('#/c/1')
    writer.actions.pinWorkspaceTab('c/1')
    writer.navActions.openRightWorkbench({ tab: 'artifacts' })
    writer.dispose()

    setViewportWidth(width)
    const store = load('#/', archived ? {
      conversations: [makeConv(1, 'Alpha', { tags: archiveConversationTags([]) }), makeConv(2, 'Beta')],
    } : undefined)
    onTestFinished(() => store.dispose())
    if (mode === 'remount') store.dispose()
    store.settleHomeLanding(true)
    const intent = parseLocationHash(expected).primaryTarget
    if (intent.kind === 'agent') {
      const actual = store.getPrimaryTarget()
      assert.ok(actual.kind === 'agent' && actual.draftId)
      assert.match(actual.draftId, /^[a-f0-9]{32}$/)
      assert.deepEqual(actual, { ...intent, draftId: actual.draftId })
      assert.equal(formatLocationHash(store.getLocationState()), `${expected}?draft=${actual.draftId}`)
    } else assert.deepEqual(store.getPrimaryTarget(), intent)
    if (!archived) expectStage(store, 1, mode === 'narrow', 'wb:1:artifacts')
    assert.equal(store.pendingHistoryMode, 'replace')
  })

  it.each([390, 1023, 1024, 1320])('back without right= preserves both tabs, selection and closed history at %i px', width => {
    setViewportWidth(width)
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    const nav = store.navActions
    nav.openRightWorkbench({ tab: 'artifacts' })
    nav.openRightConversation(2)
    const original = store.getRightStage()
    for (const switchOwner of [false, true]) {
      if (switchOwner) {
        nav.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library' }, { tabMode: 'pinned' })
        nav.openRightWorkbench({ tab: 'files' })
      }
      nav.applyExternalLocation(parseLocationHash('#/c/1'))
      expectStage(store, 2, true, 'c:2')
      assert.deepEqual(store.getRightStage(), original)
      assert.deepEqual(store.getWorkspaceTabs().recentlyClosed, [])
      nav.expandRightStage()
      expectStage(store, 2, false, 'c:2')
      nav.collapseRightStage()
    }
    nav.closeRightStage()
    expectStage(store, 0, false)
  })

  function fillWorkbenches(count: number, options: { protectOldest?: boolean; closed?: number } = {}) {
    setViewportWidth(1280)
    const conversations = Array.from({ length: count }, (_, i) => makeConv(i + 1, String(i + 1)))
    const store = seedAuthenticatedStore('#/c/1', { conversations })
    onTestFinished(() => store.dispose())
    for (const { id } of conversations) {
      store.actions.openTarget({ kind: 'conversation', conversationId: id }, { tabMode: 'pinned' })
      if (options.closed && id === count) break
      store.actions.openRightWorkbench({ tab: 'artifacts' })
      if (id === options.closed) store.actions.closeWorkspaceTab(`c/${id}`)
      if (id === 1) {
        store.actions.openRightConversation(2)
        if (options.protectOldest) store.setWorkspaceTabDynamicMeta('wb:1:artifacts', { dirty: true }, 'split')
      }
    }
    return store
  }

  const routes = ['activate', 'history', 'promote', 'fallback', 'unlock', 'close']
  const handoffs = [40, 41].flatMap(count => routes.map(route => ({ count, route })))
  it.each(handoffs)('takes the oldest workbench on $route with $count owners', ({ count, route }) => {
    const store = fillWorkbenches(count)
    const sourceKey = `c/${count}`
    const { actions, navActions } = store
    const source = store.getRightStage()
    switch (route) {
      case 'activate': actions.activateWorkspaceTab('c/1'); break
      case 'history': navActions.applyExternalLocation(parseLocationHash('#/c/1?right=wb%401%2Fartifacts')); break
      case 'promote': actions.openRightConversation(1); actions.promoteRightTargetToPrimary(); break
      case 'fallback': navActions.applyPrimaryTarget({ kind: 'conversation', conversationId: 1 }); break
      case 'unlock':
        actions.setRightLocked(true)
        actions.activateWorkspaceTab('c/1')
        assert.equal(store.getRightStageOwnerKey(), sourceKey)
        assert.deepEqual(store.getRightStage(), source)
        actions.setRightLocked(false)
        break
      case 'close': actions.reorderWorkspaceTab(sourceKey, 0); actions.closeWorkspaceTab(sourceKey); break
    }
    assert.equal(store.getRightStageOwnerKey(), 'c/1')
    const mru = ['c:2', 'wb:1:artifacts']
    if (route === 'history') mru.reverse()
    assert.deepEqual(store.getRightStage().mru, mru)
    expectStage(store, 2, false, mru[0])
    if (route === 'close') actions.reopenLastClosedWorkspaceTab()
    else if (route === 'history') navActions.applyExternalLocation(parseLocationHash(`#/${sourceKey}?right=wb@${count}/artifacts`))
    else actions.activateWorkspaceTab(sourceKey)
    assert.equal(store.getRightStageOwnerKey(), sourceKey)
    assert.deepEqual(store.getRightStage(), source)
    assert.equal(loadWorkspaceScene(store.uiState)?.tabs.filter(tab => tab.right).length, count)
  })

  it.each([false, true])('evicts only the oldest unprotected workbench on real overflow (dirty=%s)', dirty => {
    const store = fillWorkbenches(42, { protectOldest: dirty })
    const saved = loadWorkspaceScene(store.uiState)!
    assert.deepEqual(saved.tabs.filter(tab => !tab.right).map(tab => tab.key), [dirty ? 'c/2' : 'c/1'])
    store.actions.activateWorkspaceTab(dirty ? 'c/1' : 'c/2')
    expectStage(store, dirty ? 2 : 1, false, dirty ? 'c:2' : 'wb:2:artifacts')
  })

  it.each(['unlocked', 'locked', 'pruned'])('settles the bare home before evicting background workbenches (%s)', mode => {
    const writer = fillWorkbenches(41)
    const snapshot = loadWorkspaceScene(writer.uiState)!
    if (mode !== 'unlocked') snapshot.rightLockKey = 'c/40'
    const uiState = makeUiState()
    uiState.set(WORKSPACE_SCENE_ADDRESS, snapshot, { tier: 'session' })
    const conversations = writer.getConversationWorkingSet().filter(c => mode !== 'pruned' || c.id !== 40)
    const store = seedAuthenticatedStore('#/', { uiState, needsHomeLanding: true, conversations })
    onTestFinished(() => store.dispose())
    store.settleHomeLanding(true)
    assert.equal(store.getRightStageOwnerKey(), mode === 'locked' ? 'c/40' : 'c/41')
    assert.equal(loadWorkspaceScene(uiState)?.tabs.filter(tab => tab.right).length, conversations.length)
    if (mode === 'locked') store.actions.setRightLocked(false)
    expectStage(store, 1, false, 'wb:41:artifacts')
    store.actions.activateWorkspaceTab('c/1')
    expectStage(store, 2, false, 'c:2')
  })

  it.each(['cold', 'offline'])('keeps the oldest layout until the %s assistant shortcut resolves', mode => {
    const writer = fillWorkbenches(41)
    const conversations = writer.getConversationWorkingSet().map(c => c.id === 1 ? { ...c, profileId: 'assistant', inDefaultGroup: true, hasGroupMembership: true } : c)
    const store = seedAuthenticatedStore(mode === 'cold' ? '#/assistant' : '#/c/41', { uiState: writer.uiState, conversations })
    onTestFinished(() => store.dispose())
    if (mode === 'offline') {
      store.setSseConnected(false)
      store.navActions.applyExternalLocation(parseLocationHash('#/assistant'))
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'assistant' })
      store.setSseConnected(true)
    }
    assert.equal(store.getRightStageOwnerKey(), 'c/1')
    expectStage(store, 2, true, 'c:2')
    assert.equal(loadWorkspaceScene(store.uiState)?.tabs.filter(tab => tab.right).length, 41)
  })

  it('trims real overflow once the assistant resolves outside the restored tabs', () => {
    const writer = fillWorkbenches(41)
    const conversations = [...writer.getConversationWorkingSet(), makeConv(42, 'Assistant', { profileId: 'assistant', inDefaultGroup: true, hasGroupMembership: true })]
    const store = seedAuthenticatedStore('#/assistant', { uiState: writer.uiState, conversations })
    onTestFinished(() => store.dispose())
    assert.equal(store.getRightStageOwnerKey(), 'c/42')
    const saved = loadWorkspaceScene(store.uiState)!
    assert.equal(saved.tabs.filter(tab => tab.right).length, 40)
    assert.ok(saved.tabs.some(tab => tab.key === 'c/1' && !tab.right))
  })

  it.each([true, false])('does not revive a soft-pruned home layout or its lock (locked=%s)', locked => {
    const writer = fillWorkbenches(41)
    const snapshot = loadWorkspaceScene(writer.uiState)!
    if (locked) snapshot.rightLockKey = 'c/40'
    const right = snapshot.tabs.find(t => t.key === (locked ? 'c/40' : 'c/41'))!.right!
    right.tabs = [formatRightFrameToken({ ...firstTopic, profileId: 'gone' })]
    right.activeKey = `a:draft:${firstTopic.draftId}`
    const uiState = makeUiState()
    uiState.set(WORKSPACE_SCENE_ADDRESS, snapshot, { tier: 'session' })
    const store = seedAuthenticatedStore('#/', { uiState, needsHomeLanding: true, conversations: writer.getConversationWorkingSet() })
    onTestFinished(() => store.dispose())
    store.settleHomeLanding(true)
    assert.equal(store.getNavSlice().rightLockKey, null)
    expectStage(store, locked ? 1 : 0, false, locked ? 'wb:41:artifacts' : undefined)
    assert.equal(loadWorkspaceScene(uiState)?.tabs.filter(tab => tab.right).length, 40)
  })

  it('keeps the profiles layout when a deleted landing tab falls back to the assistant', () => {
    const writer = fillWorkbenches(41)
    const snapshot = loadWorkspaceScene(writer.uiState)!
    Object.assign(snapshot.tabs.find(t => t.key === 'c/2')!, { key: 'settings:profiles', targetToken: 'settings/profiles' })
    const conversations = writer.getConversationWorkingSet().filter(c => c.id !== 41).map(c => c.id === 1 ? { ...c, profileId: 'assistant', inDefaultGroup: true, hasGroupMembership: true } : c)
    const uiState = makeUiState()
    uiState.set(WORKSPACE_SCENE_ADDRESS, snapshot, { tier: 'session' })
    const store = seedAuthenticatedStore('#/', { uiState, needsHomeLanding: true, conversations })
    onTestFinished(() => store.dispose())
    store.settleHomeLanding(true)
    assert.equal(store.getRightStageOwnerKey(), 'c/1')
    assert.equal(loadWorkspaceScene(uiState)?.tabs.filter(tab => tab.right).length, 40)
    store.actions.activateWorkspaceTab('settings:profiles')
    expectStage(store, 1, false, 'wb:2:artifacts')
  })

  it('restores a closed tab over an empty layout without displacing any of the 40 background workbenches', () => {
    const store = fillWorkbenches(42, { closed: 2 })
    expectStage(store, 0, false)
    assert.equal(loadWorkspaceScene(store.uiState)?.tabs.filter(tab => tab.right).length, 40)
    store.actions.reopenLastClosedWorkspaceTab()
    expectStage(store, 1, false, 'wb:2:artifacts')
    assert.equal(loadWorkspaceScene(store.uiState)?.tabs.filter(tab => tab.right).length, 41)
    store.actions.activateWorkspaceTab('c/1')
    expectStage(store, 2, false, 'c:2')
  })

  it('keeps the live owner outside the 40 parked workbenches on refresh and transfer', () => {
    setViewportWidth(1280)
    const tabs = Array.from({ length: 41 }, (_, i) => ({
      key: `c/${i + 1}`, label: String(i + 1), targetToken: `c/${i + 1}`,
      right: { tabs: [`wb@${i + 1}/artifacts`, `file@${i + 1}?path=readme`], activeKey: `wb:${i + 1}:artifacts` },
    }))
    const snapshot = parseWorkspaceSceneSnapshot({ version: 2, tabs, activeKey: 'c/1', rightLockKey: 'c/41', mru: tabs.map(tab => tab.key) })!
    const boot = resolveBootSceneFromUrl(parseLocationHash('#/c/1?right=wb@41/artifacts'), snapshot, { inlineDesktop: true })
    assert.equal(boot.rightLockKey, 'c/41')
    assert.equal(boot.rightStage.tabs.length, 2)
    assert.equal(boot.tabRightMemory.size, 40)
    const store = seedAuthenticatedStore('#/c/1', { conversations: tabs.map((tab, i) => makeConv(i + 1, tab.label)) })
    onTestFinished(() => store.dispose())
    for (const tab of tabs) {
      store.actions.openTarget({ kind: 'conversation', conversationId: Number(tab.label) }, { tabMode: 'pinned' })
      store.actions.openRightWorkbench({ tab: 'artifacts' })
    }
    store.actions.reorderWorkspaceTab('c/41', 0)
    store.actions.moveWorkspaceTabToRightStage()
    assert.equal(store.getRightStageOwnerKey(), 'c/1')
    expectStage(store, 2, false, 'c:41')
    assert.ok(store.getRightStage().mru.includes('wb:1:artifacts'))
  })

  it('moving a background tab into a locked workbench preserves both its companion and the destination on return', () => {
    setViewportWidth(1280)
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    const { actions } = store
    actions.openRightWorkbench({ tab: 'artifacts' })
    actions.openTarget('conversation:2')
    actions.openTarget(noteScreen('own.md'), { split: true })
    actions.collapseRightStage()
    actions.activateWorkspaceTab('c/1')
    actions.setRightLocked(true)
    actions.openTarget(firstTopic, { tabMode: 'pinned' })
    actions.moveWorkspaceTabToRightStage('c/2')
    assert.equal(store.getRightStageOwnerKey(), 'c/1')
    expectStage(store, 2, false, 'c:2')
    actions.openTarget(secondTopic, { split: true, tabMode: 'preview' })
    updateStandbyDraft(secondTopic.draftId, { text: 'editing' })
    assert.equal(store.getRightStage().previewKey, undefined)
    actions.closeRightTabsToRight('c:2')
    expectStage(store, 2, false, 'c:2')
    actions.promoteRightTargetToPrimary()
    assert.equal(store.getRightStageOwnerKey(), 'c/1')
    expectStage(store, 1, false, 'wb:1:artifacts')
    actions.setRightLocked(false)
    expectStage(store, 1, true, 'views:notes/library')
    assert.deepEqual(store.getRightStage().tabs, [noteScreen('own.md')])
    actions.activateWorkspaceTab(firstTopicKey)
    expectStage(store, 0, false)
    actions.activateWorkspaceTab('c/1')
    expectStage(store, 1, false, 'wb:1:artifacts')
  })

  it.each(['send', 'close'])('a moved draft keeps its original workbench across %s and reopening', operation => {
    setViewportWidth(1280)
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    const { actions } = store
    actions.openTarget(firstTopic, { tabMode: 'pinned' })
    updateStandbyDraft(firstTopic.draftId, { text: 'to send' })
    actions.openRightConversation(2)
    actions.collapseRightStage()
    actions.moveWorkspaceTabToRightStage()
    if (operation === 'send') {
      clearStandbyDraft(firstTopic.draftId)
      store.settleTopicTab(firstTopic, 9)
      actions.promoteRightTargetToPrimary()
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/9')
    } else {
      actions.closeRightStage()
      actions.reopenLastClosedWorkspaceTab()
      assert.equal(store.getWorkspaceTabs().strip.activeKey, firstTopicKey)
    }
    expectStage(store, 1, true, 'c:2')
  })

  it('a delayed batch close never follows an identical frame into another owner after unlock', async () => {
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    const { actions } = store
    actions.openTarget(firstTopic, { split: true })
    actions.openTarget('conversation:2')
    actions.openTarget(firstTopic, { split: true })
    actions.setRightLocked(true)
    actions.activateWorkspaceTab('c/1')
    const confirmation = deferred<boolean>()
    const key = store.getRightStage().activeKey
    store.registerWorkspaceTabCloseGuard(key, () => confirmation.promise, 'split')
    actions.closeRightStage()
    actions.setRightLocked(false)
    confirmation.resolve(true)
    await confirmation.promise
    await Promise.resolve()
    expectStage(store, 1, false, key)
    actions.activateWorkspaceTab('c/2')
    expectStage(store, 1, false, key)
  })

  it('publishes one layout for each move, collapse, history step and guarded close', () => {
    const store = seedAuthenticatedStore('#/c/1')
    onTestFinished(() => store.dispose())
    const events: string[] = []
    const { actions } = store
    actions.openTarget('conversation:2')
    onTestFinished(store.zustand.subscribe(state => events.push(formatLocationHash(state.locationState))))
    const step = (run: () => void, ...expected: string[]) => {
      run()
      assert.deepEqual(events.splice(0), expected)
      assert.deepEqual(store.getWorkspaceTabs().recentlyClosed, [])
    }
    const split = '#/c/1?right=c%2F2'
    store.registerWorkspaceTabCloseGuard('c/2', () => assert.fail('moving is not closing'))
    step(() => actions.moveWorkspaceTabToRightStage(), split)
    step(actions.collapseRightStage, '#/c/1')
    step(actions.expandRightStage, split)
    step(() => store.navActions.applyExternalLocation(parseLocationHash('#/c/1')), '#/c/1')
    store.registerWorkspaceTabCloseGuard('c:2', () => false, 'split')
    step(actions.closeRightStage, split)
    step(() => actions.closeRightStage({ force: true }), '#/c/1')
    expectStage(store, 0, false)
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
    const store = seedAuthenticatedStore('#/views/notes/library?sp.note=deep.md')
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

    const rsStore = seedAuthenticatedStore('#/c/1')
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
