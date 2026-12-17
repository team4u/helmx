/**
 * End-to-end client persistence tests across all five built-in plugins migrated onto
 * `@helmx/ui`'s `usePersistedState` + `<UiStateScope>` (`notes`, `changes`, `swarm`, `plan`, `workflow`).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { act, useState } from 'react'
import type { ConversationSummary, PluginSummary, ScreenProps, WorkbenchPanelProps } from '@helmx/protocol/browser'
import type { MarkdownViewProps, PluginClientHostPort, PluginSessionDocKey, PluginSessionDocState } from '@helmx/plugin-client'
import type { HelmxLocale, MarkdownEditorLoader, UiStateStorageLike, UiStateStore as UiStateStoreType } from '@helmx/ui'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, createMemoryStorage, ensureHappyDom, mustQuery, settle, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const { ScreenHostContext, UiStateProvider, UiStateScope, UiStateStore } = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')
const { PluginClientContext, PluginClientHostContext, ScreenParamsContext } = HelmxPluginClient
const { importCompiledPluginClient, mountPluginNamespaceGlobals } = await import('./helpers/plugin-namespace.js')

const e = React.createElement
const CLIENT_ROOTS = {
  notes: fileURLToPath(new URL('../../plugins/src/notes/client', import.meta.url)),
  changes: fileURLToPath(new URL('../../plugins/src/changes/client', import.meta.url)),
  swarm: fileURLToPath(new URL('../../plugins/src/swarm/client', import.meta.url)),
  plan: fileURLToPath(new URL('../../plugins/src/plan/client', import.meta.url)),
  workflow: fileURLToPath(new URL('../../plugins/src/workflow/client', import.meta.url)),
} as const

const makeConv = (id: number, overrides?: Partial<ConversationSummary>) =>
  makeConversation(id, { title: `Conversation #${id}`, profileId: 'assistant', cwd: '/repo', model: 'openai/gpt-5', completionSeq: 1, createdAt: 1_700_000_000_000 + id, updatedAt: 1_700_000_000_000 + id, ...overrides })

interface HostHarnessOptions {
  pluginId: string; locale?: HelmxLocale; conversations?: ConversationSummary[]; plugins?: PluginSummary[]
  docs?: Record<string, unknown>; sessionDocs?: Record<string, PluginSessionDocState>
  onAction?: (pluginId: string, actionId: string, input: Record<string, unknown>, conversationId?: number) => unknown | Promise<unknown>
}

function createHostPortAndCtx(options: HostHarnessOptions) {
  const docs = new Map<string, unknown>(Object.entries(options.docs ?? {}))
  const sessionDocs = new Map<string, PluginSessionDocState>(Object.entries(options.sessionDocs ?? {}))
  const docListeners = new Set<() => void>()
  const sessionDocListeners = new Set<() => void>()
  const base = createBuiltinHostHarness({
    pluginId: options.pluginId, locale: options.locale, conversations: options.conversations,
    plugins: options.plugins ?? [makePlugin({ id: options.pluginId, name: { en: options.pluginId, 'zh-CN': options.pluginId }, version: '0.1.0' })],
    onAction: options.onAction,
  })
  const defaultReady: PluginSessionDocState = { hasValue: false, deleted: false, connected: true, value: undefined }
  const sessionKey = (k: PluginSessionDocKey) => `${k.pluginId}/${k.docName}/${k.conversationId}`

  const port: PluginClientHostPort = {
    ...base.port,
    getPluginDocValue: (docKey) => docs.has(docKey) ? docs.get(docKey) : docs.get(docKey.slice(docKey.indexOf('/') + 1)),
    subscribePluginDoc: (_k, cb) => { docListeners.add(cb); return () => void docListeners.delete(cb) },
    ensurePluginDoc: async (_p, docName) => docs.get(docName),
    getPluginSessionDoc: async (p, docName, convId) => sessionDocs.get(`${p}/${docName}/${convId}`)?.value,
    subscribeSessionDoc: (_k, cb) => { sessionDocListeners.add(cb); return () => void sessionDocListeners.delete(cb) },
    getSessionDocState: (k) => sessionDocs.get(sessionKey(k)) ?? defaultReady,
    fetchPluginRoute: async () => new Response('', { status: 404 }),
    conversationActivityLine: () => null,
    markdown: { view: ({ text, className }: MarkdownViewProps) => e('div', { className: className ?? 'test-md' }, text), codeBlock: ({ code }: { code: string }) => e('pre', null, code) },
  }
  const ctx = {
    ...base.ctx,
    fetchRoute: async (routePath: string, init?: RequestInit) => port.fetchPluginRoute!(options.pluginId, routePath, init),
    getPluginDoc: async (docName: string) => docs.get(docName),
    getPluginSessionDoc: async (docName: string, opts?: { conversationId?: number; pluginId?: string }) =>
      sessionDocs.get(`${opts?.pluginId ?? options.pluginId}/${docName}/${opts?.conversationId}`)?.value,
  }
  return {
    port, ctx, actionCalls: base.logs.actions, notices: base.logs.notices,
    setSessionDoc: (pluginId: string, docName: string, convId: number, state: PluginSessionDocState) => {
      sessionDocs.set(`${pluginId}/${docName}/${convId}`, state)
      for (const cb of sessionDocListeners) cb()
    },
  }
}

async function withPluginUiState<T>(
  opts: HostHarnessOptions & { localStorage: UiStateStorageLike; sessionStorage: UiStateStorageLike; element: React.ReactElement },
  fn: (ctx: { host: HTMLElement; store: UiStateStoreType; harness: ReturnType<typeof createHostPortAndCtx> }) => T | Promise<T>,
): Promise<T> {
  const store = new UiStateStore({ localStorage: opts.localStorage, sessionStorage: opts.sessionStorage, autoBindUnload: false })
  const harness = createHostPortAndCtx(opts)
  try {
    return await withMountedRoot(
      e(UiStateProvider, { store },
        e(UiStateScope, { owner: `plugin:${opts.pluginId}`, lockOwner: true },
          e(PluginClientHostContext.Provider, { value: harness.port },
            e(PluginClientContext.Provider, { value: harness.ctx }, opts.element)))),
      async ({ host }) => { await settle(); return fn({ host, store, harness }) },
    )
  } finally { store.dispose() }
}

const withTempStore = (localStorage: UiStateStorageLike, sessionStorage: UiStateStorageLike, fn: (store: UiStateStoreType) => void) => {
  const store = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
  try { fn(store) } finally { store.dispose() }
}

let loaded: {
  NotesLibraryScreen: (p: Partial<ScreenProps> & { inlineDrawer?: boolean; editorLoader?: MarkdownEditorLoader; autoSaveDelayMs?: number }) => React.ReactElement
  ChangesWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  SwarmWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  PlanWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  WorkflowLibraryScreen: (p: ScreenProps & { inlineDrawer?: boolean }) => React.ReactElement
  WorkflowWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
}

describe('plugins-view-state-persistence', () => {
  beforeAll(async () => {
    mountPluginNamespaceGlobals({ ...HelmxPluginClient })
    const [notesMod, changesMod, swarmMod, planMod, wfLibMod, wfWbMod] = await Promise.all([
      importCompiledPluginClient('builtin:notes', CLIENT_ROOTS.notes, 'screen.tsx'),
      importCompiledPluginClient('builtin:changes', CLIENT_ROOTS.changes, 'workbench.tsx'),
      importCompiledPluginClient('builtin:swarm', CLIENT_ROOTS.swarm, 'index.tsx'),
      importCompiledPluginClient('builtin:plan', CLIENT_ROOTS.plan, 'index.tsx'),
      importCompiledPluginClient('builtin:workflow', CLIENT_ROOTS.workflow, 'library.tsx'),
      importCompiledPluginClient('builtin:workflow', CLIENT_ROOTS.workflow, 'workbench.tsx'),
    ])
    loaded = {
      NotesLibraryScreen: notesMod['NotesLibraryScreen'] as typeof loaded.NotesLibraryScreen,
      ChangesWorkbenchPanel: changesMod['ChangesWorkbenchPanel'] as typeof loaded.ChangesWorkbenchPanel,
      SwarmWorkbenchPanel: swarmMod['SwarmWorkbenchPanel'] as typeof loaded.SwarmWorkbenchPanel,
      PlanWorkbenchPanel: planMod['PlanWorkbenchPanel'] as typeof loaded.PlanWorkbenchPanel,
      WorkflowLibraryScreen: wfLibMod['WorkflowLibraryScreen'] as typeof loaded.WorkflowLibraryScreen,
      WorkflowWorkbenchPanel: wfWbMod['WorkflowWorkbenchPanel'] as typeof loaded.WorkflowWorkbenchPanel,
    }
  })

  beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear() })

  test('builtin:notes: expandedDirs & active-vault (local), search query (session), split isolation, in-memory-only drafts', async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()
    const sourceFallbackLoader: MarkdownEditorLoader = { load: async () => { throw new Error('force-source-editor-for-test') }, reset: () => {} }
    const baseIndex = {
      vaultDir: '/vault',
      notes: [
        { path: 'topics/overview.md', title: 'Vault Overview', excerpt: 'Primary note excerpt', tags: ['guide'], modifiedAt: 1_700_000_200_000, size: 120, folder: 'topics' },
        { path: 'inbox/quick.md', title: 'Quick Capture', excerpt: 'Inbox note', tags: ['inbox'], modifiedAt: 1_700_000_100_000, size: 80, folder: 'inbox' },
      ],
      tree: [
        { name: 'inbox', path: 'inbox', kind: 'dir', count: 1, children: [{ name: 'quick.md', path: 'inbox/quick.md', kind: 'file', title: 'Quick Capture' }] },
        { name: 'topics', path: 'topics', kind: 'dir', count: 1, children: [{ name: 'overview.md', path: 'topics/overview.md', kind: 'file', title: 'Vault Overview' }] },
      ],
      tags: [{ tag: 'guide', count: 1 }, { tag: 'inbox', count: 1 }],
    }
    const serverOverviewContent = '# Vault Overview\n\nOriginal server body.'

    const withNotes = async <T,>(
      opts: { initialParams?: Record<string, string>; isSplit?: boolean; session?: UiStateStorageLike },
      fn: (m: { stageHost: HTMLElement; sidebarSlot: HTMLElement | null; store: UiStateStoreType }) => T | Promise<T>,
    ): Promise<T> => {
      const sidebarSlot = opts.isSplit === true ? null : document.createElement('div')
      if (sidebarSlot) { sidebarSlot.className = 'sidebar-plugin-slot'; document.body.appendChild(sidebarSlot) }
      function Wrapper() {
        const [params, setParamsState] = useState<Record<string, string>>(opts.initialParams ?? {})
        const setParams = (patch: Record<string, string | undefined>) => setParamsState((prev) => {
          const next = { ...prev }
          for (const [k, v] of Object.entries(patch)) { if (!v) delete next[k]; else next[k] = v }
          return next
        })
        return e(ScreenHostContext.Provider, { value: sidebarSlot ? { hosted: true, sidebarSlot, sidebarPluginId: 'builtin:notes' } : { hosted: false } },
          e(ScreenParamsContext.Provider, { value: { isSplit: opts.isSplit === true, params, setParams } },
            e(loaded.NotesLibraryScreen, { pluginId: 'builtin:notes', screenId: 'library', isSplit: opts.isSplit === true, params, setParams, inlineDrawer: true, editorLoader: sourceFallbackLoader, autoSaveDelayMs: 60_000 })))
      }
      try {
        return await withPluginUiState({
          pluginId: 'builtin:notes', localStorage, sessionStorage: opts.session ?? sessionStorage, docs: { meta: { rev: 1 } },
          onAction: (_p, actionId, input) => {
            if (actionId === 'index') return structuredClone(baseIndex)
            if (actionId === 'read') {
              const p = String(input['path'] ?? '')
              return p === 'topics/overview.md'
                ? { path: p, title: 'Vault Overview', content: serverOverviewContent, body: serverOverviewContent, tags: ['guide'], modifiedAt: 1_700_000_200_000, size: serverOverviewContent.length, sha256: 'sha-overview-1' }
                : { path: p, title: 'Quick Capture', content: '# Quick Capture\n\nInbox text.', body: '# Quick Capture\n\nInbox text.', tags: ['inbox'], modifiedAt: 1_700_000_100_000, size: 32, sha256: 'sha-quick-1' }
            }
            return {}
          },
          element: e(Wrapper),
        }, ({ host, store }) => fn({ stageHost: host, sidebarSlot, store }))
      } finally { sidebarSlot?.remove() }
    }

    const notesKey = (key: string) => ({ owner: 'plugin:builtin:notes', key })
    await withNotes({}, async ({ stageHost, sidebarSlot, store }) => {
      await actClick(sidebarSlot!.querySelector('.notes-tree-dir-row .notes-tree-chevron'))
      assert.ok(store.get<string[]>(notesKey('expanded-dirs'), [], { tier: 'local' }).includes('inbox'))

      await actClick([...stageHost.querySelectorAll<HTMLButtonElement>('.notes-card-main')].find((b) => (b.textContent ?? '').includes('Vault Overview')))
      await settle()
      await actClick(buttonByText(stageHost, 'Edit'))
      await waitForCondition(() => stageHost.querySelector('textarea') !== null)
      await actType(stageHost.querySelector('textarea'), '# Vault Overview\n\nEphemeral unsaved draft', { dispatchChange: true })
      await actType(sidebarSlot!.querySelector('input'), 'Quick', { dispatchChange: true })
      assert.equal([...localStorage.data.keys()].some((k) => k.includes('edit-draft')), false)
    })

    await withNotes({ isSplit: true, initialParams: { vault: 'work' } }, ({ stageHost, store }) => {
      assert.ok(!stageHost.querySelector('.notes-tabstrip') && store.get<string>(notesKey('active-vault'), 'default', { tier: 'local' }) === 'default')
    })
    await withNotes({ initialParams: { path: 'topics/overview.md' } }, ({ stageHost, sidebarSlot, store }) => {
      assert.ok(!stageHost.querySelector('textarea') && /Original server body\./.test(stageHost.textContent ?? ''))
      assert.equal(sidebarSlot!.querySelector<HTMLInputElement>('input')!.value, 'Quick')
      assert.ok(store.get<string[]>(notesKey('expanded-dirs'), [], { tier: 'local' }).includes('inbox'))
    })
    await withNotes({ initialParams: { vault: 'work' } }, ({ store }) => {
      assert.equal(store.get<string>(notesKey('active-vault'), 'default', { tier: 'local' }), 'work')
    })
    await withNotes({ session: createMemoryStorage() }, ({ sidebarSlot, store }) => {
      assert.equal(sidebarSlot!.querySelector<HTMLInputElement>('input')!.value, '')
      assert.ok(store.get<string[]>(notesKey('expanded-dirs'), [], { tier: 'local' }).includes('inbox'))
      assert.equal(store.get<string>(notesKey('active-vault'), 'default', { tier: 'local' }), 'work')
    })
  })

  test('builtin:changes: per-conversation selection & search persist across remount, deep-link params take precedence, and evictScope clears them', async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()
    const conv10 = makeConv(10)
    const manyFiles = Array.from({ length: 9 }, (_, i) => ({ path: `src/file-${i}.ts`, status: 'M' as const, additions: i + 1, deletions: 0, binary: false, untracked: false }))
    const makeSummaryResult = (scope: string) => ({
      isGitRepo: true, nodeId: 'local', cwd: '/repo', repoRoot: '/repo', currentBranch: 'main', currentHead: 'abc1234',
      upstream: 'origin/main', commitsAheadOfUpstream: 1, commitsBehindUpstream: 0, diffBase: scope === 'unpushed' ? 'upstream' : 'HEAD', scope,
      commits: [{ oid: 'abc1234', shortOid: 'abc1234', subject: 'feat: test', author: 'dev', committedAt: 1_700_000_000_000 }],
      commitsTruncated: false, summary: { totalFiles: manyFiles.length, additions: 10, deletions: 2, untrackedCount: 0, dirtyFileCount: manyFiles.length },
      files: manyFiles, filesTruncated: false,
    })

    const withChanges = <T,>(opts: { conv: ConversationSummary; params?: Record<string, unknown> }, fn: (ctx: { host: HTMLElement; store: UiStateStoreType; harness: ReturnType<typeof createHostPortAndCtx> }) => T | Promise<T>) =>
      withPluginUiState({
        pluginId: 'builtin:changes', localStorage, sessionStorage, conversations: [conv10, makeConv(20)], docs: { worktrees: { worktrees: [] } },
        onAction: (_p, a, inp) => a === 'inspect_workspace'
          ? makeSummaryResult(String(inp['scope'] ?? 'working'))
          : a === 'inspect_workspace_file'
            ? { path: String(inp['filePath'] ?? 'src/file-0.ts'), status: 'M', binary: false, untracked: false, truncated: false, additions: 1, deletions: 0, hunks: [] }
            : {},
        element: e(loaded.ChangesWorkbenchPanel, { conversation: opts.conv, ...(opts.params ? { params: opts.params } : {}) }),
      }, fn)

    await withChanges({ conv: conv10 }, async ({ host, store }) => {
      await actClick([...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => (b.textContent ?? '').includes('Unpushed')))
      await settle()
      await actClick(buttonByText(host, 'file-4.ts'))
      await settle()
      await actType(host.querySelector('input'), 'file-4', { dispatchChange: true })

      assert.deepEqual(store.get({ owner: 'plugin:builtin:changes', key: 'workbench-selection', scopeKey: 'conv:10' }, null, { tier: 'session' }), { worktreeScope: 'all', workspaceScope: 'unpushed', file: 'src/file-4.ts' })
      assert.equal(localStorage.data.size, 0)
      assert.equal(store.get({ owner: 'plugin:builtin:changes', key: 'workbench-search', scopeKey: 'conv:10' }, '', { tier: 'session' }), 'file-4')
    })

    await withChanges({ conv: conv10 }, ({ host, harness }) => {
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'unpushed'))
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'inspect_workspace_file' && c.input['filePath'] === 'src/file-4.ts'))
      assert.equal(host.querySelector<HTMLInputElement>('input')?.value, 'file-4')
    })

    await withChanges({ conv: conv10, params: { scope: 'since', base: 'deadbee', file: 'src/file-7.ts' } }, ({ harness }) => {
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'since' && c.input['baseCommit'] === 'deadbee'))
      assert.equal(harness.actionCalls.some((c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'unpushed'), false)
    })

    withTempStore(localStorage, sessionStorage, (s) => {
      s.evictScope('conv:10')
      assert.equal(s.has({ owner: 'plugin:builtin:changes', key: 'workbench-selection', scopeKey: 'conv:10' }, { tier: 'session' }), false)
    })
    await withChanges({ conv: conv10 }, ({ harness }) => assert.ok(harness.actionCalls.some((c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'working')))
  })

  test('builtin:swarm: selectedGroupId & historyExpanded persist per conversation and yield to explicit params', async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()
    const conv50 = makeConv(50, { title: 'Coordinator 50', tags: ['swarm-coordinator'] })
    const makeBoard = (id: string, title: string, status: 'active' | 'closed', n: number) => ({
      group: { id, title, objective: `Goal for ${id}`, status, coordinatorConversationId: 50, activeWorkerCount: status === 'active' ? 1 : 0, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_100_000, headSeq: n },
      headline: { text: `Headline for ${id}`, tone: 'info', kind: 'normal' },
      members: [{ name: 'worker-a', conversationId: 61, profileId: 'coder', access: 'readwrite', isolation: 'inherit', nodeId: 'local', cwd: '/repo', lifecycle: status === 'active' ? 'active' : 'archived', readCursorSeq: n, pendingWakeupSeq: 0, lastPostSeq: n, liveState: 'idle', createdAt: 1_700_000_000_000 }],
      posts: Array.from({ length: n }, (_, i) => ({ seq: i + 1, groupId: id, from: 'worker-a', to: ['coordinator'], resolvedTargets: ['coordinator'], wake: false, kind: 'comment', refs: [], body: `Post body #${i + 1} in ${id}`, createdAt: 1_700_000_000_000 + (i + 1) * 1000 })),
      activeWorkingMembers: [],
    })
    const activeBoard = makeBoard('grp-active', 'Active Sprint', 'active', 2)
    const closedBoard = makeBoard('grp-closed', 'Closed Archive', 'closed', 8)
    const swarmIndex = {
      workers: [{ conversationId: 61, coordinatorConversationId: 50, profileId: 'coder', groupId: 'grp-active', name: 'worker-a', createdAt: 1_700_000_000_000 }],
      groups: [
        { id: 'grp-active', title: 'Active Sprint', status: 'active', coordinatorConversationId: 50, activeWorkerCount: 1, headSeq: 2, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_200_000 },
        { id: 'grp-closed', title: 'Closed Archive', status: 'closed', coordinatorConversationId: 50, activeWorkerCount: 0, headSeq: 8, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_100_000 },
      ],
    }

    const withSwarm = <T,>(opts: { conv: ConversationSummary; params?: Record<string, unknown> }, fn: (ctx: { host: HTMLElement; store: UiStateStoreType }) => T | Promise<T>) =>
      withPluginUiState({
        pluginId: 'builtin:swarm', localStorage, sessionStorage, conversations: [conv50, makeConv(51, { title: 'Coordinator 51', tags: ['swarm-coordinator'] }), makeConv(61, { title: 'worker-a' })],
        docs: { index: swarmIndex },
        sessionDocs: { 'builtin:swarm/board-state/50': { hasValue: true, deleted: false, connected: true, value: activeBoard } },
        onAction: (_p, a, inp) => a === 'board_status' ? (inp['groupId'] === 'grp-closed' ? closedBoard : activeBoard) : a === 'board_read' ? { posts: (inp['groupId'] === 'grp-closed' ? closedBoard : activeBoard).posts } : {},
        element: e(loaded.SwarmWorkbenchPanel, { conversation: opts.conv, ...(opts.params ? { params: opts.params } : {}) }),
      }, fn)

    await withSwarm({ conv: conv50, params: { groupId: 'grp-closed' } }, async ({ host, store }) => {
      await waitForCondition(() => (host.textContent ?? '').includes('Closed Archive'))
      assert.equal((host.textContent ?? '').includes('Post body #1 in grp-closed'), false)
      await actClick(buttonByText(host, 'Show full record'))
      await settle()
      assert.ok((host.textContent ?? '').includes('Post body #1 in grp-closed'))
      assert.deepEqual(store.get({ owner: 'plugin:builtin:swarm', key: 'workbench-state', scopeKey: 'conv:50' }, null, { tier: 'session' }), { selectedGroupId: 'grp-closed', historyExpanded: true })
      assert.equal(localStorage.data.size, 0)
    })

    await withSwarm({ conv: conv50 }, async ({ host }) => {
      await waitForCondition(() => (host.textContent ?? '').includes('Post body #1 in grp-closed'))
      assert.match(host.textContent ?? '', /Closed Archive/)
    })
    withTempStore(localStorage, sessionStorage, (s) => {
      assert.deepEqual(s.get({ owner: 'plugin:builtin:swarm', key: 'workbench-state', scopeKey: 'conv:51' }, { historyExpanded: false }, { tier: 'session' }), { historyExpanded: false })
    })
    await withSwarm({ conv: conv50, params: { groupId: 'grp-active' } }, ({ host }) => assert.match(host.textContent ?? '', /Active Sprint/))
    withTempStore(localStorage, sessionStorage, (s) => {
      s.evictScope('conv:50')
      assert.equal(s.has({ owner: 'plugin:builtin:swarm', key: 'workbench-state', scopeKey: 'conv:50' }, { tier: 'session' }), false)
    })
  })

  test('builtin:plan: viewMode persists per conversation in local tier, editing draft stays in-memory only, and evictScope clears it', async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()
    const [conv70, conv71] = [makeConv(70), makeConv(71)]
    const readyDoc: PluginSessionDocState = {
      hasValue: true, deleted: false, connected: true,
      value: {
        mode: 'planning', awaitingApproval: false,
        draft: { title: 'Plan v2', markdown: '# Step 1\nUpdated line', version: 2, updatedAt: 1_700_000_002_000 },
        previousDraft: { title: 'Plan v1', markdown: '# Step 1\nOld line', version: 1, updatedAt: 1_700_000_000_000 },
      },
    }
    const withPlan = <T,>(opts: { conv: ConversationSummary; initialDocState: PluginSessionDocState; session?: UiStateStorageLike }, fn: (ctx: { host: HTMLElement; store: UiStateStoreType; harness: ReturnType<typeof createHostPortAndCtx> }) => T | Promise<T>) =>
      withPluginUiState({
        pluginId: 'builtin:plan', localStorage, sessionStorage: opts.session ?? sessionStorage, conversations: [conv70, conv71],
        sessionDocs: { [`builtin:plan/plan/${opts.conv.id}`]: opts.initialDocState },
        element: e(loaded.PlanWorkbenchPanel, { conversation: opts.conv }),
      }, fn)

    await withPlan({ conv: conv70, initialDocState: readyDoc }, async ({ host, store }) => {
      await actClick(host.querySelectorAll('.plan-view-bar [role="tab"]')[1])
      assert.ok(host.querySelector('.plan-diff-view') !== null)
      assert.equal(store.get({ owner: 'plugin:builtin:plan', key: 'view-mode', scopeKey: 'conv:70' }, 'preview', { tier: 'local' }), 'diff')
      assert.equal(sessionStorage.data.size, 0)
    })
    await withPlan({ conv: conv70, initialDocState: { hasValue: false, deleted: false, connected: false, value: undefined }, session: createMemoryStorage() }, async ({ host, harness }) => {
      await act(async () => harness.setSessionDoc('builtin:plan', 'plan', 70, readyDoc))
      assert.ok(host.querySelector('.plan-diff-view') !== null)
      await actClick(buttonByText(host, 'Edit'))
      await actType(host.querySelector<HTMLInputElement>('.plan-editor input'), 'Ephemeral In-Memory Edit', { dispatchChange: true })
      assert.equal([...localStorage.data.keys()].some((k) => k.includes('edit-draft')), false)
    })
    await withPlan({ conv: conv70, initialDocState: readyDoc }, async ({ host, store }) => {
      assert.ok(host.querySelector('.plan-editor') === null)
      await actClick(host.querySelectorAll('.plan-view-bar [role="tab"]')[1])
      assert.ok(host.querySelector('.plan-diff-view') !== null)
      await act(async () => store.evictScope('conv:70'))
      assert.ok(host.querySelector('.plan-markdown') !== null)
    })
    await withPlan({ conv: conv71, initialDocState: readyDoc }, ({ host }) => assert.ok(host.querySelector('.plan-markdown') !== null))
  })

  test('builtin:workflow: library filters persist in local tier (primary vs split) and workbench expanded runs persist per conversation in session tier', async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()

    const withLibrary = <T,>(opts: { isSplit: boolean; session?: UiStateStorageLike }, fn: (ctx: { host: HTMLElement; store: UiStateStoreType; harness: ReturnType<typeof createHostPortAndCtx> }) => T | Promise<T>) =>
      withPluginUiState({
        pluginId: 'builtin:workflow', localStorage, sessionStorage: opts.session ?? sessionStorage, docs: { 'runs-signal': { rev: 1, runningCount: 0 } },
        onAction: (_p, a) => (a === 'list' ? { workflows: [] } : a === 'runs' ? { runs: [] } : {}),
        element: e(loaded.WorkflowLibraryScreen, { pluginId: 'builtin:workflow', screenId: 'library', isSplit: opts.isSplit, params: { tab: 'runs' }, setParams: () => {}, inlineDrawer: true }),
      }, fn)

    await withLibrary({ isSplit: false }, async ({ host, store }) => {
      await actClick([...host.querySelectorAll<HTMLButtonElement>('.wf-runs-filter-bar [role="tab"]')].find((b) => (b.textContent ?? '').includes('Standalone')))
      await settle()
      await actClick(host.querySelector('.wf-runs-status-select button[role="combobox"]'))
      await actClick([...host.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => /failed/i.test(el.textContent ?? '')))
      await settle()
      assert.equal(store.get({ owner: 'plugin:builtin:workflow', key: 'runs-mode-filter', scopeKey: 'primary' }, 'all', { tier: 'local' }), 'standalone')
      assert.equal(store.get({ owner: 'plugin:builtin:workflow', key: 'runs-status-filter', scopeKey: 'primary' }, 'all', { tier: 'local' }), 'failed')
    })

    await withLibrary({ isSplit: false, session: createMemoryStorage() }, ({ harness }) => {
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'runs' && c.input['standalone'] === true && c.input['status'] === 'failed'))
    })

    withTempStore(localStorage, sessionStorage, (s) => {
      s.set({ owner: 'plugin:builtin:workflow', key: 'runs-mode-filter', scopeKey: 'split' }, 'invalid-mode' as unknown as string, { tier: 'local' })
      s.set({ owner: 'plugin:builtin:workflow', key: 'runs-status-filter', scopeKey: 'split' }, 'invalid-status' as unknown as string, { tier: 'local' })
    })
    await withLibrary({ isSplit: true }, ({ harness }) => {
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'runs' && c.input['standalone'] === undefined && c.input['status'] === undefined))
    })

    const conv80 = makeConv(80)
    const makeRun = (id: string, name: string, createdAt: number, nodeLabel: string) => ({
      id, name, conversationId: 80, kind: 'workflow', status: 'completed', createdAt, updatedAt: createdAt + 100, settledAt: createdAt + 100,
      hasResult: true, result: `${name} finished cleanly`, nodes: [{ id: 'n1', kind: 'action', status: 'done', label: nodeLabel }],
    })
    const runs80 = [makeRun('wf_done_a', 'Build pipeline A', 100, 'step-a'), makeRun('wf_done_b', 'Build pipeline B', 50, 'step-b')]
    const wbSession = createMemoryStorage()
    const withWb = <T,>(session: UiStateStorageLike, fn: (ctx: { host: HTMLElement; store: UiStateStoreType }) => T | Promise<T>) =>
      withPluginUiState({
        pluginId: 'builtin:workflow', localStorage: createMemoryStorage(), sessionStorage: session, conversations: [conv80],
        sessionDocs: { 'builtin:workflow/runs/80': { hasValue: true, deleted: false, connected: true, value: { runs: runs80 } } },
        element: e(loaded.WorkflowWorkbenchPanel, { conversation: conv80 }),
      }, fn)

    await withWb(wbSession, async ({ host }) => {
      const toggleA = mustQuery<HTMLButtonElement>(host, '[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')
      assert.equal(toggleA.getAttribute('aria-expanded'), 'false')
      await actClick(toggleA)
      assert.equal(toggleA.getAttribute('aria-expanded'), 'true')
      await actClick([...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').includes('Expand') && b.closest('[data-run-id="wf_done_a"]') !== null))
      assert.ok(host.querySelector('[data-run-id="wf_done_a"] .wf-result-markdown') !== null)
    })

    await withWb(wbSession, async ({ host, store }) => {
      assert.equal(host.querySelector('[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'), 'true')
      assert.equal(host.querySelector('[data-run-id="wf_done_b"] .helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'), 'false')
      assert.ok(host.querySelector('[data-run-id="wf_done_a"] .wf-result-markdown') !== null)
      await act(async () => store.evictScope('conv:80'))
      assert.equal(host.querySelector('[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'), 'false')
    })

    await withWb(createMemoryStorage(), ({ host }) => {
      assert.equal(host.querySelector('[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'), 'false')
    })
  })
})
