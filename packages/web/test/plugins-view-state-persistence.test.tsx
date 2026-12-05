/**
 * Wave-2 Track 3 (`plugins-state`) end-to-end client persistence tests across all five
 * built-in plugins migrated onto `@helmx/ui`'s universal `usePersistedState` + `<UiStateScope>`:
 * - `builtin:notes`: `expanded-dirs` & `active-vault` (`local`), `search-query` (`session`),
 *   split isolation, and unsaved editing drafts kept strictly in-memory (not persisted);
 * - `builtin:changes`: per-conversation `workbench-selection` (`session`) & `workbench-search`
 *   (`session`) persistence across remount, explicit deep-link `props.params` precedence,
 *   and `evictScope('conv:<id>')` cleanup;
 * - `builtin:swarm`: per-conversation `workbench-state` (`selectedGroupId` & `historyExpanded`,
 *   `session`) persistence across remount, explicit `params.groupId`/`postSeq` precedence,
 *   and `evictScope('conv:<id>')` cleanup;
 * - `builtin:plan`: per-conversation `view-mode` (`local`, survives initial loading state &
 *   fresh browser sessions), unsaved editing drafts kept strictly in-memory (not persisted),
 *   and `evictScope('conv:<id>')` cleanup;
 * - `builtin:workflow`: `WorkflowLibraryScreen` `runs-mode-filter` / `runs-status-filter`
 *   (`local`, primary vs split scopes + strict enum parse) and `WorkflowWorkbenchPanel`
 *   per-conversation `expanded-run-ids` / `result-open-run-ids` (`session`) persistence
 *   and `evictScope('conv:<id>')` cleanup.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { before, beforeEach, describe, test } from 'node:test'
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
import type {
  HelmxLocale,
  MarkdownEditorLoader,
  UiStateStorageLike,
  UiStateStore as UiStateStoreType,
} from '@helmx/ui'
import { ensureHappyDom, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'

ensureHappyDom()

const { createRoot } = await import('react-dom/client')
const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')
const {
  ScreenHostContext,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  resolveLocalizedText,
} = HelmxUi
const {
  PluginClientContext,
  PluginClientHostContext,
  ScreenParamsContext,
} = HelmxPluginClient
const { importCompiledPluginClient, mountPluginNamespaceGlobals } = await import(
  './helpers/plugin-namespace.js'
)

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const TIMEOUT = { timeout: 60_000 } as const

const CLIENT_ROOTS = {
  notes: fileURLToPath(new URL('../../plugins/src/notes/client', import.meta.url)),
  changes: fileURLToPath(new URL('../../plugins/src/changes/client', import.meta.url)),
  swarm: fileURLToPath(new URL('../../plugins/src/swarm/client', import.meta.url)),
  plan: fileURLToPath(new URL('../../plugins/src/plan/client', import.meta.url)),
  workflow: fileURLToPath(new URL('../../plugins/src/workflow/client', import.meta.url)),
} as const

interface MemoryStorage extends UiStateStorageLike {
  readonly data: Map<string, string>
  clear(): void
}

function createMemoryStorage(): MemoryStorage {
  const data = new Map<string, string>()
  return {
    data,
    get length() {
      return data.size
    },
    key(index: number) {
      return [...data.keys()][index] ?? null
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key: string, value: string) {
      data.set(key, String(value))
    },
    removeItem(key: string) {
      data.delete(key)
    },
    clear() {
      data.clear()
    },
  }
}

function setNativeInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    input instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter !== undefined) setter.call(input, value)
  else input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Conversation #${id}`,
    profileId: 'assistant',
    nodeId: 'local',
    cwd: '/repo',
    model: 'openai/gpt-5',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    tags: [],
    createdAt: 1_700_000_000_000 + id,
    updatedAt: 1_700_000_000_000 + id,
    ownedBy: 'human',
    ...overrides,
  }
}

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
  const sessionDocs = new Map<string, PluginSessionDocState>(
    Object.entries(options.sessionDocs ?? {}),
  )
  const docListeners = new Set<() => void>()
  const sessionDocListeners = new Set<() => void>()
  const actionCalls: Array<{ pluginId: string; actionId: string; input: Record<string, unknown> }> = []
  const notices: Array<{ message: string; tone?: string }> = []
  const pluginsSnapshot = {
    plugins: options.plugins ?? [
      {
        id: options.pluginId,
        name: { en: options.pluginId, 'zh-CN': options.pluginId },
        version: '0.1.0',
        enabled: true,
        builtin: true,
        status: 'active',
      } as unknown as PluginSummary,
    ],
    screens: [],
  }
  const emptyAsks: [] = []
  const noopUnsub = () => () => {}

  const sessionKey = (key: PluginSessionDocKey): string =>
    `${key.pluginId}/${key.docName}/${key.conversationId}`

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
      return () => {
        docListeners.delete(cb)
      }
    },
    ensurePluginDoc: async (_pluginId, docName) => docs.get(docName),
    getPluginSessionDoc: async (pluginId, docName, convId) =>
      sessionDocs.get(`${pluginId}/${docName}/${convId}`)?.value,
    subscribeSessionDoc: (_key, cb) => {
      sessionDocListeners.add(cb)
      return () => {
        sessionDocListeners.delete(cb)
      }
    },
    getSessionDocState: (key) => sessionDocs.get(sessionKey(key)) ?? defaultReadyDocState,
    invokePluginAction: async (pluginId, actionId, input, conversationId) => {
      const rec = (input ?? {}) as Record<string, unknown>
      actionCalls.push({ pluginId, actionId, input: rec })
      if (options.onAction !== undefined) {
        return options.onAction(pluginId, actionId, rec, conversationId)
      }
      return {}
    },
    fetchPluginRoute: async () => new Response('', { status: 404 }),
    submitConversationInput: async () => {},
    openTarget: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: (message, tone) => {
      notices.push({ message, ...(tone !== undefined ? { tone } : {}) })
    },
    loadConversationDetail: () => undefined,
    slots: {
      collectItems: () => [],
      renderItem: () => null,
    },
    markdown: {
      view: TestMarkdownView,
      codeBlock: ({ code }: { code: string }) => e('pre', null, code),
    },
  }

  const ctx: PluginClientContextType = {
    pluginId: options.pluginId,
    callAction: (actionId, input, callOpts) =>
      port.invokePluginAction(options.pluginId, actionId, input, callOpts?.conversationId),
    fetchRoute: async (routePath, init) =>
      port.fetchPluginRoute !== undefined
        ? port.fetchPluginRoute(options.pluginId, routePath, init)
        : new Response('', { status: 404 }),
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
    getPluginSessionDoc: async (docName, convId) =>
      sessionDocs.get(`${options.pluginId}/${docName}/${convId}`)?.value,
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

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const buttons = [...scope.querySelectorAll<HTMLButtonElement>('button')]
  const found = buttons.find((b) => (b.textContent ?? '').includes(text))
  assert.ok(
    found !== undefined,
    `expected button containing "${text}", found: ${buttons.map((b) => (b.textContent ?? '').trim()).join(' | ')}`,
  )
  return found
}

interface LoadedComponents {
  NotesLibraryScreen: (
    p: Partial<ScreenProps> & {
      inlineDrawer?: boolean
      editorLoader?: MarkdownEditorLoader
      autoSaveDelayMs?: number
    },
  ) => React.ReactElement
  ChangesWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  SwarmWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  PlanWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  WorkflowLibraryScreen: (p: ScreenProps & { inlineDrawer?: boolean }) => React.ReactElement
  WorkflowWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
}

let loaded: LoadedComponents

describe('plugins-view-state-persistence', () => {
  before(async () => {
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
  }, TIMEOUT)

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  }, TIMEOUT)

  test('builtin:notes: expandedDirs & active-vault (local), search query (session), split isolation, in-memory-only drafts', TIMEOUT, async () => {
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
      tags: [
        { tag: 'guide', count: 1 },
        { tag: 'inbox', count: 1 },
      ],
    }

    const serverOverviewContent = '# Vault Overview\n\nOriginal server body.'

    const mountNotes = async (opts: {
      store: UiStateStoreType
      initialParams?: Record<string, string>
      isSplit?: boolean
    }) => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const sidebarSlot = opts.isSplit === true ? null : document.createElement('div')
      if (sidebarSlot !== null) {
        sidebarSlot.className = 'sidebar-plugin-slot'
        host.appendChild(sidebarSlot)
      }
      const stageHost = document.createElement('div')
      host.appendChild(stageHost)
      const root = createRoot(stageHost)

      const { port, ctx } = createHostPortAndCtx({
        pluginId: 'builtin:notes',
        docs: { meta: { rev: 1 } },
        onAction: (_pluginId, actionId, input) => {
          if (actionId === 'index') return structuredClone(baseIndex)
          if (actionId === 'read') {
            const notePath = String(input['path'] ?? '')
            if (notePath === 'topics/overview.md') {
              return {
                path: notePath,
                title: 'Vault Overview',
                content: serverOverviewContent,
                body: serverOverviewContent,
                tags: ['guide'],
                modifiedAt: 1_700_000_200_000,
                size: serverOverviewContent.length,
                sha256: 'sha-overview-1',
              }
            }
            return {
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
      })

      const screenHostValue =
        sidebarSlot !== null
          ? { hosted: true, sidebarSlot, sidebarPluginId: 'builtin:notes' }
          : { hosted: false }

      function Wrapper() {
        const [params, setParamsState] = useState<Record<string, string>>(opts.initialParams ?? {})
        const setParams = (patch: Record<string, string | undefined>) => {
          setParamsState((prev) => {
            const next = { ...prev }
            for (const [k, v] of Object.entries(patch)) {
              if (v === undefined || v === '') delete next[k]
              else next[k] = v
            }
            return next
          })
        }
        return e(
          UiStateProvider,
          { store: opts.store },
          e(
            UiStateScope,
            { owner: 'plugin:builtin:notes', lockOwner: true },
            e(
              ScreenHostContext.Provider,
              { value: screenHostValue },
              e(
                PluginClientHostContext.Provider,
                { value: port },
                e(
                  PluginClientContext.Provider,
                  { value: ctx },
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
                ),
              ),
            ),
          ),
        )
      }

      await act(async () => {
        root.render(e(Wrapper))
      })
      await flushMacrotask()
      await act(async () => {})

      return {
        host,
        stageHost,
        sidebarSlot,
        unmount: () => {
          act(() => root.unmount())
          host.remove()
        },
      }
    }

    // 1. Expand folder `inbox`, open & pin `topics/overview.md` via Edit, type unsaved draft (in-memory only),
    //    and enter a session search query
    const store1 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const m1 = await mountNotes({ store: store1 })
    try {
      assert.ok(m1.sidebarSlot !== null)
      const inboxToggle = m1.sidebarSlot.querySelector<HTMLButtonElement>(
        '.notes-tree-dir-row .notes-tree-chevron',
      )!
      await act(async () => {
        inboxToggle.click()
      })
      assert.ok(
        store1
          .get<string[]>({ owner: 'plugin:builtin:notes', key: 'expanded-dirs' }, [], { tier: 'local' })
          .includes('inbox'),
      )

      const overviewCard = [...m1.stageHost.querySelectorAll<HTMLButtonElement>('.notes-card-main')].find(
        (btn) => (btn.textContent ?? '').includes('Vault Overview'),
      )!
      await act(async () => {
        overviewCard.click()
      })
      await flushMacrotask()
      await act(async () => {})

      await act(async () => {
        buttonByText(m1.stageHost, 'Edit').click()
      })
      await waitForCondition(() => m1.stageHost.querySelector('textarea') !== null)
      const textarea = m1.stageHost.querySelector<HTMLTextAreaElement>('textarea')!
      await act(async () => {
        setNativeInputValue(textarea, '# Vault Overview\n\nEphemeral unsaved draft')
      })

      const searchInput = m1.sidebarSlot.querySelector<HTMLInputElement>('input')!
      await act(async () => {
        setNativeInputValue(searchInput, 'Quick')
      })

      assert.equal(
        [...localStorage.data.keys()].some((k) => k.includes('edit-draft')),
        false,
        'unsaved note editing drafts must remain pure in-memory',
      )
    } finally {
      m1.unmount()
      store1.dispose()
    }

    // 2. Split pane (`isSplit: true`) must NOT read or clobber primary persisted state (including active-vault)
    const storeSplit = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const mSplit = await mountNotes({ store: storeSplit, isSplit: true, initialParams: { vault: 'work' } })
    try {
      assert.ok(mSplit.stageHost.querySelector('.notes-tabstrip') === null)
      assert.equal(
        storeSplit.get<string>({ owner: 'plugin:builtin:notes', key: 'active-vault' }, 'default', { tier: 'local' }),
        'default',
        'split pane must NOT persist active-vault',
      )
    } finally {
      mSplit.unmount()
      storeSplit.dispose()
    }

    // 3. Same-tab reload (same sessionStorage + localStorage):
    //    restores expandedDirs (`local`) and search query (`session`),
    //    while opening the note cleanly in read mode (drafts not persisted)
    const store2 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const m2 = await mountNotes({ store: store2, initialParams: { path: 'topics/overview.md' } })
    try {
      assert.ok(m2.stageHost.querySelector('textarea') === null, 'unsaved draft must not persist across reload')
      assert.match(m2.stageHost.textContent ?? '', /Original server body\./)
      const searchInput = m2.sidebarSlot!.querySelector<HTMLInputElement>('input')!
      assert.equal(searchInput.value, 'Quick', 'session search query restored across F5')
      assert.ok(
        store2
          .get<string[]>({ owner: 'plugin:builtin:notes', key: 'expanded-dirs' }, [], { tier: 'local' })
          .includes('inbox'),
      )
    } finally {
      m2.unmount()
      store2.dispose()
    }

    // 4. Fresh browser session (empty sessionStorage, SAME localStorage):
    //    session search query resets to '', while local expandedDirs + active-vault survive
    const storeVault = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const mVault = await mountNotes({ store: storeVault, initialParams: { vault: 'work' } })
    try {
      assert.equal(
        storeVault.get<string>({ owner: 'plugin:builtin:notes', key: 'active-vault' }, 'default', { tier: 'local' }),
        'work',
        'primary mount persists explicit active-vault to local tier',
      )
    } finally {
      mVault.unmount()
      storeVault.dispose()
    }

    const store3 = new UiStateStore({
      localStorage,
      sessionStorage: createMemoryStorage(),
      autoBindUnload: false,
    })
    const m3 = await mountNotes({ store: store3 })
    try {
      assert.equal(
        m3.sidebarSlot!.querySelector<HTMLInputElement>('input')!.value,
        '',
        'session-tier search query clears on fresh browser session',
      )
      assert.ok(
        store3
          .get<string[]>({ owner: 'plugin:builtin:notes', key: 'expanded-dirs' }, [], { tier: 'local' })
          .includes('inbox'),
      )
      assert.equal(
        store3.get<string>({ owner: 'plugin:builtin:notes', key: 'active-vault' }, 'default', { tier: 'local' }),
        'work',
        'local-tier active-vault survives fresh browser session',
      )
    } finally {
      m3.unmount()
      store3.dispose()
    }
  })

  test('builtin:changes: per-conversation selection & search persist across remount, deep-link params take precedence, and evictScope clears them', TIMEOUT, async () => {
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
    const makeSummaryResult = (scope: string, files = manyFiles) => ({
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
      commits: [
        {
          oid: 'abc1234',
          shortOid: 'abc1234',
          subject: 'feat: test',
          author: 'dev',
          committedAt: 1_700_000_000_000,
        },
      ],
      commitsTruncated: false,
      summary: {
        totalFiles: files.length,
        additions: 10,
        deletions: 2,
        untrackedCount: 0,
        dirtyFileCount: files.length,
      },
      files,
      filesTruncated: false,
    })

    const mountChanges = async (opts: {
      store: UiStateStoreType
      conv: ConversationSummary
      params?: Record<string, unknown>
    }) => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      const { port, ctx, actionCalls } = createHostPortAndCtx({
        pluginId: 'builtin:changes',
        conversations: [conv10, conv20],
        docs: {
          worktrees: { worktrees: [] },
        },
        onAction: (_pluginId, actionId, input) => {
          if (actionId === 'inspect_workspace') {
            return makeSummaryResult(String(input['scope'] ?? 'working'))
          }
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
      })

      await act(async () => {
        root.render(
          e(
            UiStateProvider,
            { store: opts.store },
            e(
              UiStateScope,
              { owner: 'plugin:builtin:changes', lockOwner: true },
              e(
                PluginClientHostContext.Provider,
                { value: port },
                e(
                  PluginClientContext.Provider,
                  { value: ctx },
                  e(loaded.ChangesWorkbenchPanel, {
                    conversation: opts.conv,
                    ...(opts.params !== undefined ? { params: opts.params } : {}),
                  }),
                ),
              ),
            ),
          ),
        )
      })
      await flushMacrotask()
      await act(async () => {})

      return {
        host,
        actionCalls,
        unmount: () => {
          act(() => root.unmount())
          host.remove()
        },
      }
    }

    // 1. User switches scope to `unpushed`, selects `src/file-4.ts`, and types a search query
    const store1 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const m1 = await mountChanges({ store: store1, conv: conv10 })
    try {
      const scopeTabs = [...m1.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      const unpushedTab = scopeTabs.find((b) => (b.textContent ?? '').includes('Unpushed'))!
      await act(async () => {
        unpushedTab.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const file4Btn = [...m1.host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        (b.textContent ?? '').includes('file-4.ts'),
      )!
      await act(async () => {
        file4Btn.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const searchInput = m1.host.querySelector<HTMLInputElement>('input')!
      await act(async () => {
        setNativeInputValue(searchInput, 'file-4')
      })

      assert.deepEqual(
        store1.get(
          { owner: 'plugin:builtin:changes', key: 'workbench-selection', scopeKey: 'conv:10' },
          null,
          { tier: 'session' },
        ),
        { worktreeScope: 'all', workspaceScope: 'unpushed', file: 'src/file-4.ts' },
      )
      assert.equal(
        localStorage.data.size,
        0,
        'workbench-selection & workbench-search must stay strictly in session tier (zero localStorage writes)',
      )
      assert.equal(
        store1.get(
          { owner: 'plugin:builtin:changes', key: 'workbench-search', scopeKey: 'conv:10' },
          '',
          { tier: 'session' },
        ),
        'file-4',
      )
    } finally {
      m1.unmount()
      store1.dispose()
    }

    // 2. Remount conv:10 with fresh store (same storages): restores `unpushed`, `src/file-4.ts`, and search `file-4`
    const store2 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const m2 = await mountChanges({ store: store2, conv: conv10 })
    try {
      assert.ok(
        m2.actionCalls.some(
          (c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'unpushed',
        ),
        'remount must immediately fetch persisted unpushed scope',
      )
      assert.ok(
        m2.actionCalls.some(
          (c) => c.actionId === 'inspect_workspace_file' && c.input['filePath'] === 'src/file-4.ts',
        ),
        'remount must immediately fetch persisted filePath',
      )
      assert.equal(m2.host.querySelector<HTMLInputElement>('input')?.value, 'file-4')
    } finally {
      m2.unmount()
      store2.dispose()
    }

    // 3. Explicit deep-link `props.params` takes precedence over persisted selection
    const store3 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const m3 = await mountChanges({
      store: store3,
      conv: conv10,
      params: { scope: 'since', base: 'deadbee', file: 'src/file-7.ts' },
    })
    try {
      assert.ok(
        m3.actionCalls.some(
          (c) =>
            c.actionId === 'inspect_workspace' &&
            c.input['scope'] === 'since' &&
            c.input['baseCommit'] === 'deadbee',
        ),
        'explicit params.scope/base must override persisted unpushed selection',
      )
      assert.equal(
        m3.actionCalls.some(
          (c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'unpushed',
        ),
        false,
        'must not fire stale persisted scope request when explicit params are passed',
      )
    } finally {
      m3.unmount()
      store3.dispose()
    }

    // 4. `evictScope('conv:10')` removes persisted selection & search; remounting returns to default `working`
    const store4 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    store4.evictScope('conv:10')
    assert.equal(
      store4.has(
        { owner: 'plugin:builtin:changes', key: 'workbench-selection', scopeKey: 'conv:10' },
        { tier: 'session' },
      ),
      false,
    )
    const m4 = await mountChanges({ store: store4, conv: conv10 })
    try {
      assert.ok(
        m4.actionCalls.some(
          (c) => c.actionId === 'inspect_workspace' && c.input['scope'] === 'working',
        ),
        'after evictScope, conv:10 resets cleanly to working scope',
      )
    } finally {
      m4.unmount()
      store4.dispose()
    }
  })

  test('builtin:swarm: selectedGroupId & historyExpanded persist per conversation and yield to explicit params', TIMEOUT, async () => {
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
      headline: {
        text: `Headline for ${groupId}`,
        tone: 'info',
        kind: 'normal',
      },
      members: [
        {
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
        },
      ],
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
      workers: [
        {
          conversationId: 61,
          coordinatorConversationId: 50,
          profileId: 'coder',
          groupId: 'grp-active',
          name: 'worker-a',
          createdAt: 1_700_000_000_000,
        },
      ],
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

    const mountSwarm = async (opts: {
      store: UiStateStoreType
      conv: ConversationSummary
      params?: Record<string, unknown>
    }) => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      const { port, ctx } = createHostPortAndCtx({
        pluginId: 'builtin:swarm',
        conversations: [conv50, conv51, makeConv(61, { title: 'worker-a' })],
        docs: { index: swarmIndex },
        sessionDocs: {
          'builtin:swarm/board-view/50': {
            hasValue: true,
            deleted: false,
            connected: true,
            value: activeBoard,
          },
        },
        onAction: (_pluginId, actionId, input) => {
          if (actionId === 'board_status') {
            return input['groupId'] === 'grp-closed' ? closedBoard : activeBoard
          }
          if (actionId === 'board_read') {
            const board = input['groupId'] === 'grp-closed' ? closedBoard : activeBoard
            return { posts: board.posts }
          }
          return {}
        },
      })

      await act(async () => {
        root.render(
          e(
            UiStateProvider,
            { store: opts.store },
            e(
              UiStateScope,
              { owner: 'plugin:builtin:swarm', lockOwner: true },
              e(
                PluginClientHostContext.Provider,
                { value: port },
                e(
                  PluginClientContext.Provider,
                  { value: ctx },
                  e(loaded.SwarmWorkbenchPanel, {
                    conversation: opts.conv,
                    ...(opts.params !== undefined ? { params: opts.params } : {}),
                  }),
                ),
              ),
            ),
          ),
        )
      })
      await flushMacrotask()
      await act(async () => {})

      return {
        host,
        unmount: () => {
          act(() => root.unmount())
          host.remove()
        },
      }
    }

    // 1. Navigate to `grp-closed` via explicit params (which persists `selectedGroupId: 'grp-closed'`),
    //    then expand full history (`historyExpanded: true`).
    const store1 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const m1 = await mountSwarm({
      store: store1,
      conv: conv50,
      params: { groupId: 'grp-closed' },
    })
    try {
      await waitForCondition(() => (m1.host.textContent ?? '').includes('Closed Archive'))
      // With 8 posts and collapsed limit 6, Post #1 is initially hidden until user expands history
      assert.equal((m1.host.textContent ?? '').includes('Post body #1 in grp-closed'), false)
      const expandBtn = buttonByText(m1.host, 'Show full record')
      await act(async () => {
        expandBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok((m1.host.textContent ?? '').includes('Post body #1 in grp-closed'))
      assert.deepEqual(
        store1.get(
          { owner: 'plugin:builtin:swarm', key: 'workbench-state', scopeKey: 'conv:50' },
          null,
          { tier: 'session' },
        ),
        { selectedGroupId: 'grp-closed', historyExpanded: true },
      )
      assert.equal(
        localStorage.data.size,
        0,
        'swarm workbench-state must stay strictly in session tier (zero localStorage writes)',
      )
    } finally {
      m1.unmount()
      store1.dispose()
    }

    // 2. Remount conv:50 WITHOUT params -> restores `grp-closed` AND `historyExpanded: true`
    const store2 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const m2 = await mountSwarm({ store: store2, conv: conv50 })
    try {
      await waitForCondition(() => (m2.host.textContent ?? '').includes('Post body #1 in grp-closed'))
      assert.match(m2.host.textContent ?? '', /Closed Archive/)
    } finally {
      m2.unmount()
      store2.dispose()
    }

    // 2.5 Different conversation (`conv:51`) does NOT inherit `conv:50`'s persisted swarm state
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

    // 3. Explicit params (`groupId: 'grp-active'`) override persisted `grp-closed`
    const store3 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const m3 = await mountSwarm({
      store: store3,
      conv: conv50,
      params: { groupId: 'grp-active' },
    })
    try {
      assert.match(m3.host.textContent ?? '', /Active Sprint/)
    } finally {
      m3.unmount()
      store3.dispose()
    }

    // 4. `evictScope('conv:50')` clears persisted swarm state
    const store4 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    store4.evictScope('conv:50')
    assert.equal(
      store4.has(
        { owner: 'plugin:builtin:swarm', key: 'workbench-state', scopeKey: 'conv:50' },
        { tier: 'session' },
      ),
      false,
    )
    store4.dispose()
  })

  test('builtin:plan: viewMode persists per conversation in local tier (surviving loading & fresh session), editing draft stays in-memory only, and evictScope clears it', TIMEOUT, async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()

    const conv70 = makeConv(70)
    const conv71 = makeConv(71)

    const makePlanDoc = (version: number, title: string, markdown: string) => ({
      mode: 'planning',
      awaitingApproval: false,
      draft: { title, markdown, version, updatedAt: 1_700_000_000_000 + version * 1000 },
      previousDraft: {
        title: 'Plan v1',
        markdown: '# Step 1\nOld line',
        version: version - 1,
        updatedAt: 1_700_000_000_000,
      },
    })

    const mountPlan = async (opts: {
      store: UiStateStoreType
      conv: ConversationSummary
      initialDocState: PluginSessionDocState
    }) => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      const harness = createHostPortAndCtx({
        pluginId: 'builtin:plan',
        conversations: [conv70, conv71],
        sessionDocs: {
          [`builtin:plan/plan/${opts.conv.id}`]: opts.initialDocState,
        },
      })

      await act(async () => {
        root.render(
          e(
            UiStateProvider,
            { store: opts.store },
            e(
              UiStateScope,
              { owner: 'plugin:builtin:plan', lockOwner: true },
              e(
                PluginClientHostContext.Provider,
                { value: harness.port },
                e(
                  PluginClientContext.Provider,
                  { value: harness.ctx },
                  e(loaded.PlanWorkbenchPanel, { conversation: opts.conv }),
                ),
              ),
            ),
          ),
        )
      })
      await flushMacrotask()
      await act(async () => {})

      return {
        host,
        harness,
        unmount: () => {
          act(() => root.unmount())
          host.remove()
        },
      }
    }

    const docV2 = makePlanDoc(2, 'Plan v2', '# Step 1\nUpdated line')

    // 1. Switch viewMode to 'diff' on conv:70 (persisted strictly in `local` tier)
    const store1 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const m1 = await mountPlan({
      store: store1,
      conv: conv70,
      initialDocState: { hasValue: true, deleted: false, connected: true, value: docV2 },
    })
    try {
      const diffTab = m1.host.querySelectorAll<HTMLButtonElement>('.plan-view-bar [role="tab"]')[1]!
      await act(async () => {
        diffTab.click()
      })
      assert.ok(m1.host.querySelector('.plan-diff-view') !== null)
      assert.equal(
        store1.get(
          { owner: 'plugin:builtin:plan', key: 'view-mode', scopeKey: 'conv:70' },
          'preview',
          { tier: 'local' },
        ),
        'diff',
      )
      assert.equal(
        sessionStorage.data.size,
        0,
        'plan view-mode must persist strictly in local tier (zero sessionStorage writes)',
      )
    } finally {
      m1.unmount()
      store1.dispose()
    }

    // 2. Remount conv:70 with fresh sessionStorage (proving `local` tier!) and starting in loading state ->
    //    persisted 'diff' must survive loading & render diff when doc arrives; conv:71 stays isolated at 'preview'
    const store2 = new UiStateStore({
      localStorage,
      sessionStorage: createMemoryStorage(),
      autoBindUnload: false,
    })
    const m2 = await mountPlan({
      store: store2,
      conv: conv70,
      initialDocState: { hasValue: false, deleted: false, connected: false, value: undefined },
    })
    try {
      await act(async () => {
        m2.harness.setSessionDoc('builtin:plan', 'plan', 70, {
          hasValue: true,
          deleted: false,
          connected: true,
          value: docV2,
        })
      })
      assert.ok(
        m2.host.querySelector('.plan-diff-view') !== null,
        'persisted diff viewMode must survive loading transition and render diff once doc arrives',
      )

      // Enter Edit mode and type draft -> must NOT write any edit-draft key to storage
      await act(async () => {
        buttonByText(m2.host, 'Edit').click()
      })
      const titleInput = m2.host.querySelector<HTMLInputElement>('.plan-editor input')!
      await act(async () => {
        setNativeInputValue(titleInput, 'Ephemeral In-Memory Edit')
      })
      assert.equal(
        [...localStorage.data.keys()].some((k) => k.includes('edit-draft')),
        false,
        'plan editing draft must remain pure in-memory',
      )
    } finally {
      m2.unmount()
      store2.dispose()
    }

    // 3. Remount conv:70 -> opens cleanly in preview (not editor), and conv:71 is isolated
    const store3 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const m3 = await mountPlan({
      store: store3,
      conv: conv70,
      initialDocState: { hasValue: true, deleted: false, connected: true, value: docV2 },
    })
    try {
      assert.ok(m3.host.querySelector('.plan-editor') === null, 'editing draft must not persist across remount')
      const diffTab = m3.host.querySelectorAll<HTMLButtonElement>('.plan-view-bar [role="tab"]')[1]!
      await act(async () => {
        diffTab.click()
      })
      assert.ok(m3.host.querySelector('.plan-diff-view') !== null)
      await act(async () => {
        store3.evictScope('conv:70')
      })
      assert.ok(
        m3.host.querySelector('.plan-markdown') !== null,
        'evictScope must reset conv:70 viewMode back to preview',
      )
    } finally {
      m3.unmount()
      store3.dispose()
    }

    const storeOther = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const mOther = await mountPlan({
      store: storeOther,
      conv: conv71,
      initialDocState: { hasValue: true, deleted: false, connected: true, value: docV2 },
    })
    try {
      assert.ok(mOther.host.querySelector('.plan-markdown') !== null)
    } finally {
      mOther.unmount()
      storeOther.dispose()
    }
  })

  test('builtin:workflow: library filters persist in local tier (primary vs split) and workbench expanded runs persist per conversation in session tier', TIMEOUT, async () => {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()

    // --- Part A: WorkflowLibraryScreen filters (`local` tier, `primary` vs `split`) ---
    const mountLibrary = async (opts: { store: UiStateStoreType; isSplit: boolean }) => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      const { port, ctx, actionCalls } = createHostPortAndCtx({
        pluginId: 'builtin:workflow',
        docs: { 'runs-signal': { rev: 1, runningCount: 0 } },
        onAction: (_pluginId, actionId) => {
          if (actionId === 'list') return { workflows: [] }
          if (actionId === 'runs') return { runs: [] }
          return {}
        },
      })

      await act(async () => {
        root.render(
          e(
            UiStateProvider,
            { store: opts.store },
            e(
              UiStateScope,
              { owner: 'plugin:builtin:workflow', lockOwner: true },
              e(
                PluginClientHostContext.Provider,
                { value: port },
                e(
                  PluginClientContext.Provider,
                  { value: ctx },
                  e(loaded.WorkflowLibraryScreen, {
                    pluginId: 'builtin:workflow',
                    screenId: 'library',
                    isSplit: opts.isSplit,
                    params: { tab: 'runs' },
                    setParams: () => {},
                    inlineDrawer: true,
                  }),
                ),
              ),
            ),
          ),
        )
      })
      await flushMacrotask()
      await act(async () => {})

      return {
        host,
        actionCalls,
        unmount: () => {
          act(() => root.unmount())
          host.remove()
        },
      }
    }

    const libStore1 = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const lib1 = await mountLibrary({ store: libStore1, isSplit: false })
    try {
      const standaloneTab = [
        ...lib1.host.querySelectorAll<HTMLButtonElement>('.wf-runs-filter-bar [role="tab"]'),
      ].find((b) => (b.textContent ?? '').includes('Standalone'))!
      await act(async () => {
        standaloneTab.click()
      })
      await flushMacrotask()
      await act(async () => {})

      // Open Radix Select for status filter and choose "Failed"
      const statusTrigger = lib1.host.querySelector<HTMLButtonElement>(
        '.wf-runs-status-select button[role="combobox"]',
      )!
      await act(async () => {
        statusTrigger.click()
      })
      const failedOpt = [...lib1.host.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        /failed/i.test(el.textContent ?? ''),
      )!
      await act(async () => {
        failedOpt.click()
      })
      await flushMacrotask()
      await act(async () => {})

      assert.equal(
        libStore1.get(
          { owner: 'plugin:builtin:workflow', key: 'runs-mode-filter', scopeKey: 'primary' },
          'all',
          { tier: 'local' },
        ),
        'standalone',
      )
      assert.equal(
        libStore1.get(
          { owner: 'plugin:builtin:workflow', key: 'runs-status-filter', scopeKey: 'primary' },
          'all',
          { tier: 'local' },
        ),
        'failed',
      )
    } finally {
      lib1.unmount()
      libStore1.dispose()
    }

    // Remount primary with FRESH sessionStorage (proving `local` tier!) -> queries `standalone: true, status: 'failed'`
    const libStore2 = new UiStateStore({
      localStorage,
      sessionStorage: createMemoryStorage(),
      autoBindUnload: false,
    })
    const lib2 = await mountLibrary({ store: libStore2, isSplit: false })
    try {
      assert.ok(
        lib2.actionCalls.some(
          (c) =>
            c.actionId === 'runs' &&
            c.input['standalone'] === true &&
            c.input['status'] === 'failed',
        ),
        'primary WorkflowLibraryScreen must restore persisted local filters on remount',
      )
    } finally {
      lib2.unmount()
      libStore2.dispose()
    }

    // Corrupt enum values in localStorage are safely rejected by strict parsers and fall back to 'all'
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

    // Split scope (`isSplit: true`) stays isolated from primary filters and rejects corrupt enum values
    const libStoreSplit = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    const libSplit = await mountLibrary({ store: libStoreSplit, isSplit: true })
    try {
      assert.ok(
        libSplit.actionCalls.some(
          (c) =>
            c.actionId === 'runs' &&
            c.input['standalone'] === undefined &&
            c.input['status'] === undefined,
        ),
        'split WorkflowLibraryScreen uses separate split scope and starts at all/all',
      )
    } finally {
      libSplit.unmount()
      libStoreSplit.dispose()
    }

    // --- Part B: WorkflowWorkbenchPanel expanded run cards (`session` tier, `conv:<id>`) ---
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

    const mountWorkbench = async (store: UiStateStoreType) => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      const { port, ctx } = createHostPortAndCtx({
        pluginId: 'builtin:workflow',
        conversations: [conv80],
        sessionDocs: {
          'builtin:workflow/runs/80': {
            hasValue: true,
            deleted: false,
            connected: true,
            value: { runs: runs80 },
          },
        },
      })

      await act(async () => {
        root.render(
          e(
            UiStateProvider,
            { store },
            e(
              UiStateScope,
              { owner: 'plugin:builtin:workflow', lockOwner: true },
              e(
                PluginClientHostContext.Provider,
                { value: port },
                e(
                  PluginClientContext.Provider,
                  { value: ctx },
                  e(loaded.WorkflowWorkbenchPanel, { conversation: conv80 }),
                ),
              ),
            ),
          ),
        )
      })
      await flushMacrotask()
      await act(async () => {})

      return {
        host,
        unmount: () => {
          act(() => root.unmount())
          host.remove()
        },
      }
    }

    const wbSession = createMemoryStorage()
    const wbStore1 = new UiStateStore({
      localStorage: createMemoryStorage(),
      sessionStorage: wbSession,
      autoBindUnload: false,
    })
    const wb1 = await mountWorkbench(wbStore1)
    try {
      const toggleA = wb1.host.querySelector<HTMLButtonElement>(
        '[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]',
      )!
      assert.equal(toggleA.getAttribute('aria-expanded'), 'false')
      await act(async () => {
        toggleA.click()
      })
      assert.equal(toggleA.getAttribute('aria-expanded'), 'true')
      const expandResultBtn = [...wb1.host.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) =>
          (b.textContent ?? '').includes('Expand') &&
          b.closest('[data-run-id="wf_done_a"]') !== null,
      )!
      await act(async () => {
        expandResultBtn.click()
      })
      assert.ok(wb1.host.querySelector('[data-run-id="wf_done_a"] .wf-result-markdown') !== null)
    } finally {
      wb1.unmount()
      wbStore1.dispose()
    }

    // Remount with SAME sessionStorage (simulating F5 refresh) -> wf_done_a & its result stay expanded
    const wbStore2 = new UiStateStore({
      localStorage: createMemoryStorage(),
      sessionStorage: wbSession,
      autoBindUnload: false,
    })
    const wb2 = await mountWorkbench(wbStore2)
    try {
      assert.equal(
        wb2.host
          .querySelector('[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')
          ?.getAttribute('aria-expanded'),
        'true',
        'expanded run ID restored from session tier across F5',
      )
      assert.equal(
        wb2.host
          .querySelector('[data-run-id="wf_done_b"] .helmx-exec-card-main[aria-expanded]')
          ?.getAttribute('aria-expanded'),
        'false',
      )
      assert.ok(
        wb2.host.querySelector('[data-run-id="wf_done_a"] .wf-result-markdown') !== null,
        'expanded result panel restored from session tier across F5',
      )

      // Evicting conv:80 collapses cards cleanly
      await act(async () => {
        wbStore2.evictScope('conv:80')
      })
      assert.equal(
        wb2.host
          .querySelector('[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')
          ?.getAttribute('aria-expanded'),
        'false',
      )
    } finally {
      wb2.unmount()
      wbStore2.dispose()
    }

    // Remount with FRESH sessionStorage (simulating browser close/reopen) -> starts collapsed
    const wbStore3 = new UiStateStore({
      localStorage,
      sessionStorage: createMemoryStorage(),
      autoBindUnload: false,
    })
    const wb3 = await mountWorkbench(wbStore3)
    try {
      assert.equal(
        wb3.host
          .querySelector('[data-run-id="wf_done_a"] .helmx-exec-card-main[aria-expanded]')
          ?.getAttribute('aria-expanded'),
        'false',
        'session-tier expanded runs clear in a fresh browser session',
      )
    } finally {
      wb3.unmount()
      wbStore3.dispose()
    }
  })
})
