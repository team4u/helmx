/**
 * Unit tests for `builtin:changes` shared state machine (`useChangesInspectorModel` & `inspector-helpers`)
 * and Screen/Workbench parity (worktree loading, generation stale-response guards, bounded file diff cache,
 * `since`/`baseCommit` handling, watched-conversation turn-settle refresh, and unified bilingual error copy).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type {
  ConversationSummary,
  PluginClientContext as PluginClientContextType,
  PluginSummary,
  ScreenProps,
} from '@helmx/protocol/browser'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import { resolveLocalizedText, type HelmxLocale } from '@helmx/ui'
import { PluginClientContext, PluginClientHostContext, ScreenParamsContext } from '@helmx/plugin-client'
import type {
  ChangesInspectorModel,
  UseChangesInspectorModelOptions,
} from '../../plugins/src/changes/client/useChangesInspectorModel.ts'
import type {
  ChangesActionRequest,
  ParsedWorkbenchParams,
  WatchedConversationSnapshot,
} from '../../plugins/src/changes/client/inspector-helpers.ts'
import {
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
} from './helpers/builtin-clients.js'
import { flushMacrotask } from './helpers/dom-harness.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

interface InspectorHelpersModule {
  resolveEffectiveWorkspaceScope: (scope: string, base: string | undefined) => string
  buildSummaryScopeKey: (parts: { targetKey: string; scope: string; commit?: string; base?: string }) => string
  buildInspectSummaryRequest: (params: Record<string, unknown>) => ChangesActionRequest
  buildInspectFileRequest: (params: Record<string, unknown>) => ChangesActionRequest
  hasConversationSettled: (
    prev: WatchedConversationSnapshot,
    next: { id: number; status: string; completionSeq: number },
  ) => boolean
  getBoundedCacheEntry: <K, V>(cache: Map<K, V>, key: K) => V | undefined
  putBoundedCacheEntry: <K, V>(cache: Map<K, V>, key: K, value: V, maxEntries?: number) => void
  readWorkbenchChangesParams: (params: Readonly<Record<string, unknown>> | undefined) => ParsedWorkbenchParams
}

interface LoadedModules {
  helpers: InspectorHelpersModule
  useChangesInspectorModel: (options: UseChangesInspectorModelOptions) => ChangesInspectorModel
  ChangesInspectorScreen: (p: Partial<ScreenProps>) => React.ReactElement
  ChangesWorkbenchPanel: (p: {
    conversation?: ConversationSummary
    params?: Readonly<Record<string, unknown>>
  }) => React.ReactElement
}

let loaded: LoadedModules

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Session ${id}`,
    profileId: 'assistant',
    tags: [],
    ownedBy: 'human',
    cwd: `/repo/conv-${id}`,
    model: 'faux/faux-1',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

function makeWorkspaceResult(overrides: Record<string, unknown> = {}) {
  return {
    isGitRepo: true,
    nodeId: 'local',
    cwd: '/repo/main',
    repoRoot: '/repo/main',
    currentBranch: 'main',
    currentHead: 'aaaa111122223333444455556666777788889999',
    upstream: 'origin/main',
    commitsAheadOfUpstream: 1,
    commitsBehindUpstream: 0,
    scope: 'working',
    diffBase: 'HEAD',
    commits: [
      {
        oid: 'aaaa111122223333444455556666777788889999',
        shortOid: 'aaaa111',
        subject: 'feat: latest commit',
        author: 'Dev',
        committedAt: 1_700_000_000_000,
        unpushed: true,
      },
    ],
    commitsTruncated: false,
    summary: { totalFiles: 2, additions: 5, deletions: 2, untrackedCount: 0, dirtyFileCount: 2 },
    files: [
      { path: 'src/a.ts', status: 'M', additions: 3, deletions: 1, binary: false, untracked: false },
      { path: 'src/b.ts', status: 'M', additions: 2, deletions: 1, binary: false, untracked: false },
    ],
    filesTruncated: false,
    ...overrides,
  }
}

function makeWorktreeRecord(id: string, parentConversationId: number, conversationId?: number) {
  return {
    id,
    nodeId: 'local',
    repoRoot: '/repo/main',
    path: `/repo/.helmx-worktrees/${id}`,
    branch: `helmx/${id}`,
    baseCommit: 'bbbb111122223333444455556666777788889999',
    parentConversationId,
    ...(conversationId !== undefined ? { conversationId } : {}),
    status: 'active',
    createdAt: 1000,
  }
}

function makeWorktreeInspect(record = makeWorktreeRecord('wt-1', 1, 8), overrides: Record<string, unknown> = {}) {
  return {
    record,
    exists: true,
    currentBranch: record.branch,
    currentHead: 'cccc111122223333444455556666777788889999',
    commitsAhead: 1,
    unmergedCommits: 1,
    diffBase: 'baseCommit',
    scope: 'all',
    commits: [
      {
        oid: 'cccc111122223333444455556666777788889999',
        shortOid: 'cccc111',
        subject: 'feat: wt commit',
        author: 'Agent',
        committedAt: 1_700_000_500_000,
      },
    ],
    commitsTruncated: false,
    summary: { totalFiles: 1, additions: 2, deletions: 0, untrackedCount: 0, dirtyFileCount: 0 },
    files: [{ path: 'src/wt.ts', status: 'A', additions: 2, deletions: 0, binary: false, untracked: false }],
    filesTruncated: false,
    ...overrides,
  }
}

function makeDiffFileResult(filePath: string, lineText = `updated ${filePath}`) {
  return {
    kind: 'diff',
    filePath,
    status: 'M',
    additions: 1,
    deletions: 1,
    hunks: [
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        header: '@@ -1,1 +1,1 @@',
        rows: [
          { kind: 'remove', oldLine: 1, text: `old ${filePath}` },
          { kind: 'add', newLine: 1, text: lineText },
        ],
      },
    ],
  }
}

function createModelHarness(options: {
  locale?: HelmxLocale
  conversationId?: number
  conversations?: ConversationSummary[]
  worktreeEnabled?: boolean
  onAction: (pluginId: string, actionId: string, input: Record<string, unknown>) => unknown
}) {
  const actionCalls: Array<{ pluginId: string; actionId: string; input: Record<string, unknown> }> = []
  const splitScreens: string[] = []
  let workbenchCloses = 0
  let currentConversations = [...(options.conversations ?? [makeConv(1)])]
  const convListeners = new Set<() => void>()
  const noopUnsub = () => () => {}
  const emptyAsks: [] = []
  const docState = { hasValue: false, deleted: false, connected: true, value: undefined }

  const plugins: PluginSummary[] = [
    {
      id: 'builtin:changes',
      name: { en: 'Changes', 'zh-CN': '改动' },
      version: '0.1.0',
      enabled: true,
      builtin: true,
      status: 'active',
    } as unknown as PluginSummary,
    ...(options.worktreeEnabled === false
      ? []
      : [
          {
            id: 'builtin:worktree',
            name: { en: 'Managed Worktrees', 'zh-CN': '受管工作树' },
            version: '0.1.0',
            enabled: true,
            builtin: true,
            status: 'active',
          } as unknown as PluginSummary,
        ]),
  ]
  const pluginsSnapshot = { plugins, screens: [] }
  const locale = options.locale ?? 'en'

  const port: PluginClientHostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: noopUnsub,
    getTheme: () => 'dark',
    getLocale: () => locale,
    subscribePrefs: noopUnsub,
    getConversations: () => currentConversations,
    subscribeConversations: (listener) => {
      convListeners.add(listener)
      return () => {
        convListeners.delete(listener)
      }
    },
    getConversationSummary: (id) => currentConversations.find((c) => c.id === id),
    subscribeConversationSummary: (_id, listener) => {
      convListeners.add(listener)
      return () => {
        convListeners.delete(listener)
      }
    },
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
    getPluginDocValue: () => undefined,
    subscribePluginDoc: noopUnsub,
    ensurePluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: noopUnsub,
    getSessionDocState: () => docState,
    invokePluginAction: async (pluginId, actionId, input) => {
      const rec = (input ?? {}) as Record<string, unknown>
      actionCalls.push({ pluginId, actionId, input: rec })
      return options.onAction(pluginId, actionId, rec)
    },
    submitConversationInput: async () => {},
    openTarget: (target, opts) => {
      if (opts?.split === true) splitScreens.push(target)
    },
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    openWorkbench: () => {},
    setWorkbenchOpen: (open) => {
      if (!open) workbenchCloses += 1
    },
    setWorkbenchTab: () => {},
    notify: () => {},
    loadConversationDetail: () => undefined,
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: {
      view: ({ text }: { text: string }) => e('div', null, text),
      codeBlock: ({ code }: { code: string }) => e('pre', null, code),
    },
  }

  const ctx: PluginClientContextType = {
    pluginId: 'builtin:changes',
    callAction: (actionId, input, callOpts) =>
      port.invokePluginAction(callOpts?.pluginId ?? 'builtin:changes', actionId, input, callOpts?.conversationId),
    fetchRoute: async () => {
      throw new Error('unused')
    },
    submitInput: async () => {},
    openScreen: (target) => port.openTarget(target),
    openSplitScreen: (target) => port.openTarget(target, { split: true }),
    openAgentStandby: (profileId, opts) => port.openAgentStandby(profileId, opts),
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => port.setWorkbenchOpen(false),
    notify: () => {},
    getPluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    ...(options.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
    theme: 'dark',
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }

  const updateConversation = async (next: ConversationSummary): Promise<void> => {
    currentConversations = currentConversations.some((c) => c.id === next.id)
      ? currentConversations.map((c) => (c.id === next.id ? next : c))
      : [...currentConversations, next]
    await act(async () => {
      for (const listener of convListeners) listener()
    })
    await act(async () => {
      await flushMacrotask(0)
    })
  }

  const mountHook = async (initialOptions: UseChangesInspectorModelOptions) => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    let latestModel!: ChangesInspectorModel
    let setHookOptions!: (next: UseChangesInspectorModelOptions) => void

    function Probe() {
      const [hookOptions, setOpts] = useState<UseChangesInspectorModelOptions>(initialOptions)
      setHookOptions = setOpts
      latestModel = loaded.useChangesInspectorModel(hookOptions)
      return e('div', { 'data-ready': String(latestModel.hasReadySummary) })
    }

    await act(async () => {
      root.render(
        e(
          PluginClientHostContext.Provider,
          { value: port },
          e(PluginClientContext.Provider, { value: ctx }, e(Probe)),
        ),
      )
    })
    await act(async () => {
      await flushMacrotask(0)
    })

    return {
      get model(): ChangesInspectorModel {
        return latestModel
      },
      updateOptions: async (next: UseChangesInspectorModelOptions) => {
        await act(async () => {
          setHookOptions(next)
        })
        await act(async () => {
          await flushMacrotask(0)
        })
      },
      flush: async () => {
        await act(async () => {
          await flushMacrotask(0)
        })
      },
      unmount: () => {
        act(() => root.unmount())
        container.remove()
      },
    }
  }

  const mountElement = async (element: React.ReactElement, initialParams?: Record<string, string>) => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    // Swapped by `rerender` so the same root keeps the plugin element mounted in place, the way the
    // host's `WorkbenchPluginTabPane` (keyed by `${conversationId}:${tab.id}`) receives new params.
    let currentElement = element

    function Wrapper() {
      const [params, setParamsState] = useState<Record<string, string>>(() => ({ ...(initialParams ?? {}) }))
      const scope = {
        params,
        isSplit: false,
        setParams: (patch: Record<string, string | undefined>) => {
          setParamsState((prev) => {
            const next = { ...prev }
            for (const [k, v] of Object.entries(patch)) {
              if (v === undefined || v === '') delete next[k]
              else next[k] = v
            }
            return next
          })
        },
      }
      return e(
        PluginClientHostContext.Provider,
        { value: port },
        e(
          PluginClientContext.Provider,
          { value: ctx },
          e(ScreenParamsContext.Provider, { value: scope }, currentElement),
        ),
      )
    }

    await act(async () => {
      root.render(e(Wrapper))
    })
    await act(async () => {
      await flushMacrotask(0)
    })

    return {
      container,
      rerender: async (nextElement: React.ReactElement) => {
        currentElement = nextElement
        await act(async () => {
          root.render(e(Wrapper))
        })
        await act(async () => {
          await flushMacrotask(0)
        })
      },
      unmount: () => {
        act(() => root.unmount())
        container.remove()
      },
    }
  }

  return {
    actionCalls,
    splitScreens,
    get workbenchCloses() {
      return workbenchCloses
    },
    updateConversation,
    mountHook,
    mountElement,
  }
}

describe('changes-inspector-model', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces({ realHooks: true })
    const [helpersMod, modelMod, screenMod, wbMod] = await Promise.all([
      importBuiltinClientModule('builtin:changes', 'inspector-helpers.ts'),
      importBuiltinClientModule('builtin:changes', 'useChangesInspectorModel.ts'),
      importBuiltinClientModule('builtin:changes', 'screen.tsx'),
      importBuiltinClientModule('builtin:changes', 'workbench.tsx'),
    ])
    loaded = {
      helpers: helpersMod as unknown as InspectorHelpersModule,
      useChangesInspectorModel: modelMod['useChangesInspectorModel'] as LoadedModules['useChangesInspectorModel'],
      ChangesInspectorScreen: screenMod['ChangesInspectorScreen'] as LoadedModules['ChangesInspectorScreen'],
      ChangesWorkbenchPanel: wbMod['ChangesWorkbenchPanel'] as LoadedModules['ChangesWorkbenchPanel'],
    }
  })

  test('pure helpers: since/baseCommit resolution, request builders, LRU cache, settle detection, and workbench param reconciliation', () => {
    const h = loaded.helpers

    assert.equal(h.resolveEffectiveWorkspaceScope('since', 'abc1234'), 'since')
    assert.equal(h.resolveEffectiveWorkspaceScope('since', undefined), 'working')
    assert.equal(h.resolveEffectiveWorkspaceScope('unpushed', undefined), 'unpushed')

    // Request builders: workspace `since` + `baseCommit` vs missing `base`
    assert.deepEqual(
      h.buildInspectSummaryRequest({
        selection: { kind: 'workspace', conversationId: 4 },
        worktreeScope: 'all',
        workspaceScope: 'since',
        base: 'deadbeef',
      }),
      {
        actionId: 'inspect_workspace',
        input: { conversationId: 4, scope: 'since', baseCommit: 'deadbeef' },
      },
    )
    assert.deepEqual(
      h.buildInspectSummaryRequest({
        selection: { kind: 'workspace', conversationId: 4 },
        worktreeScope: 'all',
        workspaceScope: 'since',
      }),
      {
        actionId: 'inspect_workspace',
        input: { conversationId: 4, scope: 'working' },
      },
    )
    assert.deepEqual(
      h.buildInspectFileRequest({
        selection: { kind: 'workspace', conversationId: 4 },
        filePath: 'src/new.ts',
        oldPath: 'src/old.ts',
        worktreeScope: 'all',
        workspaceScope: 'since',
        base: 'deadbeef',
      }),
      {
        actionId: 'inspect_workspace_file',
        input: {
          conversationId: 4,
          filePath: 'src/new.ts',
          oldPath: 'src/old.ts',
          scope: 'since',
          baseCommit: 'deadbeef',
        },
      },
    )
    assert.deepEqual(
      h.buildInspectFileRequest({
        selection: { kind: 'worktree', worktreeId: 'wt-9' },
        filePath: 'src/wt.ts',
        worktreeScope: 'committed',
        workspaceScope: 'working',
        commit: '1234567',
      }),
      {
        actionId: 'inspect_worktree_file',
        pluginId: 'builtin:worktree',
        input: {
          worktreeId: 'wt-9',
          filePath: 'src/wt.ts',
          scope: 'committed',
          commit: '1234567',
        },
      },
    )

    // Bounded LRU cache eviction and recency refresh
    const cache = new Map<string, number>()
    h.putBoundedCacheEntry(cache, 'k1', 1, 2)
    h.putBoundedCacheEntry(cache, 'k2', 2, 2)
    assert.equal(h.getBoundedCacheEntry(cache, 'k1'), 1) // refreshes k1
    h.putBoundedCacheEntry(cache, 'k3', 3, 2) // evicts k2, keeps k1 & k3
    assert.equal(cache.has('k2'), false)
    assert.equal(cache.get('k1'), 1)
    assert.equal(cache.get('k3'), 3)

    // Turn-settle detection
    assert.equal(
      h.hasConversationSettled({ id: 1, status: 'working', completionSeq: 2 }, { id: 1, status: 'idle', completionSeq: 2 }),
      true,
    )
    assert.equal(
      h.hasConversationSettled({ id: 1, status: 'idle', completionSeq: 2 }, { id: 1, status: 'idle', completionSeq: 3 }),
      true,
    )
    assert.equal(
      h.hasConversationSettled({ id: 1, status: 'working', completionSeq: 2 }, { id: 2, status: 'idle', completionSeq: 5 }),
      false,
    )
    assert.equal(
      h.hasConversationSettled({ id: 1, status: 'idle', completionSeq: 2 }, { id: 1, status: 'working', completionSeq: 2 }),
      false,
    )

    // Workbench param parsing (including `since` + `base`): a `since` scope without a base falls back to working scope
    const missingBase = h.readWorkbenchChangesParams({ scope: 'since' })
    assert.equal(missingBase.workspaceScope, 'working')
    assert.equal(missingBase.base, undefined)
  })

  test('useChangesInspectorModel: guards stale summary, file, and worktree responses across rapid changes', async () => {
    const wtDeferred1 = createDeferred<unknown>()
    const wtDeferred2 = createDeferred<unknown>()
    const sumDeferred1 = createDeferred<unknown>()
    const sumDeferred2 = createDeferred<unknown>()
    const fileDeferred1 = createDeferred<unknown>()
    const fileDeferred2 = createDeferred<unknown>()
    let wtCall = 0
    let sumCall = 0

    const harness = createModelHarness({
      conversationId: 1,
      onAction: (pluginId, actionId, input) => {
        if (pluginId === 'builtin:worktree' && actionId === 'list_worktrees') {
          wtCall += 1
          return wtCall === 1 ? wtDeferred1.promise : wtDeferred2.promise
        }
        if (actionId === 'inspect_workspace') {
          sumCall += 1
          return sumCall === 1 ? sumDeferred1.promise : sumDeferred2.promise
        }
        if (actionId === 'inspect_workspace_file') {
          return input['filePath'] === 'src/a.ts' ? fileDeferred1.promise : fileDeferred2.promise
        }
        return {}
      },
    })

    const mounted = await harness.mountHook({
      selection: { kind: 'workspace', conversationId: 1 },
      worktreeScope: 'all',
      workspaceScope: 'working',
      autoSelectFirstFile: true,
      searchQuery: '',
      fallbackConversationId: 1,
    })

    try {
      assert.equal(mounted.model.summaryLoading, true)

      // Switch to `unpushed` BEFORE `working` resolves
      await mounted.updateOptions({
        selection: { kind: 'workspace', conversationId: 1 },
        worktreeScope: 'all',
        workspaceScope: 'unpushed',
        autoSelectFirstFile: true,
        searchQuery: '',
        fallbackConversationId: 1,
      })

      // Resolve newer summary (`unpushed`) first
      await act(async () => {
        sumDeferred2.resolve(
          makeWorkspaceResult({
            scope: 'unpushed',
            diffBase: 'upstream',
            files: [
              { path: 'src/a.ts', status: 'M', additions: 1, deletions: 0, binary: false, untracked: false },
              { path: 'src/b.ts', status: 'M', additions: 2, deletions: 0, binary: false, untracked: false },
            ],
          }),
        )
      })
      await mounted.flush()
      assert.equal(mounted.model.currentWorkspace?.isGitRepo, true)
      if (mounted.model.currentWorkspace?.isGitRepo) {
        assert.equal(mounted.model.currentWorkspace.scope, 'unpushed')
      }
      assert.equal(mounted.model.summaryLoading, false)

      // Now reject the stale older summary (`working`) -> MUST be ignored
      await act(async () => {
        sumDeferred1.reject(new Error('stale summary boom'))
      })
      await mounted.flush()
      assert.equal(mounted.model.summaryError, undefined)
      assert.equal(mounted.model.summaryLoading, false)
      assert.equal(mounted.model.currentWorkspace?.isGitRepo, true)

      // File diff race: `src/a.ts` is in-flight; switch to `src/b.ts` and resolve `src/b.ts` first
      await mounted.updateOptions({
        selection: { kind: 'workspace', conversationId: 1 },
        worktreeScope: 'all',
        workspaceScope: 'unpushed',
        filePath: 'src/b.ts',
        autoSelectFirstFile: true,
        searchQuery: '',
        fallbackConversationId: 1,
      })
      await act(async () => {
        fileDeferred2.resolve(makeDiffFileResult('src/b.ts', 'fresh B'))
      })
      await mounted.flush()
      assert.equal(mounted.model.activeFileResult?.filePath, 'src/b.ts')
      assert.equal(mounted.model.fileLoading, false)

      // Late resolution of stale `src/a.ts` must NOT overwrite `src/b.ts`
      await act(async () => {
        fileDeferred1.resolve(makeDiffFileResult('src/a.ts', 'stale A'))
      })
      await mounted.flush()
      assert.equal(mounted.model.activeFileResult?.filePath, 'src/b.ts')
      assert.equal(mounted.model.fileError, undefined)

      // Worktree list race: trigger refresh so list_worktrees #2 starts while #1 is pending
      await act(async () => {
        mounted.model.refresh()
      })
      await mounted.flush()
      await act(async () => {
        wtDeferred2.resolve({ worktrees: [makeWorktreeRecord('wt-new', 1)] })
      })
      await mounted.flush()
      assert.deepEqual(
        mounted.model.worktrees.map((w) => w.id),
        ['wt-new'],
      )
      await act(async () => {
        wtDeferred1.resolve({ worktrees: [makeWorktreeRecord('wt-stale', 1)] })
      })
      await mounted.flush()
      assert.deepEqual(
        mounted.model.worktrees.map((w) => w.id),
        ['wt-new'],
        'Stale list_worktrees response must be ignored after refresh',
      )
    } finally {
      mounted.unmount()
    }
  })

  test('useChangesInspectorModel: caches file diffs, bypasses cache on reload/refresh, respects autoSelectFirstFile and worktreeEnabled', async () => {
    let fileFetchCount = 0
    const harness = createModelHarness({
      conversationId: 1,
      worktreeEnabled: false,
      onAction: (_pluginId, actionId, input) => {
        if (actionId === 'inspect_workspace') return makeWorkspaceResult()
        if (actionId === 'inspect_workspace_file') {
          fileFetchCount += 1
          return makeDiffFileResult(String(input['filePath']), `fetch#${fileFetchCount}`)
        }
        return {}
      },
    })

    // 1. autoSelectFirstFile: false (Workbench mode) does NOT fetch file until filePath is specified
    const mounted = await harness.mountHook({
      selection: { kind: 'workspace', conversationId: 1 },
      worktreeScope: 'all',
      workspaceScope: 'working',
      autoSelectFirstFile: false,
      searchQuery: '',
      fallbackConversationId: 1,
    })

    try {
      assert.equal(mounted.model.worktreeEnabled, false)
      assert.equal(
        harness.actionCalls.filter((c) => c.actionId === 'list_worktrees').length,
        0,
        'list_worktrees must not run when builtin:worktree is disabled',
      )
      assert.equal(mounted.model.selectedFileEntry, undefined)
      assert.equal(fileFetchCount, 0)

      // Select src/a.ts -> fetch #1
      await mounted.updateOptions({
        selection: { kind: 'workspace', conversationId: 1 },
        worktreeScope: 'all',
        workspaceScope: 'working',
        filePath: 'src/a.ts',
        autoSelectFirstFile: false,
        searchQuery: '',
        fallbackConversationId: 1,
      })
      assert.equal(fileFetchCount, 1)
      assert.equal(mounted.model.activeFileResult?.filePath, 'src/a.ts')

      // Switch to src/b.ts -> fetch #2
      await mounted.updateOptions({
        selection: { kind: 'workspace', conversationId: 1 },
        worktreeScope: 'all',
        workspaceScope: 'working',
        filePath: 'src/b.ts',
        autoSelectFirstFile: false,
        searchQuery: '',
        fallbackConversationId: 1,
      })
      assert.equal(fileFetchCount, 2)
      assert.equal(mounted.model.activeFileResult?.filePath, 'src/b.ts')

      // Switch back to src/a.ts -> cache hit (stays at 2 fetches!)
      await mounted.updateOptions({
        selection: { kind: 'workspace', conversationId: 1 },
        worktreeScope: 'all',
        workspaceScope: 'working',
        filePath: 'src/a.ts',
        autoSelectFirstFile: false,
        searchQuery: '',
        fallbackConversationId: 1,
      })
      assert.equal(fileFetchCount, 2, 'Revisiting cached file must reuse cached diff result')
      assert.equal(mounted.model.activeFileResult?.filePath, 'src/a.ts')

      // reloadSelectedFile(true) bypasses cache -> fetch #3
      await act(async () => {
        await mounted.model.reloadSelectedFile(true)
      })
      assert.equal(fileFetchCount, 3)

      // refresh() clears cache and increments refreshSeq -> fetch #4
      await act(async () => {
        mounted.model.refresh()
      })
      await mounted.flush()
      assert.equal(fileFetchCount, 4)

      // Clearing selection resets state without calling actions
      const callsBeforeClear = harness.actionCalls.length
      await mounted.updateOptions({
        selection: undefined,
        worktreeScope: 'all',
        workspaceScope: 'working',
        autoSelectFirstFile: false,
        searchQuery: '',
      })
      assert.equal(harness.actionCalls.length, callsBeforeClear)
      assert.equal(mounted.model.currentWorkspace, undefined)
      assert.equal(mounted.model.activeFiles.length, 0)

      // Changing resetKey clears cached file diffs so revisiting the same key re-fetches cleanly
      await mounted.updateOptions({
        selection: { kind: 'workspace', conversationId: 1 },
        worktreeScope: 'all',
        workspaceScope: 'working',
        filePath: 'src/a.ts',
        autoSelectFirstFile: false,
        searchQuery: '',
        fallbackConversationId: 1,
        resetKey: 1,
      })
      const countAtReset1 = fileFetchCount
      await mounted.updateOptions({
        selection: { kind: 'workspace', conversationId: 1 },
        worktreeScope: 'all',
        workspaceScope: 'working',
        filePath: 'src/a.ts',
        autoSelectFirstFile: false,
        searchQuery: '',
        fallbackConversationId: 1,
        resetKey: 2,
      })
      assert.ok(fileFetchCount > countAtReset1, 'Changing resetKey must invalidate cached file diffs')
    } finally {
      mounted.unmount()
    }
  })

  test('useChangesInspectorModel: unified since/baseCommit handling and watched conversation turn-settle auto-refresh', async () => {
    const conv1 = makeConv(1, { status: 'working', completionSeq: 1 })
    let inspectCount = 0
    const harness = createModelHarness({
      conversationId: 1,
      conversations: [conv1],
      onAction: (pluginId, actionId, input) => {
        if (pluginId === 'builtin:worktree' && actionId === 'list_worktrees') {
          return { worktrees: [makeWorktreeRecord('wt-1', 1, 8)] }
        }
        if (actionId === 'inspect_workspace') {
          inspectCount += 1
          return makeWorkspaceResult({
            scope: input['scope'],
            diffBase: input['scope'] === 'since' ? 'baseCommit' : 'HEAD',
            ...(input['baseCommit'] !== undefined ? { baseCommit: input['baseCommit'] } : {}),
          })
        }
        if (actionId === 'inspect_workspace_file') {
          return makeDiffFileResult(String(input['filePath']))
        }
        return {}
      },
    })

    const mounted = await harness.mountHook({
      selection: { kind: 'workspace', conversationId: 1 },
      worktreeScope: 'all',
      workspaceScope: 'since',
      base: '11223344',
      autoSelectFirstFile: true,
      searchQuery: '',
      fallbackConversationId: 1,
      resetKey: 1,
    })

    try {
      assert.equal(mounted.model.activeScope, 'since')
      assert.equal(mounted.model.effectiveBase, '11223344')
      assert.equal(mounted.model.scopeSegmentItems.some((item) => item.value === 'since'), true)

      const summaryCall = harness.actionCalls.find((c) => c.actionId === 'inspect_workspace')
      assert.deepEqual(summaryCall?.input, {
        conversationId: 1,
        scope: 'since',
        baseCommit: '11223344',
      })
      const fileCall = harness.actionCalls.find((c) => c.actionId === 'inspect_workspace_file')
      assert.deepEqual(fileCall?.input, {
        conversationId: 1,
        filePath: 'src/a.ts',
        scope: 'since',
        baseCommit: '11223344',
      })

      // Turn settles (`working` -> `idle`) -> auto-refreshes summary & clears file cache
      const beforeSettleInspect = inspectCount
      await harness.updateConversation(makeConv(1, { status: 'idle', completionSeq: 2 }))
      assert.ok(inspectCount > beforeSettleInspect, 'Turn settle must trigger automatic refresh')

      // Switching `since` without `base` degrades to `working` cleanly
      await mounted.updateOptions({
        selection: { kind: 'workspace', conversationId: 1 },
        worktreeScope: 'all',
        workspaceScope: 'since',
        autoSelectFirstFile: true,
        searchQuery: '',
        fallbackConversationId: 1,
        resetKey: 1,
      })
      assert.equal(mounted.model.activeScope, 'working')
      assert.equal(mounted.model.scopeSegmentItems.some((item) => item.value === 'since'), false)
      const degradedCall = harness.actionCalls.filter((c) => c.actionId === 'inspect_workspace').at(-1)
      assert.deepEqual(degradedCall?.input, { conversationId: 1, scope: 'working' })
    } finally {
      mounted.unmount()
    }
  })

  test('Screen & Workbench share identical bilingual invalid-response error copy and Workbench supports since/baseCommit end-to-end, including the same-instance since -> working rerender', async () => {
    // 1. Bilingual invalid-response error copy parity (zh-CN) across Screen & Workbench
    for (const locale of ['en', 'zh-CN'] as const) {
      const expectedWorkspaceErr = locale === 'zh-CN' ? 'inspect_workspace 响应格式无效' : 'Invalid inspect_workspace response'
      const expectedWorktreeErr = locale === 'zh-CN' ? 'inspect_worktree 响应格式无效' : 'Invalid inspect_worktree response'
      const expectedFileErr = locale === 'zh-CN' ? '单文件差异响应格式无效' : 'Invalid inspect file response'

      const invalidWsHarness = createModelHarness({
        locale,
        conversationId: 1,
        onAction: (_pluginId, actionId) => {
          if (actionId === 'list_worktrees') return { worktrees: [] }
          if (actionId === 'inspect_workspace') return { bogus: true }
          if (actionId === 'inspect_worktree') return { bogus: true }
          return {}
        },
      })
      const screenUi = await invalidWsHarness.mountElement(e(loaded.ChangesInspectorScreen, {}), { conv: '1' })
      const wbUi = await invalidWsHarness.mountElement(e(loaded.ChangesWorkbenchPanel, { conversation: makeConv(1) }))
      try {
        assert.ok(
          (screenUi.container.textContent ?? '').includes(expectedWorkspaceErr),
          `Screen (${locale}) should show unified workspace error copy`,
        )
        assert.ok(
          (wbUi.container.textContent ?? '').includes(expectedWorkspaceErr),
          `Workbench (${locale}) should show unified workspace error copy`,
        )
      } finally {
        screenUi.unmount()
        wbUi.unmount()
      }

      const invalidWtAndFileHarness = createModelHarness({
        locale,
        conversationId: 1,
        onAction: (_pluginId, actionId) => {
          if (actionId === 'list_worktrees') return { worktrees: [] }
          if (actionId === 'inspect_worktree') return { malformed: true }
          if (actionId === 'inspect_workspace') return makeWorkspaceResult()
          if (actionId === 'inspect_workspace_file') return { kind: 'corrupted' }
          return {}
        },
      })
      const wtHook = await invalidWtAndFileHarness.mountHook({
        selection: { kind: 'worktree', worktreeId: 'wt-bad' },
        worktreeScope: 'all',
        workspaceScope: 'working',
        autoSelectFirstFile: true,
        searchQuery: '',
      })
      try {
        assert.equal(wtHook.model.summaryError, expectedWorktreeErr)

        // Switching to valid workspace with malformed file diff clears summaryError and sets unified fileError
        await wtHook.updateOptions({
          selection: { kind: 'workspace', conversationId: 1 },
          worktreeScope: 'all',
          workspaceScope: 'working',
          autoSelectFirstFile: true,
          searchQuery: '',
        })
        assert.equal(wtHook.model.summaryError, undefined)
        assert.equal(wtHook.model.fileError, expectedFileErr)
      } finally {
        wtHook.unmount()
      }
    }

    // 2. ChangesWorkbenchPanel supports `params: { scope: 'since', base }` inline without nested split
    const wbSinceHarness = createModelHarness({
      conversationId: 1,
      onAction: (_pluginId, actionId, input) => {
        if (actionId === 'list_worktrees') return { worktrees: [makeWorktreeInspect().record] }
        if (actionId === 'inspect_workspace') {
          return makeWorkspaceResult({
            scope: input['scope'],
            diffBase: input['scope'] === 'since' ? 'baseCommit' : 'HEAD',
            ...(input['baseCommit'] !== undefined ? { baseCommit: input['baseCommit'] } : {}),
          })
        }
        if (actionId === 'inspect_workspace_file') {
          return makeDiffFileResult(String(input['filePath']), 'since baseline diff')
        }
        return {}
      },
    })
    const wbSinceUi = await wbSinceHarness.mountElement(
      e(loaded.ChangesWorkbenchPanel, {
        conversation: makeConv(1),
        params: { scope: 'since', base: 'abc1234', file: 'src/a.ts' },
      }),
    )
    try {
      const text = wbSinceUi.container.textContent ?? ''
      assert.match(text, /Since/)
      assert.match(text, /since baseline diff/)

      const summaryReq = wbSinceHarness.actionCalls.find((c) => c.actionId === 'inspect_workspace')
      assert.deepEqual(summaryReq?.input, { conversationId: 1, scope: 'since', baseCommit: 'abc1234' })
      const fileReq = wbSinceHarness.actionCalls.find((c) => c.actionId === 'inspect_workspace_file')
      assert.deepEqual(fileReq?.input, {
        conversationId: 1,
        filePath: 'src/a.ts',
        scope: 'since',
        baseCommit: 'abc1234',
      })

      assert.ok(wbSinceUi.container.querySelector('.chg-wb-stage .helmx-master-detail') !== null)
      assert.ok(wbSinceUi.container.querySelector('.chg-viewer') !== null)
      assert.ok(wbSinceUi.container.querySelector('button[aria-label="Open in split view"]') === null)

      // 3. Same mounted panel, new `workbenchParams` object for the same conversation (host `openWorkbench`
      //    replaces params under the unchanged `${conversationId}:${tab.id}` key): `since` -> `working`
      //    drops the stale base while keeping the conversation and the selected file.
      const callsBeforeScopeSwitch = wbSinceHarness.actionCalls.length
      await wbSinceUi.rerender(
        e(loaded.ChangesWorkbenchPanel, { conversation: makeConv(1), params: { scope: 'working' } }),
      )
      assert.deepEqual(
        wbSinceHarness.actionCalls.slice(callsBeforeScopeSwitch).map((c) => [c.actionId, c.input]),
        [
          ['inspect_workspace', { conversationId: 1, scope: 'working' }],
          ['inspect_workspace_file', { conversationId: 1, filePath: 'src/a.ts', scope: 'working' }],
        ],
      )
      assert.doesNotMatch(wbSinceUi.container.textContent ?? '', /Since/)

      // 4. A later `since` deep link without an explicit base must not resurrect the dropped base: it
      //    resolves to the working scope (no base) exactly like a first mount, so the selection is
      //    unchanged and the model issues no refetch.
      const callsBeforeBaselessSince = wbSinceHarness.actionCalls.length
      await wbSinceUi.rerender(
        e(loaded.ChangesWorkbenchPanel, { conversation: makeConv(1), params: { scope: 'since' } }),
      )
      assert.deepEqual(wbSinceHarness.actionCalls.slice(callsBeforeBaselessSince), [])
    } finally {
      wbSinceUi.unmount()
    }
  })

  test('diff-model path helpers and useChangesInspectorModel explicit-file miss + authoritative file-open target', async () => {
    const {
      joinRepoFilePath,
      resolveRepoRelativeFilePath,
      firstDiffStartLine,
      parseGitDiffFileResult,
    } = await import('../../plugins/src/changes/client/diff-model.js')

    // Path alignment helpers (subdirectory cwd, outside repoRoot, traversal, Windows drive)
    assert.equal(joinRepoFilePath('/repo/main/', '/packages/web/src/App.tsx'), '/repo/main/packages/web/src/App.tsx')
    assert.equal(joinRepoFilePath('C:\\repo\\main\\', 'src/a.ts'), 'C:/repo/main/src/a.ts')
    assert.equal(
      resolveRepoRelativeFilePath({
        repoRoot: '/repo/main',
        cwd: '/repo/main/packages/web',
        path: 'src/App.tsx',
      }),
      'packages/web/src/App.tsx',
    )
    assert.equal(
      resolveRepoRelativeFilePath({
        repoRoot: '/repo/main',
        cwd: '/repo/main/packages/web',
        path: 'src/App.tsx',
        resolvedPath: '/repo/main/packages/web/src/App.tsx',
      }),
      'packages/web/src/App.tsx',
    )
    assert.equal(
      resolveRepoRelativeFilePath({
        repoRoot: '/repo/main',
        cwd: '/repo/main',
        path: '../outside/secret.txt',
      }),
      undefined,
      'files escaping repoRoot must return undefined',
    )
    assert.equal(
      resolveRepoRelativeFilePath({
        repoRoot: '/repo/main',
        cwd: '/repo/main',
        path: '/etc/nginx/nginx.conf',
        resolvedPath: '/etc/nginx/nginx.conf',
      }),
      undefined,
    )
    assert.equal(firstDiffStartLine(parseGitDiffFileResult(makeDiffFileResult('src/a.ts'))), 1)
    assert.equal(firstDiffStartLine({ kind: 'unchanged', filePath: 'src/a.ts' }), undefined)

    // Explicit filePath missing from activeFiles must NOT silently fall back to activeFiles[0]
    const conv1 = makeConv(1, { nodeId: 'local' })
    const remoteWt = {
      ...makeWorktreeRecord('wt-remote', 1),
      nodeId: 'node-remote',
      path: '/remote/.helmx-worktrees/wt-remote',
      conversationId: undefined,
    }
    const harness = createModelHarness({
      conversationId: 1,
      conversations: [conv1],
      onAction: (pluginId, actionId, input) => {
        if (pluginId === 'builtin:worktree' && actionId === 'list_worktrees') {
          return { worktrees: [remoteWt] }
        }
        if (pluginId === 'builtin:worktree' && actionId === 'inspect_worktree') {
          return { ...makeWorktreeInspect(), record: remoteWt }
        }
        if (actionId === 'inspect_workspace') return makeWorkspaceResult()
        if (actionId === 'inspect_workspace_file') return makeDiffFileResult(String(input['filePath']))
        return {}
      },
    })

    const mounted = await harness.mountHook({
      selection: { kind: 'workspace', conversationId: 1 },
      worktreeScope: 'all',
      workspaceScope: 'working',
      filePath: 'src/clean-file.ts',
      autoSelectFirstFile: true,
      searchQuery: '',
      fallbackConversationId: 1,
      resetKey: 1,
    })
    try {
      assert.equal(mounted.model.explicitFile, undefined)
      assert.equal(mounted.model.isExplicitFileMissing, true)
      assert.equal(mounted.model.requestedFilePath, 'src/clean-file.ts')
      assert.equal(mounted.model.selectedFileEntry, undefined, 'must not silently open unrelated activeFiles[0]')
      assert.equal(mounted.model.fileOpenConversationId, 1)
      assert.equal(mounted.model.fileOpenRootPath, '/repo/main')
      assert.equal(
        harness.actionCalls.filter((c) => c.actionId === 'inspect_workspace_file').length,
        0,
        'must not fetch diff for an unrelated file when explicit filePath missed',
      )

      // Remote worktree with no child conversation and mismatched parent nodeId must disable file opening
      await mounted.updateOptions({
        selection: { kind: 'worktree', worktreeId: 'wt-remote' },
        worktreeScope: 'all',
        workspaceScope: 'working',
        autoSelectFirstFile: true,
        searchQuery: '',
        fallbackConversationId: 1,
        resetKey: 1,
      })
      assert.equal(mounted.model.fileOpenConversationId, undefined)
      assert.equal(mounted.model.fileOpenRootPath, undefined)

      // Pure terminal workspace selection has no conversationId and must not expose fileOpenConversationId
      await mounted.updateOptions({
        selection: { kind: 'workspace', terminalId: 'term-1' },
        worktreeScope: 'all',
        workspaceScope: 'working',
        autoSelectFirstFile: true,
        searchQuery: '',
        resetKey: 'term-1',
      })
      assert.equal(mounted.model.fileOpenConversationId, undefined)
    } finally {
      mounted.unmount()
    }
  })
})
