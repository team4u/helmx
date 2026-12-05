import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type {
  ConversationSummary,
  PluginSummary,
  PluginUiContribution,
  Profile,
} from '@helmx/protocol/browser'
import { UiStateScope, UiStateStore, usePersistedState } from '@helmx/ui'
import { archiveConversationTags } from '../src/conversation/archive-model.js'
import { HelmxExternalStore, type AuthSlice, type CatalogSlice } from '../src/lib/helmx-store.js'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { emptyLiveState } from '../src/lib/live-state.js'
import {
  resetPluginClientCache,
  seedPluginClientModule,
} from '../src/lib/plugin-client.js'
import {
  EMPTY_RIGHT_STAGE,
  openRightStageTab,
  rightStageFrameKey,
  type RightStageFrame,
} from '../src/lib/right-stage-model.js'
import type { GroupedUiSpecs, ResolvedTarget } from '../src/lib/types.js'
import {
  formatLocationHash,
  formatResolvedTargetToken,
  formatRightFrameToken,
  parseLocationHash,
  parseResolvedTargetToken,
  parseRightFrameToken,
} from '../src/lib/url-hash-model.js'
import {
  hydrateSpaceMemoryFromScene,
  loadWorkspaceScene,
  parseWorkspaceSceneSnapshot,
  resolveBootSceneFromUrl,
  resolveHomeLandingFromScene,
  saveWorkspaceScene,
  serializeWorkspaceSceneSnapshot,
  WORKSPACE_SCENE_ADDRESS,
  WORKSPACE_SCENE_MAX_BYTES,
} from '../src/lib/workspace-scene-model.js'
import {
  createEmptyWorkspaceTabsState,
  type WorkspaceTabsCatalog,
} from '../src/shell/workspace-tabs-model.js'
import { Sidebar } from '../src/shell/Sidebar.js'
import { RightStageShell } from '../src/conversation/RightStageShell.js'
import { PluginClientLoader } from '../src/ui/PluginClientLoader.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { HostStoreProviders } from './helpers/host-store.js'
import {
  clearWindowUiStateStorage,
  createMemoryUiStateStorage,
  makeTestStore,
} from './helpers/store.js'

ensureHappyDom()

const PROFILES: Profile[] = [
  { id: 'coder', name: 'Coder' } as Profile,
  { id: 'assistant', name: 'Assistant' } as Profile,
]

function makePlugin(id: string, name: string, enabled = true): PluginSummary {
  return {
    id,
    name,
    enabled,
    state: enabled ? 'active' : 'disabled',
    hooks: [],
    actions: [],
    tools: [],
  } as unknown as PluginSummary
}

const PLUGINS: PluginSummary[] = [
  makePlugin('notes', 'Notes', true),
  makePlugin('plan', 'Plan', true),
]

const UI_CONTRIBUTIONS: PluginUiContribution[] = [
  {
    pluginId: 'notes',
    surface: 'sidebar.item',
    spec: {
      id: 'notes-nav',
      label: 'Notes',
      icon: 'book-open',
      target: 'screen:notes/library',
    },
  },
  {
    pluginId: 'plan',
    surface: 'sidebar.item',
    spec: {
      id: 'plan-nav',
      label: 'Plans',
      icon: 'list-checks',
      target: 'screen:plan/board',
    },
  },
  {
    pluginId: 'notes',
    surface: 'screen',
    spec: {
      id: 'library',
      label: 'Notes Library',
      client: { module: 'client.js', export: 'NotesScreen' },
    },
  },
  {
    pluginId: 'plan',
    surface: 'screen',
    spec: {
      id: 'board',
      label: 'Plan Board',
      client: { module: 'client.js', export: 'PlanBoard' },
    },
  },
  {
    pluginId: 'plan',
    surface: 'workbench.panel',
    spec: {
      id: 'panel',
      label: 'Plan',
      client: { module: 'client.js', export: 'PlanPanel' },
    },
  },
] as unknown as PluginUiContribution[]

const GROUPED_UI: GroupedUiSpecs = {
  sidebarItems: [
    {
      pluginId: 'notes',
      spec: {
        id: 'notes-nav',
        label: 'Notes',
        icon: 'book-open',
        target: 'screen:notes/library',
      },
    },
    {
      pluginId: 'plan',
      spec: {
        id: 'plan-nav',
        label: 'Plans',
        icon: 'list-checks',
        target: 'screen:plan/board',
      },
    },
  ],
  screens: [
    {
      pluginId: 'notes',
      spec: {
        id: 'library',
        label: 'Notes Library',
        client: { module: 'client.js', export: 'NotesScreen' },
      },
    },
    {
      pluginId: 'plan',
      spec: {
        id: 'board',
        label: 'Plan Board',
        client: { module: 'client.js', export: 'PlanBoard' },
      },
    },
  ],
  workbenchPanels: [
    {
      pluginId: 'plan',
      spec: {
        id: 'panel',
        label: 'Plan',
        client: { module: 'client.js', export: 'PlanPanel' },
      },
    },
  ],
  timelineRenderers: [],
  markdownCodeBlocks: [],
  toolViews: [],
  composerCompleters: [],
  commands: [],
  settingsPanels: [],
  pluginSlots: [],
}

function makeConv(
  id: number,
  title: string,
  extra?: Partial<ConversationSummary>,
): ConversationSummary {
  return {
    id,
    title,
    profileId: 'coder',
    status: 'idle',
    createdAt: id * 1000,
    updatedAt: id * 1000,
    unread: false,
    pendingAskCount: 0,
    completionSeq: 0,
    tags: [],
    ...extra,
  } as ConversationSummary
}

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
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  })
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
    internal.patchAuth({
      authReady: true,
      authConfigured: true,
      authenticated: true,
      sseConnected: true,
      kernelBootId: 'boot-1',
    })
    internal.patchCatalog({
      profiles: PROFILES,
      profilesLoaded: true,
      assetsLoaded: true,
    })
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
  afterEach(() => {
    cleanupDom()
  }, { timeout: 60_000 })

  it('round-trips all 5 primary ResolvedTarget kinds and right-stage frames (incl. ssp.*)', { timeout: 60_000 }, () => {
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
      const token = formatResolvedTargetToken(target)
      const parsed = parseResolvedTargetToken(token)
      assert.deepEqual(parsed, target, `round-trip failed for ${token}`)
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
      const token = formatRightFrameToken(frame, { includeScreenParams: true })
      const parsed = parseRightFrameToken(token)
      assert.deepEqual(parsed, frame, `right frame round-trip failed for ${token}`)
    }
    // Without includeScreenParams, URL hash serialization omits inline ssp.* on the token itself.
    const urlToken = formatRightFrameToken(rightFrames[4]!)
    assert.equal(urlToken, 'views/notes/library')
  })

  it('rejects prototype pollution, invalid entries, and oversized payloads cleanly', { timeout: 60_000 }, () => {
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
      "spaceMemory": {
        "__proto__": "c/9",
        "conversations": "c/1",
        "views": "views/notes/library?sp.note=a.md",
        "settings": "bad/token"
      },
      "recentlyClosed": [
        { "key": "agent:coder", "label": "Standby", "targetToken": "a/coder" },
        { "key": "c/1", "label": "Already open", "targetToken": "c/1" },
        { "key": "c/2", "label": "Beta", "targetToken": "c/2", "right": { "tabs": ["wb@2/files"], "activeKey": "wb:2:files", "mru": ["wb:2:files"], "collapsed": false, "maximized": false } }
      ]
    }`) as unknown

    const parsed = parseWorkspaceSceneSnapshot(raw)
    assert.ok(parsed !== undefined)
    assert.equal(parsed.tabs.length, 1)
    assert.equal(parsed.tabs[0]!.key, 'c/1')
    // collapsed: true normalizes maximized -> false and drops invalid right frames.
    assert.deepEqual(parsed.tabs[0]!.right?.tabs, ['wb@1/artifacts', 'views/notes/library?ssp.note=a.md'])
    assert.equal(parsed.tabs[0]!.right?.collapsed, true)
    assert.equal(parsed.tabs[0]!.right?.maximized, false)
    assert.deepEqual(parsed.spaceMemory, {
      conversations: 'c/1',
      views: 'views/notes/library?sp.note=a.md',
    })
    assert.equal(parsed.recentlyClosed.length, 1)
    assert.equal(parsed.recentlyClosed[0]!.key, 'c/2')
    assert.deepEqual(parsed.recentlyClosed[0]!.right?.tabs, ['wb@2/files'])

    // Verify WORKSPACE_SCENE_MAX_BYTES cap drops recentlyClosed & oldest inactive right stages before active tab.
    const bigTabs = Array.from({ length: 24 }, (_, idx) => ({
      key: `c/${idx + 1}`,
      label: `Conv ${idx + 1}`,
      fixed: false,
      preview: false,
    }))
    const targetByKey: Record<string, ResolvedTarget> = {}
    const tabRightMemory = new Map()
    for (let idx = 0; idx < bigTabs.length; idx += 1) {
      const id = idx + 1
      targetByKey[`c/${id}`] = { kind: 'conversation', conversationId: id }
      const hugeNote = 'x'.repeat(8000)
      tabRightMemory.set(`c/${id}`, {
        stage: openRightStageTab(EMPTY_RIGHT_STAGE, {
          kind: 'screen',
          pluginId: 'notes',
          screenId: 'library',
          params: { note: hugeNote },
        }),
        collapsed: false,
        maximized: false,
      })
    }
    const serialized = serializeWorkspaceSceneSnapshot(
      {
        workspaceTabs: {
          ...createEmptyWorkspaceTabsState(),
          strip: {
            tabs: bigTabs,
            activeKey: 'c/1',
            mru: bigTabs.map((t) => t.key),
          },
          targetByKey,
        },
        tabRightMemory,
        activePrimaryTarget: { kind: 'conversation', conversationId: 1 },
        activeRightStage: tabRightMemory.get('c/1'),
        spaceMemory: {},
      },
      'session',
    )
    const encodedSize = new TextEncoder().encode(JSON.stringify(serialized)).byteLength
    assert.ok(
      encodedSize <= WORKSPACE_SCENE_MAX_BYTES - 64,
      `expected <= ${WORKSPACE_SCENE_MAX_BYTES - 64} (with 64 B envelope headroom), got ${encodedSize}`,
    )
    const envelopedSize = new TextEncoder().encode(
      JSON.stringify({ v: serialized, t: Date.now() }),
    ).byteLength
    assert.ok(
      envelopedSize <= WORKSPACE_SCENE_MAX_BYTES,
      `expected enveloped size <= ${WORKSPACE_SCENE_MAX_BYTES}, got ${envelopedSize}`,
    )
    assert.ok(serialized.tabs.find((t) => t.key === 'c/1')?.right !== undefined, 'active tab right stage preserved')
  })

  it('merges explicit URL vs Scene and resolves bare #/ cold-boot landing with archive/narrow guards', { timeout: 60_000 }, () => {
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
      spaceMemory: { views: 'views/notes/library?sp.note=main.md' },
      recentlyClosed: [],
    })!

    // Explicit URL WITHOUT ?right=: preserves saved right tabs collapsed (non-destructive).
    const withoutRight = resolveBootSceneFromUrl(parseLocationHash('#/c/1'), snapshot, { inlineDesktop: true })
    assert.equal(withoutRight.rightStage.tabs.length, 2)
    assert.equal(withoutRight.rightCollapsed, true)
    assert.equal(withoutRight.rightMaximized, false)
    assert.deepEqual(withoutRight.spaceMemory.views, {
      kind: 'screen',
      pluginId: 'notes',
      screenId: 'library',
      params: { note: 'main.md' },
    })

    // Explicit URL WITH ?right=: merges into saved right tabs & expands.
    const withRight = resolveBootSceneFromUrl(
      parseLocationHash('#/c/1?right=wb@1/files'),
      snapshot,
      { inlineDesktop: true },
    )
    assert.equal(withRight.rightStage.tabs.length, 3)
    assert.equal(withRight.rightStage.activeKey, 'wb:1:files')
    assert.equal(withRight.rightCollapsed, false)
    assert.equal(withRight.rightMaximized, true)

    // Bare #/ cold boot: desktop auto-expands, narrow forces collapsed.
    const catalog = makeCatalog()
    const spaceInput = {
      conversations: catalog.conversations as ConversationSummary[],
      profiles: PROFILES,
      plugins: PLUGINS,
      assetsLoaded: true,
      grouped: GROUPED_UI,
    }
    const desktopLanding = resolveHomeLandingFromScene(snapshot, catalog, spaceInput, { inlineDesktop: true })
    assert.ok(desktopLanding !== null)
    assert.equal(desktopLanding.tabKey, 'c/1')
    assert.equal(desktopLanding.rightStage.tabs.length, 2)
    assert.equal(desktopLanding.rightCollapsed, false)
    assert.equal(desktopLanding.rightMaximized, true)

    const narrowLanding = resolveHomeLandingFromScene(snapshot, catalog, spaceInput, { inlineDesktop: false })
    assert.ok(narrowLanding !== null)
    assert.equal(narrowLanding.rightStage.tabs.length, 2)
    assert.equal(narrowLanding.rightCollapsed, true)
    assert.equal(narrowLanding.rightMaximized, false)

    // Archived conversation activeKey is skipped (returns null -> falls back to defaultSpaceTarget).
    const archivedCatalog = makeCatalog({
      conversations: [makeConv(1, 'Alpha', { tags: archiveConversationTags([]) }), makeConv(2, 'Beta')],
    })
    const archivedLanding = resolveHomeLandingFromScene(
      snapshot,
      archivedCatalog,
      { ...spaceInput, conversations: archivedCatalog.conversations as ConversationSummary[] },
      { inlineDesktop: true },
    )
    assert.equal(archivedLanding, null)
  })
})

describe('WorkspaceScene store single-source lifecycle & multi-tab companion right stages', () => {
  afterEach(() => {
    cleanupDom()
  }, { timeout: 60_000 })

  it('saves and restores companion { rightStage, rightCollapsed, rightMaximized } across ALL 5 primary tab kinds and reopenLastClosedTab', { timeout: 60_000 }, () => {
    setViewportWidth(1280)
    const uiState = new UiStateStore({
      localStorage: createMemoryUiStateStorage(),
      sessionStorage: createMemoryUiStateStorage(),
      autoBindUnload: false,
    })
    const store = seedAuthenticatedStore('#/c/1', { uiState })

    // 1) conversation tab c/1: 2 right tabs, expanded + maximized
    store.navActions.openRightWorkbench({ tab: 'artifacts' })
    store.navActions.openTarget(
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'side-conv.md' } },
      { split: true },
    )
    store.navActions.setRightMaximized(true)
    assert.equal(store.getNavSlice().rightStage.tabs.length, 2)
    assert.equal(store.getNavSlice().rightMaximized, true)

    // 2) screen tab screen:notes/library?sp.note=main.md: right conversation, collapsed
    store.navActions.openTarget(
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'main.md' } },
      { tabMode: 'pinned' },
    )
    assert.equal(store.getNavSlice().rightStage.tabs.length, 0)
    store.navActions.openRightConversation(2)
    store.navActions.collapseRightStage()
    assert.equal(store.getNavSlice().rightCollapsed, true)
    assert.equal(store.getNavSlice().rightStage.tabs.length, 1)

    // 3) overview tab with sp.*: right screen
    store.navActions.openTarget({ kind: 'overview', params: { filter: 'running' } }, { tabMode: 'pinned' })
    store.navActions.openTarget(
      { kind: 'screen', pluginId: 'plan', screenId: 'board', params: { lane: 'todo' } },
      { split: true },
    )
    assert.equal(store.getNavSlice().rightStage.activeKey, 'views:plan/board')

    // 4) settings center tab (profiles/templates): right conversation 1
    store.navActions.openTarget(
      { kind: 'profiles', tab: 'templates', templateId: 'tpl-2' },
      { tabMode: 'pinned' },
    )
    store.navActions.openRightConversation(1)
    assert.equal(store.getNavSlice().rightStage.activeKey, 'c:1')

    // 5) agent standby tab: right notes screen
    store.navActions.openTarget({ kind: 'agent', profileId: 'coder' })
    store.navActions.openTarget(
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'draft-ref.md' } },
      { split: true },
    )
    assert.equal(store.getNavSlice().rightStage.activeKey, 'views:notes/library')

    // Switch back to EVERY ONE of the 5 primary tabs and verify lossless restoration!
    store.actions.activateWorkspaceTab('c/1')
    assert.equal(store.getNavSlice().rightStage.tabs.length, 2)
    assert.equal(store.getNavSlice().rightCollapsed, false)
    assert.equal(store.getNavSlice().rightMaximized, true)
    const c1RightNotes = store.getNavSlice().rightStage.tabs.find((f) => f.kind === 'screen')
    assert.deepEqual(c1RightNotes?.kind === 'screen' ? c1RightNotes.params : undefined, { note: 'side-conv.md' })

    store.actions.activateWorkspaceTab('screen:notes/library')
    assert.deepEqual(store.getPrimaryTarget(), {
      kind: 'screen',
      pluginId: 'notes',
      screenId: 'library',
      params: { note: 'main.md' },
    })
    assert.equal(store.getNavSlice().rightStage.tabs.length, 1)
    assert.equal(store.getNavSlice().rightStage.activeKey, 'c:2')
    assert.equal(store.getNavSlice().rightCollapsed, true)

    store.actions.activateWorkspaceTab('overview')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { filter: 'running' } })
    assert.equal(store.getNavSlice().rightStage.activeKey, 'views:plan/board')
    assert.equal(store.getNavSlice().rightCollapsed, false)

    store.actions.activateWorkspaceTab('settings:profiles')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'profiles', tab: 'templates', templateId: 'tpl-2' })
    assert.equal(store.getNavSlice().rightStage.activeKey, 'c:1')
    assert.equal(store.getNavSlice().rightCollapsed, false)

    store.actions.activateWorkspaceTab('agent:coder')
    assert.equal(store.getNavSlice().rightStage.activeKey, 'views:notes/library')
    assert.equal(store.getNavSlice().rightCollapsed, false)

    // Close overview tab (which has a companion right stage), then reopenLastClosedWorkspaceTab()!
    store.actions.closeWorkspaceTab('overview')
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'overview'))
    store.actions.reopenLastClosedWorkspaceTab()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { filter: 'running' } })
    assert.equal(store.getNavSlice().rightStage.activeKey, 'views:plan/board')
    assert.equal(store.getNavSlice().rightCollapsed, false)

    store.dispose()
  })

  it('persists dual-tier scenes across full F5 reload, isolates browser tabs, and never writes legacy helmx:workspace-tabs:v1', { timeout: 60_000 }, () => {
    setViewportWidth(1280)
    const sharedLocal = createMemoryUiStateStorage()
    const sessionTabA = createMemoryUiStateStorage()
    const sessionTabB = createMemoryUiStateStorage()

    // Browser Tab A builds rich multi-tab workspace scene
    const storeA = seedAuthenticatedStore('#/c/1', {
      uiState: new UiStateStore({
        localStorage: sharedLocal,
        sessionStorage: sessionTabA,
        autoBindUnload: false,
      }),
    })
    storeA.actions.pinWorkspaceTab('c/1')
    storeA.navActions.openRightWorkbench({ tab: 'artifacts' })
    storeA.navActions.openTarget(
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'side.md' } },
      { split: true },
    )
    // Open pinned Notes screen with sp.* + collapsed right conversation
    storeA.navActions.openTarget(
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'doc.md' } },
      { tabMode: 'pinned' },
    )
    storeA.navActions.openRightConversation(2)
    storeA.navActions.collapseRightStage()
    // Open c/2 and close it so recentlyClosed is populated, then open pinned standby agent:coder + preview overview
    storeA.navActions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
    storeA.actions.closeWorkspaceTab('c/2')
    storeA.navActions.openTarget({ kind: 'agent', profileId: 'coder' }, { tabMode: 'pinned' })
    storeA.navActions.openTarget({ kind: 'overview', params: { tab: 'all' } })
    storeA.actions.activateWorkspaceTab('c/1')
    storeA.dispose()

    // Legacy storage key must NEVER exist in either storage tier.
    assert.equal(sharedLocal.getItem('helmx:workspace-tabs:v1'), null)
    assert.equal(sessionTabA.getItem('helmx:workspace-tabs:v1'), null)

    // 1) F5 reload on Browser Tab A with URL having ?right=wb@1/files
    const reloadWithRight = seedAuthenticatedStore('#/c/1?right=wb@1/files', {
      uiState: new UiStateStore({
        localStorage: sharedLocal,
        sessionStorage: sessionTabA,
        autoBindUnload: false,
      }),
    })
    assert.equal(reloadWithRight.getNavSlice().rightCollapsed, false)
    assert.equal(reloadWithRight.getNavSlice().rightStage.tabs.length, 3)
    assert.equal(reloadWithRight.getNavSlice().rightStage.activeKey, 'wb:1:files')
    // Preview overview & standby agent:coder survived F5 in same browser tab!
    const reloadTabKeys = reloadWithRight.getWorkspaceTabs().strip.tabs.map((t) => t.key)
    assert.ok(reloadTabKeys.includes('overview'))
    assert.ok(reloadTabKeys.includes('agent:coder'))
    assert.ok(reloadTabKeys.includes('screen:notes/library'))
    // Background Notes tab retained sp.note=doc.md and collapsed companion right stage!
    reloadWithRight.actions.activateWorkspaceTab('screen:notes/library')
    assert.deepEqual(reloadWithRight.getPrimaryTarget(), {
      kind: 'screen',
      pluginId: 'notes',
      screenId: 'library',
      params: { note: 'doc.md' },
    })
    assert.equal(reloadWithRight.getNavSlice().rightStage.activeKey, 'c:2')
    assert.equal(reloadWithRight.getNavSlice().rightCollapsed, true)
    reloadWithRight.dispose()

    // 2) F5 reload on Browser Tab A with URL WITHOUT ?right= (#/c/1): preserves right tabs collapsed!
    const reloadWithoutRight = seedAuthenticatedStore('#/c/1', {
      uiState: new UiStateStore({
        localStorage: sharedLocal,
        sessionStorage: sessionTabA,
        autoBindUnload: false,
      }),
    })
    assert.equal(reloadWithoutRight.getNavSlice().rightStage.tabs.length, 3)
    assert.equal(reloadWithoutRight.getNavSlice().rightCollapsed, true)
    // One click expands all saved right tabs losslessly!
    reloadWithoutRight.navActions.expandRightStage()
    assert.equal(reloadWithoutRight.getNavSlice().rightCollapsed, false)
    assert.equal(reloadWithoutRight.getNavSlice().rightStage.tabs.length, 3)
    reloadWithoutRight.dispose()

    // 3) Narrow viewport (< 1024px) reload without ?right=: stays collapsed (no overlay auto-popup)
    setViewportWidth(800)
    const reloadNarrow = seedAuthenticatedStore('#/c/1', {
      uiState: new UiStateStore({
        localStorage: sharedLocal,
        sessionStorage: sessionTabA,
        autoBindUnload: false,
      }),
    })
    assert.equal(reloadNarrow.getNavSlice().rightStage.tabs.length, 3)
    assert.equal(reloadNarrow.getNavSlice().rightCollapsed, true)
    reloadNarrow.dispose()
    setViewportWidth(1280)

    // 4) Cold brand-new Browser Tab B (empty sessionStorage, shared localStorage):
    // falls back to durable pinned baseline WITHOUT Tab A's session-only preview/standby tabs!
    const storeTabB = seedAuthenticatedStore('#/c/1', {
      uiState: new UiStateStore({
        localStorage: sharedLocal,
        sessionStorage: sessionTabB,
        autoBindUnload: false,
      }),
    })
    const tabBKeys = storeTabB.getWorkspaceTabs().strip.tabs.map((t) => t.key)
    assert.ok(tabBKeys.includes('c/1'))
    assert.ok(tabBKeys.includes('screen:notes/library'))
    assert.ok(!tabBKeys.includes('overview'), 'session-only preview tab must not leak to brand-new browser tab')
    assert.ok(!tabBKeys.includes('agent:coder'), 'standby tab must not leak to brand-new browser tab')
    assert.equal(storeTabB.getWorkspaceTabs().recentlyClosed[0]?.key, 'c/2')
    storeTabB.dispose()
  })

  it('restores last active scene on bare #/ cold boot (and skips archived or deleted conversations)', { timeout: 60_000 }, () => {
    setViewportWidth(1280)
    const sharedLocal = createMemoryUiStateStorage()
    const session = createMemoryUiStateStorage()

    // Persist active scene: c/1 + expanded right workbench
    const writer = seedAuthenticatedStore('#/c/1', {
      uiState: new UiStateStore({
        localStorage: sharedLocal,
        sessionStorage: session,
        autoBindUnload: false,
      }),
    })
    writer.actions.pinWorkspaceTab('c/1')
    writer.navActions.openRightWorkbench({ tab: 'artifacts' })
    writer.dispose()

    // Bare #/ desktop cold boot restores c/1 + expanded right workbench
    const desktopBoot = seedAuthenticatedStore('#/', {
      uiState: new UiStateStore({
        localStorage: sharedLocal,
        sessionStorage: session,
        autoBindUnload: false,
      }),
      needsHomeLanding: true,
    })
    desktopBoot.settleHomeLanding()
    assert.deepEqual(desktopBoot.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.equal(desktopBoot.getNavSlice().rightStage.activeKey, 'wb:primary:artifacts')
    assert.equal(desktopBoot.getNavSlice().rightCollapsed, false)
    assert.equal(desktopBoot.pendingHistoryMode, 'replace')
    desktopBoot.dispose()

    // Bare #/ narrow cold boot restores c/1 with right workbench intact & collapsed
    setViewportWidth(768)
    const narrowBoot = seedAuthenticatedStore('#/', {
      uiState: new UiStateStore({
        localStorage: sharedLocal,
        sessionStorage: session,
        autoBindUnload: false,
      }),
      needsHomeLanding: true,
    })
    narrowBoot.settleHomeLanding()
    assert.deepEqual(narrowBoot.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.equal(narrowBoot.getNavSlice().rightStage.activeKey, 'wb:primary:artifacts')
    assert.equal(narrowBoot.getNavSlice().rightCollapsed, true)
    narrowBoot.dispose()
    setViewportWidth(1280)

    // Bare #/ when c/1 is now ARCHIVED skips c/1 and falls back to defaultSpaceTarget('conversations')
    const archivedBoot = seedAuthenticatedStore('#/', {
      uiState: new UiStateStore({
        localStorage: sharedLocal,
        sessionStorage: session,
        autoBindUnload: false,
      }),
      needsHomeLanding: true,
      conversations: [makeConv(1, 'Alpha', { tags: archiveConversationTags([]) }), makeConv(2, 'Beta')],
    })
    archivedBoot.settleHomeLanding()
    assert.deepEqual(archivedBoot.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
    archivedBoot.dispose()
  })

  it('preserves saved right stages non-destructively on applyExternalLocation back/forward without ?right=', { timeout: 60_000 }, () => {
    setViewportWidth(1280)
    const uiState = new UiStateStore({
      localStorage: createMemoryUiStateStorage(),
      sessionStorage: createMemoryUiStateStorage(),
      autoBindUnload: false,
    })
    const store = seedAuthenticatedStore('#/c/1', { uiState })
    store.navActions.openRightWorkbench({ tab: 'artifacts' })
    store.navActions.openRightConversation(2)
    assert.equal(store.getNavSlice().rightStage.tabs.length, 2)

    // Same-tab browser back to #/c/1 (no ?right=): keeps both tabs collapsed instead of wiping!
    store.navActions.applyExternalLocation(parseLocationHash('#/c/1'))
    assert.equal(store.getNavSlice().rightStage.tabs.length, 2)
    assert.equal(store.getNavSlice().rightCollapsed, true)

    // Open screen tab with its own right stage, then browser back to #/c/1 (cross-tab, no ?right=)
    store.navActions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'library' }, { tabMode: 'pinned' })
    store.navActions.openRightWorkbench({ tab: 'files' })
    store.navActions.applyExternalLocation(parseLocationHash('#/c/1'))
    assert.equal(store.getNavSlice().rightStage.tabs.length, 2)
    assert.equal(store.getNavSlice().rightCollapsed, true)

    // Explicit closeRightStage clears all right tabs on c/1 permanently.
    store.navActions.closeRightStage()
    assert.equal(store.getNavSlice().rightStage.tabs.length, 0)
    store.dispose()
  })

  it('prunes deleted conversations (with uiState.evictScope), disabled plugins, and clears all state on logout', { timeout: 60_000 }, () => {
    setViewportWidth(1280)
    const local = createMemoryUiStateStorage()
    const session = createMemoryUiStateStorage()
    const uiState = new UiStateStore({
      localStorage: local,
      sessionStorage: session,
      autoBindUnload: false,
    })
    const store = seedAuthenticatedStore('#/c/1', { uiState })

    // Seed scoped plugin state for conv:1 and conv:2
    uiState.set({ owner: 'plugin:changes', scopeKey: 'conv:1', key: 'selection' }, 'a.ts', {
      tier: 'session',
      debounceMs: 0,
    })
    uiState.set({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, 'b.ts', {
      tier: 'session',
      debounceMs: 0,
    })

    // Build tabs & right stages referencing c/1, c/2, and plugin:plan
    store.actions.pinWorkspaceTab('c/1')
    store.navActions.openRightWorkbench({ tab: 'plugin:plan/panel' })
    store.navActions.openRightConversation(2)
    store.navActions.openTarget({ kind: 'screen', pluginId: 'plan', screenId: 'board' }, { tabMode: 'pinned' })
    store.navActions.openRightConversation(1)
    store.navActions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
    store.navActions.openRightWorkbench({ tab: 'plugin:plan/panel' })
    store.navActions.openRightConversation(1)

    // Archiving c/2 via pruneConversationFromRightStage must NOT evict conv:2 scope in uiState!
    store.navActions.pruneConversationFromRightStage(2)
    assert.equal(
      uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, '', { tier: 'session' }),
      'b.ts',
    )

    // Deleting c/1 prunes c/1 from tabs/right stages/spaceMemory AND evicts conv:1 scope in uiState!
    store.pruneDeletedConversation(1)
    store.updateLive((prev) => ({
      ...prev,
      conversations: [makeConv(2, 'Beta')],
    }))
    assert.equal(
      uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:1', key: 'selection' }, 'gone', { tier: 'session' }),
      'gone',
    )
    assert.equal(
      uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, '', { tier: 'session' }),
      'b.ts',
    )
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'c/1'))
    assert.ok(!store.getNavSlice().rightStage.tabs.some((f) => f.kind === 'conversation' && f.conversationId === 1))

    // Disabling plugin `plan` prunes `screen:plan/board` tab AND `wb@2/plugin:plan/panel` right frame!
    store.updateLive((prev) => ({
      ...prev,
      plugins: [makePlugin('notes', 'Notes', true), makePlugin('plan', 'Plan', false)],
      uiContributions: UI_CONTRIBUTIONS.filter((c) => c.pluginId !== 'plan'),
    }))
    assert.ok(!store.getWorkspaceTabs().strip.tabs.some((t) => t.key === 'screen:plan/board'))
    assert.ok(!store.getNavSlice().rightStage.tabs.some((f) => f.kind === 'workbench' && f.tab === 'plugin:plan/panel'))

    // Logout clears WorkspaceScene + all UiStateStore tiers
    assert.ok(loadWorkspaceScene(uiState) !== undefined)
    store.prepareLogoutHistoryReset()
    store.finishLogoutStateReset()
    assert.equal(loadWorkspaceScene(uiState), undefined)
    assert.equal(
      uiState.get({ owner: 'plugin:changes', scopeKey: 'conv:2', key: 'selection' }, 'cleared', { tier: 'session' }),
      'cleared',
    )
    assert.equal(local.length, 0)
    assert.equal(session.length, 0)
    store.dispose()
  })
})

describe('WorkspaceScene DOM integration: providers, PluginClientLoader scope lock, Sidebar restore, RightStageShell keep-alive', () => {
  afterEach(() => {
    cleanupDom()
  }, { timeout: 60_000 })

  it('HelmxStoreProvider mounts UiStateProvider and PluginClientLoader locks UiStateScope owner to plugin:<id>', { timeout: 60_000 }, async () => {
    setViewportWidth(1280)
    const uiState = new UiStateStore({
      localStorage: createMemoryUiStateStorage(),
      sessionStorage: createMemoryUiStateStorage(),
      autoBindUnload: false,
    })

    // Plugin attempts to spoof owner="host" inside a nested UiStateScope; lockOwner must enforce plugin:notes!
    function NestedSpoofReader() {
      const [nested, setNested] = usePersistedState<string>('nested-key', 'init', {
        tier: 'local',
        debounceMs: 0,
      })
      return (
        <button
          type="button"
          data-testid="nested-spoof-btn"
          onClick={() => setNested('spoofed')}
        >
          {nested}
        </button>
      )
    }

    function SpoofingPluginComponent() {
      const [val, setVal] = usePersistedState<string>('panel-filter', 'initial', {
        tier: 'local',
        debounceMs: 0,
      })
      return (
        <UiStateScope owner="host">
          <NestedSpoofReader />
          <button
            type="button"
            data-testid="plugin-set-btn"
            onClick={() => setVal('updated-by-plugin')}
          >
            {val}
          </button>
        </UiStateScope>
      )
    }

    seedPluginClientModule('notes', 'client.js', { NotesScreen: SpoofingPluginComponent })
    const store = makeTestStore({ uiState })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(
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
        )
      })

      const pluginBtn = host.querySelector('[data-testid="plugin-set-btn"]') as HTMLButtonElement | null
      const spoofBtn = host.querySelector('[data-testid="nested-spoof-btn"]') as HTMLButtonElement | null
      assert.ok(pluginBtn !== null)
      assert.ok(spoofBtn !== null)

      await act(async () => {
        pluginBtn.click()
        spoofBtn.click()
      })

      assert.equal(
        uiState.get({ owner: 'plugin:notes', key: 'panel-filter' }, '', { tier: 'local' }),
        'updated-by-plugin',
      )
      assert.equal(
        uiState.get({ owner: 'plugin:notes', key: 'nested-key' }, '', { tier: 'local' }),
        'spoofed',
      )
      assert.equal(
        uiState.get({ owner: 'host', key: 'nested-key' }, 'untouched', { tier: 'local' }),
        'untouched',
        'locked plugin UiStateScope must prevent writing into host namespace',
      )
    } finally {
      act(() => root.unmount())
      host.remove()
      store.dispose()
    }

    // Verify production HelmxStoreProvider also wraps children in UiStateProvider (stubbing fetch cleanly).
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ configured: true, authenticated: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch

    function HostConsumer() {
      const [flag, setFlag] = usePersistedState<string>('host-probe', 'v0', {
        tier: 'session',
        debounceMs: 0,
      })
      return (
        <button type="button" data-testid="host-probe-btn" onClick={() => setFlag('v1')}>
          {flag}
        </button>
      )
    }

    const providerUiState = new UiStateStore({
      localStorage: createMemoryUiStateStorage(),
      sessionStorage: createMemoryUiStateStorage(),
      autoBindUnload: false,
    })
    const host2 = document.createElement('div')
    document.body.appendChild(host2)
    const root2 = createRoot(host2)
    try {
      await act(async () => {
        root2.render(
          <HelmxStoreProvider uiState={providerUiState}>
            <HostConsumer />
          </HelmxStoreProvider>,
        )
      })
      const btn = host2.querySelector('[data-testid="host-probe-btn"]') as HTMLButtonElement | null
      assert.ok(btn !== null)
      await act(async () => {
        btn.click()
      })
      assert.equal(
        providerUiState.get({ owner: 'host', key: 'host-probe' }, '', { tier: 'session' }),
        'v1',
      )
    } finally {
      act(() => root2.unmount())
      host2.remove()
      globalThis.fetch = originalFetch
    }
  })

  it('Sidebar click on already-open view or settings center restores saved sp.* / sub-tab target', { timeout: 60_000 }, async () => {
    setViewportWidth(1280)
    const uiState = new UiStateStore({
      localStorage: createMemoryUiStateStorage(),
      sessionStorage: createMemoryUiStateStorage(),
      autoBindUnload: false,
    })
    const store = seedAuthenticatedStore('#/views/notes/library?sp.note=deep.md', { uiState })
    store.actions.pinWorkspaceTab('screen:notes/library')
    // Also open profiles center on templates sub-tab & pin it, then open plan/board so Sidebar renders views space
    store.navActions.openTarget(
      { kind: 'profiles', tab: 'templates', templateId: 'tpl-7' },
      { tabMode: 'pinned' },
    )
    store.navActions.openTarget({ kind: 'screen', pluginId: 'plan', screenId: 'board' })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(
          <HostStoreProviders value={store}>
            <Sidebar />
          </HostStoreProviders>,
        )
      })

      // Click Notes item in ViewNavGroup: must restore sp.note=deep.md instead of bare s/notes/library!
      const notesBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Notes'),
      )
      assert.ok(notesBtn !== undefined)
      await act(async () => {
        notesBtn.click()
      })
      assert.deepEqual(store.getPrimaryTarget(), {
        kind: 'screen',
        pluginId: 'notes',
        screenId: 'library',
        params: { note: 'deep.md' },
      })

      // Switch to models center (so Sidebar renders settings space) and click Profiles: must restore templates/tpl-7!
      await act(async () => {
        store.navActions.openTarget({ kind: 'models' })
      })
      const profilesItem = host.querySelector('.settings-nav .settings-nav-item') as HTMLElement | null
      assert.ok(profilesItem !== null)
      await act(async () => {
        profilesItem.click()
      })
      assert.deepEqual(store.getPrimaryTarget(), {
        kind: 'profiles',
        tab: 'templates',
        templateId: 'tpl-7',
      })
    } finally {
      act(() => root.unmount())
      host.remove()
      store.dispose()
    }
  })

  it('RightStageShell inline desktop collapse/expand hides without unmounting and preserves React state', { timeout: 60_000 }, async () => {
    setViewportWidth(1280)
    const uiState = new UiStateStore({
      localStorage: createMemoryUiStateStorage(),
      sessionStorage: createMemoryUiStateStorage(),
      autoBindUnload: false,
    })
    const store = seedAuthenticatedStore('#/c/1', { uiState })
    store.navActions.openTarget(
      { kind: 'screen', pluginId: 'notes', screenId: 'library', params: { note: 'keepalive.md' } },
      { split: true },
    )

    let mountCount = 0
    function StatefulRightPane() {
      const [clicks, setClicks] = useState(() => {
        mountCount += 1
        return 0
      })
      return (
        <button
          type="button"
          data-testid="right-keepalive-counter"
          onClick={() => setClicks((c) => c + 1)}
        >
          count:{clicks}
        </button>
      )
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(
          <HostStoreProviders value={store}>
            <RightStageShell
              inline
              activeConversationId={1}
              renderTargetPane={() => <StatefulRightPane />}
            />
          </HostStoreProviders>,
        )
      })

      assert.equal(mountCount, 1)
      const counter = host.querySelector('[data-testid="right-keepalive-counter"]') as HTMLButtonElement | null
      assert.ok(counter !== null)
      await act(async () => {
        counter.click()
        counter.click()
      })
      assert.equal(counter.textContent, 'count:2')

      // Collapse inline right stage: stays mounted with hidden & aria-hidden="true"
      await act(async () => {
        store.navActions.collapseRightStage()
      })
      const shell = host.querySelector('.right-stage-shell') as HTMLElement | null
      assert.ok(shell !== null)
      assert.equal(shell.hidden, true)
      assert.equal(shell.getAttribute('aria-hidden'), 'true')
      assert.equal(shell.getAttribute('data-right-collapsed'), 'true')
      const frame = host.querySelector('.right-stage-frame') as HTMLElement | null
      assert.ok(frame !== null)
      assert.equal(frame.hidden, true)

      // Expand right stage again: SAME React instance, ZERO remount, count:2 preserved!
      await act(async () => {
        store.navActions.expandRightStage()
      })
      assert.equal(shell.hidden, false)
      assert.equal(shell.getAttribute('aria-hidden'), null)
      assert.equal(mountCount, 1, 'expanding collapsed inline RightStageShell must NOT remount pane')
      const counterAfter = host.querySelector('[data-testid="right-keepalive-counter"]') as HTMLButtonElement | null
      assert.ok(counterAfter !== null)
      assert.equal(counterAfter.textContent, 'count:2')
    } finally {
      act(() => root.unmount())
      host.remove()
      store.dispose()
    }
  })

  it('saveWorkspaceScene writes local baseline before session exact scene and loadWorkspaceScene prefers session', { timeout: 60_000 }, () => {
    const local = createMemoryUiStateStorage()
    const session = createMemoryUiStateStorage()
    const uiState = new UiStateStore({
      localStorage: local,
      sessionStorage: session,
      autoBindUnload: false,
    })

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
      spaceMemory: { conversations: { kind: 'conversation', conversationId: 1 } },
    })

    // Fresh store reading session+local gets exact session scene (with preview c/2)
    const freshSameTab = new UiStateStore({
      localStorage: local,
      sessionStorage: session,
      autoBindUnload: false,
    })
    const sessionScene = loadWorkspaceScene(freshSameTab)
    assert.deepEqual(sessionScene?.tabs.map((t) => t.key), ['c/1', 'c/2'])
    assert.equal(sessionScene?.activeKey, 'c/2')

    // Fresh store with empty session gets durable local baseline (only pinned c/1)
    const freshNewTab = new UiStateStore({
      localStorage: local,
      sessionStorage: createMemoryUiStateStorage(),
      autoBindUnload: false,
    })
    const localScene = loadWorkspaceScene(freshNewTab)
    assert.deepEqual(localScene?.tabs.map((t) => t.key), ['c/1'])
    assert.equal(localScene?.activeKey, 'c/1')

    // Verify canonical address & zero legacy key
    assert.equal(WORKSPACE_SCENE_ADDRESS.owner, 'host')
    assert.equal(WORKSPACE_SCENE_ADDRESS.key, 'workspace-scene')
    assert.equal(formatLocationHash(parseLocationHash('#/c/1')), '#/c/1')
    assert.equal(rightStageFrameKey({ kind: 'workbench', conversationId: 1, tab: 'artifacts' }), 'wb:1:artifacts')
  })

  it('persists, hydrates, and prunes quickEntry screen spaceMemory entries alongside base spaces', { timeout: 60_000 }, () => {
    const local = createMemoryUiStateStorage()
    const session = createMemoryUiStateStorage()
    const uiState = new UiStateStore({
      localStorage: local,
      sessionStorage: session,
      autoBindUnload: false,
    })

    saveWorkspaceScene(uiState, {
      workspaceTabs: createEmptyWorkspaceTabsState(),
      tabRightMemory: new Map(),
      spaceMemory: {
        views: { kind: 'screen', pluginId: 'plan', screenId: 'board' },
        'screen:notes/library': {
          kind: 'screen',
          pluginId: 'notes',
          screenId: 'library',
          params: { vault: 'work', path: 'spec.md' },
        },
      },
    })

    const fresh = new UiStateStore({
      localStorage: local,
      sessionStorage: createMemoryUiStateStorage(),
      autoBindUnload: false,
    })
    const loaded = loadWorkspaceScene(fresh)
    assert.equal(loaded?.spaceMemory['screen:notes/library'], 'views/notes/library?sp.path=spec.md&sp.vault=work')
    const hydrated = hydrateSpaceMemoryFromScene(loaded)
    assert.deepEqual(hydrated['screen:notes/library'], {
      kind: 'screen',
      pluginId: 'notes',
      screenId: 'library',
      params: { path: 'spec.md', vault: 'work' },
    })
    assert.deepEqual(hydrated.views, { kind: 'screen', pluginId: 'plan', screenId: 'board' })
  })

  it('validates and restores multi-doc screen tab keys and companion right stages before screens catalog loads', { timeout: 60_000 }, () => {
    const docKey = 'screen:notes/library?path=inbox%2Fwelcome.md&vault=work'
    const rawSnapshot = {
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
        {
          // Mismatched param value must be rejected structurally
          key: 'screen:notes/library?path=other.md',
          label: 'Mismatch',
          targetToken: 'views/notes/library?sp.path=inbox%2Fwelcome.md',
        },
      ],
      mru: [docKey],
      spaceMemory: {
        'screen:notes/library': 'views/notes/library?sp.path=inbox%2Fwelcome.md&sp.vault=work',
      },
      recentlyClosed: [
        {
          key: 'screen:notes/library?path=closed.md&vault=work',
          label: 'Closed Note',
          targetToken: 'views/notes/library?sp.path=closed.md&sp.vault=work',
        },
      ],
    }

    const parsed = parseWorkspaceSceneSnapshot(rawSnapshot)
    assert.ok(parsed !== undefined)
    assert.deepEqual(parsed.tabs.map((t) => t.key), [docKey], 'keeps valid multi-doc key and drops mismatched key')
    assert.equal(parsed.tabs[0]?.label, 'Welcome Note')
    assert.equal(parsed.recentlyClosed[0]?.key, 'screen:notes/library?path=closed.md&vault=work')

    // resolveBootSceneFromUrl matches the persisted doc tab and restores its companion right stage
    const bootLoc = parseLocationHash('#/views/notes/library?sp.vault=work&sp.path=inbox%2Fwelcome.md')
    const bootRes = resolveBootSceneFromUrl(bootLoc, parsed, { inlineDesktop: true })
    assert.equal(bootRes.rightStage.activeKey, 'wb:primary:artifacts')
    assert.equal(bootRes.rightCollapsed, true, 'URL without ?right= preserves saved doc tab right stage collapsed')
    assert.equal(bootRes.tabRightMemory.get(docKey)?.stage.activeKey, 'wb:primary:artifacts')
  })
})
