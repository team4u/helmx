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
import type {
  ConversationSummary,
  PluginClientContext as PluginClientContextType,
  PluginSummary,
  ScreenProps,
  WorkbenchPanelProps,
} from '@helmx/protocol/browser'
import type {
  MarkdownViewProps,
  PluginClientHostPort,
  PluginSessionDocKey,
  PluginSessionDocState,
} from '@helmx/plugin-client'
import type { HelmxLocale, MarkdownEditorLoader, UiStateStorageLike, UiStateStore as UiStateStoreType } from '@helmx/ui'
import {
  actClick,
  actType,
  buttonByText,
  createMemoryStorage,
  ensureHappyDom,
  settle,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()

const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')
const { ScreenHostContext, UiStateProvider, UiStateScope, UiStateStore, resolveLocalizedText } = HelmxUi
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
  makeConversation(id, {
    title: `Conversation #${id}`,
    profileId: 'assistant',
    cwd: '/repo',
    model: 'openai/gpt-5',
    completionSeq: 1,
    createdAt: 1_700_000_000_000 + id,
    updatedAt: 1_700_000_000_000 + id,
    ...overrides,
  })

function TestMarkdownView({ text, className }: MarkdownViewProps): React.ReactElement {
  return e('div', { className: className ?? 'test-md' }, text)
}

interface HostHarnessOptions {
  pluginId: string
  locale?: HelmxLocale
  conversations?: ConversationSummary[]
  plugins?: PluginSummary[]
  docs?: Record<string, unknown>
  sessionDocs?: Record<string, PluginSessionDocState>
  onAction?: (
    pluginId: string,
    actionId: string,
    input: Record<string, unknown>,
    conversationId?: number,
  ) => unknown | Promise<unknown>
}

function createHostPortAndCtx(options: HostHarnessOptions) {
  const locale = options.locale ?? 'en'
  const conversations = options.conversations ?? []
  const docs = new Map<string, unknown>(Object.entries(options.docs ?? {}))
  const sessionDocs = new Map<string, PluginSessionDocState>(Object.entries(options.sessionDocs ?? {}))
  const docListeners = new Set<() => void>()
  const sessionDocListeners = new Set<() => void>()
  const actionCalls: Array<{ pluginId: string; actionId: string; input: Record<string, unknown> }> = []
  const notices: Array<{ message: string; tone?: string }> = []
  const pluginsSnapshot = {
    plugins: options.plugins ?? [
      makePlugin({ id: options.pluginId, name: { en: options.pluginId, 'zh-CN': options.pluginId }, version: '0.1.0' }),
    ],
    screens: [],
  }
  const emptyAsks: [] = []
  const noopUnsub = () => () => {}
  const sessionKey = (key: PluginSessionDocKey): string => `${key.pluginId}/${key.docName}/${key.conversationId}`
  const defaultReadyDocState: PluginSessionDocState = {
    hasValue: false,
    deleted: false,
    connected: true,
    value: undefined,
  }

  const port: PluginClientHostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: noopUnsub,
    getTheme: () => 'dark',
    getLocale: () => locale,
    subscribePrefs: noopUnsub,
    getConversations: () => conversations,
    subscribeConversations: noopUnsub,
    getConversationSummary: (id) => conversations.find((c) => c.id === id),
    subscribeConversationSummary: noopUnsub,
    getConversationDetail: () => undefined,
    subscribeConversationDetail: noopUnsub,
    getConversationLive: () => undefined,
    subscribeConversationLive: noopUnsub,
    getConversationPendingAsks: () => emptyAsks,
    subscribeConversationPendingAsks: noopUnsub,
    getLoadError: () => undefined,
    subscribeLoadError: noopUnsub,
    getPluginsSnapshot: () => pluginsSnapshot,
    subscribePlugins: noopUnsub,
    getPluginDocValue: (docKey) => {
      if (docs.has(docKey)) return docs.get(docKey)
      const slash = docKey.indexOf('/')
      return slash >= 0 ? docs.get(docKey.slice(slash + 1)) : undefined
    },
    subscribePluginDoc: (_docKey, cb) => {
      docListeners.add(cb)
      return () => void docListeners.delete(cb)
    },
    ensurePluginDoc: async (_pluginId, docName) => docs.get(docName),
    getPluginSessionDoc: async (pluginId, docName, convId) => sessionDocs.get(`${pluginId}/${docName}/${convId}`)?.value,
    subscribeSessionDoc: (_key, cb) => {
      sessionDocListeners.add(cb)
      return () => void sessionDocListeners.delete(cb)
    },
    getSessionDocState: (key) => sessionDocs.get(sessionKey(key)) ?? defaultReadyDocState,
    invokePluginAction: async (pluginId, actionId, input, conversationId) => {
      const rec = (input ?? {}) as Record<string, unknown>
      actionCalls.push({ pluginId, actionId, input: rec })
      return options.onAction !== undefined ? options.onAction(pluginId, actionId, rec, conversationId) : {}
    },
    fetchPluginRoute: async () => new Response('', { status: 404 }),
    submitConversationInput: async () => {},
    openTarget: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: (message, tone) => void notices.push({ message, ...(tone !== undefined ? { tone } : {}) }),
    loadConversationDetail: () => undefined,
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: { view: TestMarkdownView, codeBlock: ({ code }: { code: string }) => e('pre', null, code) },
  }

  const ctx: PluginClientContextType = {
    pluginId: options.pluginId,
    callAction: (actionId, input, callOpts) => port.invokePluginAction(
      options.pluginId,
      actionId,
      input,
      callOpts?.conversationId,
    ),
    fetchRoute: async (routePath, init) =>
      port.fetchPluginRoute !== undefined ? port.fetchPluginRoute(
        options.pluginId,
        routePath,
        init,
      ) : new Response('', { status: 404 }),
    submitInput: async () => {},
    openScreen: () => {},
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: (message, tone = 'info') => port.notify(message, tone),
    getPluginDoc: async (docName) => docs.get(docName),
    getPluginSessionDoc: async (docName, convId) => sessionDocs.get(`${options.pluginId}/${docName}/${convId}`)?.value,
    theme: 'dark',
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }

  return {
    port,
    ctx,
    actionCalls,
    notices,
    setSessionDoc: (pluginId: string, docName: string, convId: number, state: PluginSessionDocState) => {
      sessionDocs.set(`${pluginId}/${docName}/${convId}`, state)
      for (const cb of sessionDocListeners) cb()
    },
  }
}

async function withPluginUiState<T>(
  opts: HostHarnessOptions & {
    localStorage: UiStateStorageLike
    sessionStorage: UiStateStorageLike
    element: React.ReactElement
  },
  fn: (ctx: {
    host: HTMLElement
    store: UiStateStoreType
    harness: ReturnType<typeof createHostPortAndCtx>
  }) => T | Promise<T>,
): Promise<T> {
  const store = new UiStateStore({
    localStorage: opts.localStorage,
    sessionStorage: opts.sessionStorage,
    autoBindUnload: false,
  })
  const harness = createHostPortAndCtx(opts)
  try {
    return await withMountedRoot(
      e(
        UiStateProvider,
        { store },
        e(
          UiStateScope,
          { owner: `plugin:${opts.pluginId}`, lockOwner: true },
          e(
            PluginClientHostContext.Provider,
            { value: harness.port },
            e(PluginClientContext.Provider, { value: harness.ctx }, opts.element),
          ),
        ),
      ),
      async ({ host }) => {
        await settle()
        return fn({ host, store, harness })
      },
    )
  } finally {
    store.dispose()
  }
}

interface LoadedComponents {
  NotesLibraryScreen: (
    p: Partial<ScreenProps> & { inlineDrawer?: boolean; editorLoader?: MarkdownEditorLoader; autoSaveDelayMs?: number },
  ) => React.ReactElement
  ChangesWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  SwarmWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  PlanWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  WorkflowLibraryScreen: (p: ScreenProps & { inlineDrawer?: boolean }) => React.ReactElement
  WorkflowWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
}

let loaded: LoadedComponents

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
      NotesLibraryScreen: notesMod['NotesLibraryScreen'] as LoadedComponents['NotesLibraryScreen'],
      ChangesWorkbenchPanel: changesMod['ChangesWorkbenchPanel'] as LoadedComponents['ChangesWorkbenchPanel'],
      SwarmWorkbenchPanel: swarmMod['SwarmWorkbenchPanel'] as LoadedComponents['SwarmWorkbenchPanel'],
      PlanWorkbenchPanel: planMod['PlanWorkbenchPanel'] as LoadedComponents['PlanWorkbenchPanel'],
      WorkflowLibraryScreen: wfLibMod['WorkflowLibraryScreen'] as LoadedComponents['WorkflowLibraryScreen'],
      WorkflowWorkbenchPanel: wfWbMod['WorkflowWorkbenchPanel'] as LoadedComponents['WorkflowWorkbenchPanel'],
    }
  })

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  test('builtin:notes: expandedDirs & active-vault (local), search query (session), split isolation, in-memory-only drafts', async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()
    const sourceFallbackLoader: MarkdownEditorLoader = {
      load: async () => {
        throw new Error('force-source-editor-for-test')
      },
      reset: () => {},
    }
    const baseIndex = {
      vaultDir: '/vault',
      notes: [
        {
          path: 'topics/overview.md',
          title: 'Vault Overview',
          excerpt: 'Primary note excerpt',
          tags: ['guide'],
          modifiedAt: 1_700_000_200_000,
          size: 120,
          folder: 'topics',
        },
        {
          path: 'inbox/quick.md',
          title: 'Quick Capture',
          excerpt: 'Inbox note',
          tags: ['inbox'],
          modifiedAt: 1_700_000_100_000,
          size: 80,
          folder: 'inbox',
        },
      ],
      tree: [
        {
          name: 'inbox',
          path: 'inbox',
          kind: 'dir',
          count: 1,
          children: [{ name: 'quick.md', path: 'inbox/quick.md', kind: 'file', title: 'Quick Capture' }],
        },
        {
          name: 'topics',
          path: 'topics',
          kind: 'dir',
          count: 1,
          children: [{ name: 'overview.md', path: 'topics/overview.md', kind: 'file', title: 'Vault Overview' }],
        },
      ],
      tags: [{ tag: 'guide', count: 1 }, { tag: 'inbox', count: 1 }],
    }
    const serverOverviewContent = '# Vault Overview\n\nOriginal server body.'

    const withNotes = async <T,>(
      opts: { initialParams?: Record<string, string>; isSplit?: boolean; session?: UiStateStorageLike },
      fn: (m: { stageHost: HTMLElement; sidebarSlot: HTMLElement | null; store: UiStateStoreType }) => T | Promise<T>,
    ): Promise<T> => {
      const sidebarSlot = opts.isSplit === true ? null : document.createElement('div')
      if (sidebarSlot !== null) {
        sidebarSlot.className = 'sidebar-plugin-slot'
        document.body.appendChild(sidebarSlot)
      }
      function Wrapper() {
        const [params, setParamsState] = useState<Record<string, string>>(opts.initialParams ?? {})
        const setParams = (patch: Record<string, string | undefined>) =>
          setParamsState((prev) => {
            const next = { ...prev }
            for (const [k, v] of Object.entries(patch)) {
              if (v === undefined || v === '') delete next[k]
              else next[k] = v
            }
            return next
          })
        return e(
          ScreenHostContext.Provider,
          { value: sidebarSlot !== null ? {
            hosted: true,
            sidebarSlot,
            sidebarPluginId: 'builtin:notes',
          } : { hosted: false } },
          e(
            ScreenParamsContext.Provider,
            { value: { isSplit: opts.isSplit === true, params, setParams } },
            e(loaded.NotesLibraryScreen, {
              pluginId: 'builtin:notes',
              screenId: 'library',
              isSplit: opts.isSplit === true,
              params,
              setParams,
              inlineDrawer: true,
              editorLoader: sourceFallbackLoader,
              autoSaveDelayMs: 60_000,
            }),
          ),
        )
      }
      try {
        return await withPluginUiState(
          {
            pluginId: 'builtin:notes',
            localStorage,
            sessionStorage: opts.session ?? sessionStorage,
            docs: { meta: { rev: 1 } },
            onAction: (_pluginId, actionId, input) => {
              if (actionId === 'index') return structuredClone(baseIndex)
              if (actionId === 'read') {
                const notePath = String(input['path'] ?? '')
                return notePath === 'topics/overview.md'
                  ? {
                    path: notePath,
                    title: 'Vault Overview',
                    content: serverOverviewContent,
                    body: serverOverviewContent,
                    tags: ['guide'],
                    modifiedAt: 1_700_000_200_000,
                    size: serverOverviewContent.length,
                    sha256: 'sha-overview-1',
                  }
                  : {
                    path: notePath,
                    title: 'Quick Capture',
                    content: '# Quick Capture\n\nInbox text.',
                    body: '# Quick Capture\n\nInbox text.',
                    tags: ['inbox'],
                    modifiedAt: 1_700_000_100_000,
                    size: 32,
                    sha256: 'sha-quick-1',
                  }
              }
              return {}
            },
            element: e(Wrapper),
          },
          ({ host, store }) => fn({ stageHost: host, sidebarSlot, store }),
        )
      } finally {
        sidebarSlot?.remove()
      }
    }

    await withNotes({}, async ({ stageHost, sidebarSlot, store }) => {
      await actClick(sidebarSlot!.querySelector('.notes-tree-dir-row .notes-tree-chevron'))
      assert.ok(store.get<string[]>(
        { owner: 'plugin:builtin:notes', key: 'expanded-dirs' },
        [],
        { tier: 'local' },
      ).includes('inbox'))

      const overviewCard = [...stageHost.querySelectorAll<HTMLButtonElement>('.notes-card-main')].find((b) =>
        (b.textContent ?? '').includes('Vault Overview'),
      )
      await actClick(overviewCard)
      await settle()
      await actClick(buttonByText(stageHost, 'Edit'))
      await waitForCondition(() => stageHost.querySelector('textarea') !== null)
      await actType(
        stageHost.querySelector('textarea'),
        '# Vault Overview\n\nEphemeral unsaved draft',
        { dispatchChange: true },
      )
      await actType(sidebarSlot!.querySelector('input'), 'Quick', { dispatchChange: true })
      assert.equal([...localStorage.data.keys()].some((k) => k.includes('edit-draft')), false)
    })

    await withNotes({ isSplit: true, initialParams: { vault: 'work' } }, ({ stageHost, store }) => {
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null)
      assert.equal(
        store.get<string>({ owner: 'plugin:builtin:notes', key: 'active-vault' }, 'default', { tier: 'local' }),
        'default',
      )
    })

    await withNotes({ initialParams: { path: 'topics/overview.md' } }, ({ stageHost, sidebarSlot, store }) => {
      assert.ok(stageHost.querySelector('textarea') === null)
      assert.match(stageHost.textContent ?? '', /Original server body\./)
      assert.equal(sidebarSlot!.querySelector<HTMLInputElement>('input')!.value, 'Quick')
      assert.ok(store.get<string[]>(
        { owner: 'plugin:builtin:notes', key: 'expanded-dirs' },
        [],
        { tier: 'local' },
      ).includes('inbox'))
    })

    await withNotes({ initialParams: { vault: 'work' } }, ({ store }) => {
      assert.equal(
        store.get<string>({ owner: 'plugin:builtin:notes', key: 'active-vault' }, 'default', { tier: 'local' }),
        'work',
      )
    })

    await withNotes({ session: createMemoryStorage() }, ({ sidebarSlot, store }) => {
      assert.equal(sidebarSlot!.querySelector<HTMLInputElement>('input')!.value, '')
      assert.ok(store.get<string[]>(
        { owner: 'plugin:builtin:notes', key: 'expanded-dirs' },
        [],
        { tier: 'local' },
      ).includes('inbox'))
      assert.equal(
        store.get<string>({ owner: 'plugin:builtin:notes', key: 'active-vault' }, 'default', { tier: 'local' }),
        'work',
      )
    })
  })

  test('builtin:changes: per-conversation selection & search persist across remount, deep-link params take precedence, and evictScope clears them', async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()
    const conv10 = makeConv(10)
    const conv20 = makeConv(20)
    const manyFiles = Array.from({ length: 9 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      status: 'M' as const,
      additions: i + 1,
      deletions: 0,
      binary: false,
      untracked: false,
    }))
    const makeSummaryResult = (scope: string) => ({
      isGitRepo: true,
      nodeId: 'local',
      cwd: '/repo',
      repoRoot: '/repo',
      currentBranch: 'main',
      currentHead: 'abc1234',
      upstream: 'origin/main',
      commitsAheadOfUpstream: 1,
      commitsBehindUpstream: 0,
      diffBase: scope === 'unpushed' ? 'upstream' : 'HEAD',
      scope,
      commits: [{
        oid: 'abc1234',
        shortOid: 'abc1234',
        subject: 'feat: test',
        author: 'dev',
        committedAt: 1_700_000_000_000,
      }],
      commitsTruncated: false,
      summary: {
        totalFiles: manyFiles.length,
        additions: 10,
        deletions: 2,
        untrackedCount: 0,
        dirtyFileCount: manyFiles.length,
      },
      files: manyFiles,
      filesTruncated: false,
    })

    const withChanges = <T,>(
      opts: {
        conv: ConversationSummary;
        params?: Record<string, unknown>;
        beforeMount?: (s: UiStateStoreType) => void
      },
      fn: (ctx: {
        host: HTMLElement;
        store: UiStateStoreType;
        harness: ReturnType<typeof createHostPortAndCtx>
      }) => T | Promise<T>,
    ) =>
      withPluginUiState(
        {
          pluginId: 'builtin:changes',
          localStorage,
          sessionStorage,
          conversations: [conv10, conv20],
          docs: { worktrees: { worktrees: [] } },
          onAction: (_pluginId, actionId, input) => {
            if (actionId === 'inspect_workspace') return makeSummaryResult(String(input['scope'] ?? 'working'))
            if (actionId === 'inspect_workspace_file') {
              return {
                path: String(input['filePath'] ?? 'src/file-0.ts'),
                status: 'M',
                binary: false,
                untracked: false,
                truncated: false,
                additions: 1,
                deletions: 0,
                hunks: [],
              }
            }
            return {}
          },
          element: e(
            loaded.ChangesWorkbenchPanel,
            { conversation: opts.conv, ...(opts.params !== undefined ? { params: opts.params } : {}) },
          ),
        },
        fn,
      )

    await withChanges({ conv: conv10 }, async ({ host, store }) => {
      const unpushedTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => (b.textContent ?? '').includes('Unpushed'))
      await actClick(unpushedTab)
      await settle()
      await actClick(buttonByText(host, 'file-4.ts'))
      await settle()
      await actType(host.querySelector('input'), 'file-4', { dispatchChange: true })

      assert.deepEqual(
        store.get(
          { owner: 'plugin:builtin:changes', key: 'workbench-selection', scopeKey: 'conv:10' },
          null,
          { tier: 'session' },
        ),
        { worktreeScope: 'all', workspaceScope: 'unpushed', file: 'src/file-4.ts' },
      )
      assert.equal(localStorage.data.size, 0)
      assert.equal(
        store.get(
          { owner: 'plugin:builtin:changes', key: 'workbench-search', scopeKey: 'conv:10' },
          '',
          { tier: 'session' },
        ),
        'file-4',
      )
    })

    await withChanges({ conv: conv10 }, ({ host, harness }) => {
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'unpushed'))
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'inspect_workspace_file' && c.input['filePath'] === 'src/file-4.ts'))
      assert.equal(host.querySelector<HTMLInputElement>('input')?.value, 'file-4')
    })

    await withChanges({
      conv: conv10,
      params: { scope: 'since', base: 'deadbee', file: 'src/file-7.ts' },
    }, ({ harness }) => {
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'since' && c.input['baseCommit'] === 'deadbee'))
      assert.equal(
        harness.actionCalls.some((c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'unpushed'),
        false,
      )
    })

    const evictStore = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    evictStore.evictScope('conv:10')
    assert.equal(
      evictStore.has(
        { owner: 'plugin:builtin:changes', key: 'workbench-selection', scopeKey: 'conv:10' },
        { tier: 'session' },
      ),
      false,
    )
    evictStore.dispose()

    await withChanges({ conv: conv10 }, ({ harness }) => {
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'working'))
    })
  })

  test('builtin:swarm: selectedGroupId & historyExpanded persist per conversation and yield to explicit params', async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()
    const conv50 = makeConv(50, { title: 'Coordinator 50', tags: ['swarm-coordinator'] })
    const conv51 = makeConv(51, { title: 'Coordinator 51', tags: ['swarm-coordinator'] })

    const makeBoard = (groupId: string, title: string, status: 'active' | 'closed', postCount: number) => ({
      group: {
        id: groupId,
        title,
        objective: `Goal for ${groupId}`,
        status,
        coordinatorConversationId: 50,
        activeWorkerCount: status === 'active' ? 1 : 0,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_100_000,
        headSeq: postCount,
      },
      headline: { text: `Headline for ${groupId}`, tone: 'info', kind: 'normal' },
      members: [{
        name: 'worker-a',
        conversationId: 61,
        profileId: 'coder',
        access: 'readwrite',
        isolation: 'inherit',
        nodeId: 'local',
        cwd: '/repo',
        lifecycle: status === 'active' ? 'active' : 'archived',
        readCursorSeq: postCount,
        pendingWakeupSeq: 0,
        lastPostSeq: postCount,
        liveState: 'idle',
        createdAt: 1_700_000_000_000,
      }],
      posts: Array.from({ length: postCount }, (_, idx) => ({
        seq: idx + 1,
        groupId,
        from: 'worker-a',
        to: ['coordinator'],
        resolvedTargets: ['coordinator'],
        wake: false,
        kind: 'comment',
        refs: [],
        body: `Post body #${idx + 1} in ${groupId}`,
        createdAt: 1_700_000_000_000 + (idx + 1) * 1000,
      })),
      activeWorkingMembers: [],
    })

    const activeBoard = makeBoard('grp-active', 'Active Sprint', 'active', 2)
    const closedBoard = makeBoard('grp-closed', 'Closed Archive', 'closed', 8)
    const swarmIndex = {
      workers: [{
        conversationId: 61,
        coordinatorConversationId: 50,
        profileId: 'coder',
        groupId: 'grp-active',
        name: 'worker-a',
        createdAt: 1_700_000_000_000,
      }],
      groups: [
        {
          id: 'grp-active',
          title: 'Active Sprint',
          status: 'active',
          coordinatorConversationId: 50,
          activeWorkerCount: 1,
          headSeq: 2,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_200_000,
        },
        {
          id: 'grp-closed',
          title: 'Closed Archive',
          status: 'closed',
          coordinatorConversationId: 50,
          activeWorkerCount: 0,
          headSeq: 8,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_100_000,
        },
      ],
    }

    const withSwarm = <T,>(
      opts: { conv: ConversationSummary; params?: Record<string, unknown> },
      fn: (ctx: { host: HTMLElement; store: UiStateStoreType }) => T | Promise<T>,
    ) =>
      withPluginUiState(
        {
          pluginId: 'builtin:swarm',
          localStorage,
          sessionStorage,
          conversations: [conv50, conv51, makeConv(61, { title: 'worker-a' })],
          docs: { index: swarmIndex },
          sessionDocs: { 'builtin:swarm/board-view/50': {
            hasValue: true,
            deleted: false,
            connected: true,
            value: activeBoard,
          } },
          onAction: (_pluginId, actionId, input) => {
            if (actionId === 'board_status') return input['groupId'] === 'grp-closed' ? closedBoard : activeBoard
            if (actionId === 'board_read') return { posts: (input['groupId'] === 'grp-closed' ? closedBoard : activeBoard).posts }
            return {}
          },
          element: e(
            loaded.SwarmWorkbenchPanel,
            { conversation: opts.conv, ...(opts.params !== undefined ? { params: opts.params } : {}) },
          ),
        },
        fn,
      )

    await withSwarm({ conv: conv50, params: { groupId: 'grp-closed' } }, async ({ host, store }) => {
      await waitForCondition(() => (host.textContent ?? '').includes('Closed Archive'))
      assert.equal((host.textContent ?? '').includes('Post body #1 in grp-closed'), false)
      await actClick(buttonByText(host, 'Show full record'))
      await settle()
      assert.ok((host.textContent ?? '').includes('Post body #1 in grp-closed'))
      assert.deepEqual(
        store.get(
          { owner: 'plugin:builtin:swarm', key: 'workbench-state', scopeKey: 'conv:50' },
          null,
          { tier: 'session' },
        ),
        { selectedGroupId: 'grp-closed', historyExpanded: true },
      )
      assert.equal(localStorage.data.size, 0)
    })

    await withSwarm({ conv: conv50 }, async ({ host }) => {
      await waitForCondition(() => (host.textContent ?? '').includes('Post body #1 in grp-closed'))
      assert.match(host.textContent ?? '', /Closed Archive/)
    })

    const storeOther = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    assert.deepEqual(
      storeOther.get(
        { owner: 'plugin:builtin:swarm', key: 'workbench-state', scopeKey: 'conv:51' },
        { historyExpanded: false },
        { tier: 'session' },
      ),
      { historyExpanded: false },
    )
    storeOther.dispose()

    await withSwarm({ conv: conv50, params: { groupId: 'grp-active' } }, ({ host }) => {
      assert.match(host.textContent ?? '', /Active Sprint/)
    })

    const store4 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    store4.evictScope('conv:50')
    assert.equal(
      store4.has({ owner: 'plugin:builtin:swarm', key: 'workbench-state', scopeKey: 'conv:50' }, { tier: 'session' }),
      false,
    )
    store4.dispose()
  })

  test('builtin:plan: viewMode persists per conversation in local tier (surviving loading & fresh session), editing draft stays in-memory only, and evictScope clears it', async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()
    const conv70 = makeConv(70)
    const conv71 = makeConv(71)
    const docV2 = {
      mode: 'planning',
      awaitingApproval: false,
      draft: { title: 'Plan v2', markdown: '# Step 1\nUpdated line', version: 2, updatedAt: 1_700_000_002_000 },
      previousDraft: { title: 'Plan v1', markdown: '# Step 1\nOld line', version: 1, updatedAt: 1_700_000_000_000 },
    }
    const readyDoc: PluginSessionDocState = { hasValue: true, deleted: false, connected: true, value: docV2 }

    const withPlan = <T,>(
      opts: { conv: ConversationSummary; initialDocState: PluginSessionDocState; session?: UiStateStorageLike },
      fn: (ctx: {
        host: HTMLElement;
        store: UiStateStoreType;
        harness: ReturnType<typeof createHostPortAndCtx>
      }) => T | Promise<T>,
    ) =>
      withPluginUiState(
        {
          pluginId: 'builtin:plan',
          localStorage,
          sessionStorage: opts.session ?? sessionStorage,
          conversations: [conv70, conv71],
          sessionDocs: { [`builtin:plan/plan/${opts.conv.id}`]: opts.initialDocState },
          element: e(loaded.PlanWorkbenchPanel, { conversation: opts.conv }),
        },
        fn,
      )

    await withPlan({ conv: conv70, initialDocState: readyDoc }, async ({ host, store }) => {
      await actClick(host.querySelectorAll('.plan-view-bar [role="tab"]')[1])
      assert.ok(host.querySelector('.plan-diff-view') !== null)
      assert.equal(
        store.get(
          { owner: 'plugin:builtin:plan', key: 'view-mode', scopeKey: 'conv:70' },
          'preview',
          { tier: 'local' },
        ),
        'diff',
      )
      assert.equal(sessionStorage.data.size, 0)
    })

    await withPlan(
      {
        conv: conv70,
        initialDocState: { hasValue: false, deleted: false, connected: false, value: undefined },
        session: createMemoryStorage(),
      },
      async ({ host, harness }) => {
        await act(async () => harness.setSessionDoc('builtin:plan', 'plan', 70, readyDoc))
        assert.ok(host.querySelector('.plan-diff-view') !== null)
        await actClick(buttonByText(host, 'Edit'))
        await actType(
          host.querySelector<HTMLInputElement>('.plan-editor input'),
          'Ephemeral In-Memory Edit',
          { dispatchChange: true },
        )
        assert.equal([...localStorage.data.keys()].some((k) => k.includes('edit-draft')), false)
      },
    )

    await withPlan({ conv: conv70, initialDocState: readyDoc }, async ({ host, store }) => {
      assert.ok(host.querySelector('.plan-editor') === null)
      await actClick(host.querySelectorAll('.plan-view-bar [role="tab"]')[1])
      assert.ok(host.querySelector('.plan-diff-view') !== null)
      await act(async () => store.evictScope('conv:70'))
      assert.ok(host.querySelector('.plan-markdown') !== null)
    })

    await withPlan({ conv: conv71, initialDocState: readyDoc }, ({ host }) => {
      assert.ok(host.querySelector('.plan-markdown') !== null)
    })
  })

  test('builtin:workflow: library filters persist in local tier (primary vs split) and workbench expanded runs persist per conversation in session tier', async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()

    const withLibrary = <T,>(
      opts: { isSplit: boolean; session?: UiStateStorageLike },
      fn: (ctx: {
        host: HTMLElement;
        store: UiStateStoreType;
        harness: ReturnType<typeof createHostPortAndCtx>
      }) => T | Promise<T>,
    ) =>
      withPluginUiState(
        {
          pluginId: 'builtin:workflow',
          localStorage,
          sessionStorage: opts.session ?? sessionStorage,
          docs: { 'runs-signal': { rev: 1, runningCount: 0 } },
          onAction: (_pluginId, actionId) => (actionId === 'list' ? { workflows: [] } : actionId === 'runs' ? { runs: [] } : {}),
          element: e(loaded.WorkflowLibraryScreen, {
            pluginId: 'builtin:workflow',
            screenId: 'library',
            isSplit: opts.isSplit,
            params: { tab: 'runs' },
            setParams: () => {},
            inlineDrawer: true,
          }),
        },
        fn,
      )

    await withLibrary({ isSplit: false }, async ({ host, store }) => {
      const standaloneTab = [...host.querySelectorAll<HTMLButtonElement>('.wf-runs-filter-bar [role="tab"]')].find((b) =>
        (b.textContent ?? '').includes('Standalone'),
      )
      await actClick(standaloneTab)
      await settle()
      await actClick(host.querySelector('.wf-runs-status-select button[role="combobox"]'))
      const failedOpt = [...host.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => /failed/i.test(el.textContent ?? ''))
      await actClick(failedOpt)
      await settle()
      assert.equal(
        store.get(
          { owner: 'plugin:builtin:workflow', key: 'runs-mode-filter', scopeKey: 'primary' },
          'all',
          { tier: 'local' },
        ),
        'standalone',
      )
      assert.equal(
        store.get(
          { owner: 'plugin:builtin:workflow', key: 'runs-status-filter', scopeKey: 'primary' },
          'all',
          { tier: 'local' },
        ),
        'failed',
      )
    })

    await withLibrary({ isSplit: false, session: createMemoryStorage() }, ({ harness }) => {
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'runs' && c.input['standalone'] === true && c.input['status'] === 'failed'))
    })

    const corruptStore = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    corruptStore.set(
      { owner: 'plugin:builtin:workflow', key: 'runs-mode-filter', scopeKey: 'split' },
      'invalid-mode' as unknown as string,
      { tier: 'local' },
    )
    corruptStore.set(
      { owner: 'plugin:builtin:workflow', key: 'runs-status-filter', scopeKey: 'split' },
      'invalid-status' as unknown as string,
      { tier: 'local' },
    )
    corruptStore.dispose()

    await withLibrary({ isSplit: true }, ({ harness }) => {
      assert.ok(harness.actionCalls.some((c) => c.actionId === 'runs' && c.input['standalone'] === undefined && c.input['status'] === undefined))
    })

    const conv80 = makeConv(80)
    const runs80 = [
      {
        id: 'wf_done_a',
        name: 'Build pipeline A',
        conversationId: 80,
        kind: 'workflow',
        status: 'completed',
        createdAt: 100,
        updatedAt: 200,
        settledAt: 200,
        hasResult: true,
        result: 'Pipeline A finished cleanly',
        nodes: [{ id: 'n1', kind: 'action', status: 'done', label: 'step-a' }],
      },
      {
        id: 'wf_done_b',
        name: 'Build pipeline B',
        conversationId: 80,
        kind: 'workflow',
        status: 'completed',
        createdAt: 50,
        updatedAt: 150,
        settledAt: 150,
        hasResult: true,
        result: 'Pipeline B finished cleanly',
        nodes: [{ id: 'n2', kind: 'action', status: 'done', label: 'step-b' }],
      },
    ]
    const wbSession = createMemoryStorage()
    const withWorkbench = <T,>(
      session: UiStateStorageLike,
      fn: (ctx: { host: HTMLElement; store: UiStateStoreType }) => T | Promise<T>,
    ) =>
      withPluginUiState(
        {
          pluginId: 'builtin:workflow',
          localStorage: createMemoryStorage(),
          sessionStorage: session,
          conversations: [conv80],
          sessionDocs: { 'builtin:workflow/runs/80': {
            hasValue: true,
            deleted: false,
            connected: true,
            value: { runs: runs80 },
          } },
          element: e(loaded.WorkflowWorkbenchPanel, { conversation: conv80 }),
        },
        fn,
      )

    await withWorkbench(wbSession, async ({ host }) => {
      const toggleA = host.querySelector<HTMLButtonElement>('[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')!
      assert.equal(toggleA.getAttribute('aria-expanded'), 'false')
      await actClick(toggleA)
      assert.equal(toggleA.getAttribute('aria-expanded'), 'true')
      const expandResultBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => (b.textContent ?? '').includes('Expand') && b.closest('[data-run-id="wf_done_a"]') !== null,
      )
      await actClick(expandResultBtn)
      assert.ok(host.querySelector('[data-run-id="wf_done_a"] .wf-result-markdown') !== null)
    })

    await withWorkbench(wbSession, async ({ host, store }) => {
      assert.equal(
        host.querySelector('[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'),
        'true',
      )
      assert.equal(
        host.querySelector('[data-run-id="wf_done_b"] .helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'),
        'false',
      )
      assert.ok(host.querySelector('[data-run-id="wf_done_a"] .wf-result-markdown') !== null)
      await act(async () => store.evictScope('conv:80'))
      assert.equal(
        host.querySelector('[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'),
        'false',
      )
    })

    await withWorkbench(createMemoryStorage(), ({ host }) => {
      assert.equal(
        host.querySelector('[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'),
        'false',
      )
    })
  })
})
