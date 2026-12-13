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
import type { ConversationSummary, PluginSummary, ScreenProps } from '@helmx/protocol/browser'
import type { HelmxLocale } from '@helmx/ui'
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
  extractConversationTurnChanges,
  findTurnChangeGroup,
  normalizeTurnFilePath,
} from '../../plugins/src/changes/client/turn-changes-model.js'
import {
  firstDiffStartLine,
  joinRepoFilePath,
  parseGitDiffFileResult,
  resolveRepoRelativeFilePath,
} from '../../plugins/src/changes/client/diff-model.js'
import {
  createBuiltinHostHarness,
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
} from './helpers/builtin-clients.js'
import { ensureHappyDom, flushMacrotask } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const e = React.createElement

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

let loaded: {
  helpers: InspectorHelpersModule
  useChangesInspectorModel: (options: UseChangesInspectorModelOptions) => ChangesInspectorModel
  ChangesInspectorScreen: (p: Partial<ScreenProps>) => React.ReactElement
  ChangesWorkbenchPanel: (p: {
    conversation?: ConversationSummary
    params?: Readonly<Record<string, unknown>>
  }) => React.ReactElement
}

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return makeConversation({
    id,
    title: `Session ${id}`,
    profileId: 'assistant',
    ownedBy: 'human',
    cwd: `/repo/conv-${id}`,
    model: 'faux/faux-1',
    thinkingLevel: '',
    stateChangeSeq: 1,
    completionSeq: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  })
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
  const plugins: PluginSummary[] = [
    makePlugin({ id: 'builtin:changes', name: { en: 'Changes', 'zh-CN': '改动' }, version: '0.1.0', status: 'active' }),
    ...(options.worktreeEnabled === false
      ? []
      : [makePlugin({
        id: 'builtin:worktree',
        name: { en: 'Managed Worktrees', 'zh-CN': '受管工作树' },
        version: '0.1.0',
        status: 'active',
      })]),
  ]
  const host = createBuiltinHostHarness({
    pluginId: 'builtin:changes',
    locale: options.locale,
    conversationId: options.conversationId,
    conversations: options.conversations ?? [makeConv(1)],
    plugins,
    onAction: options.onAction,
  })

  const mountHook = async (initialOptions: UseChangesInspectorModelOptions) => {
    let latestModel!: ChangesInspectorModel
    let setHookOptions!: (next: UseChangesInspectorModelOptions) => void
    function Probe() {
      const [hookOptions, setOpts] = useState(initialOptions)
      setHookOptions = setOpts
      latestModel = loaded.useChangesInspectorModel(hookOptions)
      return e('div', { 'data-ready': String(latestModel.hasReadySummary) })
    }
    const mounted = await host.mount(e(Probe))
    return {
      get model() { return latestModel },
      updateOptions: async (next: UseChangesInspectorModelOptions) => {
        await act(async () => { setHookOptions(next) })
        await act(async () => { await flushMacrotask(0) })
      },
      flush: async () => { await act(async () => { await flushMacrotask(0) }) },
      unmount: mounted.unmount,
    }
  }

  return {
    actionCalls: host.logs.actions,
    updateConversation: host.updateConversation,
    mountHook,
    mountElement: host.mount,
  }
}

const baseHookOpts = (overrides: Partial<UseChangesInspectorModelOptions> = {}): UseChangesInspectorModelOptions => ({
  selection: { kind: 'workspace', conversationId: 1 },
  worktreeScope: 'all',
  workspaceScope: 'working',
  autoSelectFirstFile: true,
  searchQuery: '',
  fallbackConversationId: 1,
  ...overrides,
})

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
      useChangesInspectorModel: modelMod['useChangesInspectorModel'] as typeof loaded.useChangesInspectorModel,
      ChangesInspectorScreen: screenMod['ChangesInspectorScreen'] as typeof loaded.ChangesInspectorScreen,
      ChangesWorkbenchPanel: wbMod['ChangesWorkbenchPanel'] as typeof loaded.ChangesWorkbenchPanel,
    }
  })

  test('pure helpers: since/baseCommit resolution, request builders, LRU cache, settle detection, and workbench param reconciliation', () => {
    const h = loaded.helpers
    assert.equal(h.resolveEffectiveWorkspaceScope('since', 'abc1234'), 'since')
    assert.equal(h.resolveEffectiveWorkspaceScope('since', undefined), 'working')
    assert.equal(h.resolveEffectiveWorkspaceScope('unpushed', undefined), 'unpushed')

    assert.deepEqual(
      h.buildInspectSummaryRequest({
        selection: { kind: 'workspace', conversationId: 4 },
        worktreeScope: 'all',
        workspaceScope: 'since',
        base: 'deadbeef',
      }),
      { actionId: 'inspect_workspace', input: { conversationId: 4, scope: 'since', baseCommit: 'deadbeef' } },
    )
    assert.deepEqual(
      h.buildInspectSummaryRequest({
        selection: { kind: 'workspace', conversationId: 4 },
        worktreeScope: 'all',
        workspaceScope: 'since',
      }),
      { actionId: 'inspect_workspace', input: { conversationId: 4, scope: 'working' } },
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
        input: { worktreeId: 'wt-9', filePath: 'src/wt.ts', scope: 'committed', commit: '1234567' },
      },
    )

    const cache = new Map<string, number>()
    h.putBoundedCacheEntry(cache, 'k1', 1, 2)
    h.putBoundedCacheEntry(cache, 'k2', 2, 2)
    assert.equal(h.getBoundedCacheEntry(cache, 'k1'), 1)
    h.putBoundedCacheEntry(cache, 'k3', 3, 2)
    assert.equal(cache.has('k2'), false)
    assert.equal(cache.get('k1'), 1)
    assert.equal(cache.get('k3'), 3)

    assert.equal(
      h.hasConversationSettled(
        { id: 1, status: 'working', completionSeq: 2 },
        { id: 1, status: 'idle', completionSeq: 2 },
      ),
      true,
    )
    assert.equal(
      h.hasConversationSettled(
        { id: 1, status: 'idle', completionSeq: 2 },
        { id: 1, status: 'idle', completionSeq: 3 },
      ),
      true,
    )
    assert.equal(
      h.hasConversationSettled(
        { id: 1, status: 'working', completionSeq: 2 },
        { id: 2, status: 'idle', completionSeq: 5 },
      ),
      false,
    )
    assert.equal(
      h.hasConversationSettled(
        { id: 1, status: 'idle', completionSeq: 2 },
        { id: 1, status: 'working', completionSeq: 2 },
      ),
      false,
    )

    const missingBase = h.readWorkbenchChangesParams({ scope: 'since' })
    assert.equal(missingBase.workspaceScope, 'working')
    assert.equal(missingBase.base, undefined)
  })

  test('useChangesInspectorModel: guards stale summary, file, and worktree responses across rapid changes', async () => {
    const [wt1, wt2, sum1, sum2, file1, file2] = Array.from({ length: 6 }, () => deferred<unknown>())
    let wtCall = 0
    let sumCall = 0

    const harness = createModelHarness({
      conversationId: 1,
      onAction: (pluginId, actionId, input) => {
        if (pluginId === 'builtin:worktree' && actionId === 'list_worktrees') return ++wtCall === 1 ? wt1!.promise : wt2!.promise
        if (actionId === 'inspect_workspace') return ++sumCall === 1 ? sum1!.promise : sum2!.promise
        if (actionId === 'inspect_workspace_file') return input['filePath'] === 'src/a.ts' ? file1!.promise : file2!.promise
        return {}
      },
    })

    const mounted = await harness.mountHook(baseHookOpts())
    try {
      assert.equal(mounted.model.summaryLoading, true)
      await mounted.updateOptions(baseHookOpts({ workspaceScope: 'unpushed' }))

      await act(async () => {
        sum2!.resolve(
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
      if (mounted.model.currentWorkspace?.isGitRepo) assert.equal(mounted.model.currentWorkspace.scope, 'unpushed')
      assert.equal(mounted.model.summaryLoading, false)

      await act(async () => { sum1!.reject(new Error('stale summary boom')) })
      await mounted.flush()
      assert.equal(mounted.model.summaryError, undefined)
      assert.equal(mounted.model.summaryLoading, false)
      assert.equal(mounted.model.currentWorkspace?.isGitRepo, true)

      await mounted.updateOptions(baseHookOpts({ workspaceScope: 'unpushed', filePath: 'src/b.ts' }))
      await act(async () => { file2!.resolve(makeDiffFileResult('src/b.ts', 'fresh B')) })
      await mounted.flush()
      assert.equal(mounted.model.activeFileResult?.filePath, 'src/b.ts')
      assert.equal(mounted.model.fileLoading, false)

      await act(async () => { file1!.resolve(makeDiffFileResult('src/a.ts', 'stale A')) })
      await mounted.flush()
      assert.equal(mounted.model.activeFileResult?.filePath, 'src/b.ts')
      assert.equal(mounted.model.fileError, undefined)

      await act(async () => { mounted.model.refresh() })
      await mounted.flush()
      await act(async () => { wt2!.resolve({ worktrees: [makeWorktreeRecord('wt-new', 1)] }) })
      await mounted.flush()
      assert.deepEqual(mounted.model.worktrees.map((w) => w.id), ['wt-new'])
      await act(async () => { wt1!.resolve({ worktrees: [makeWorktreeRecord('wt-stale', 1)] }) })
      await mounted.flush()
      assert.deepEqual(mounted.model.worktrees.map((w) => w.id), ['wt-new'])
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

    const mounted = await harness.mountHook(baseHookOpts({ autoSelectFirstFile: false }))
    try {
      assert.equal(mounted.model.worktreeEnabled, false)
      assert.equal(harness.actionCalls.filter((c) => c.actionId === 'list_worktrees').length, 0)
      assert.equal(mounted.model.selectedFileEntry, undefined)
      assert.equal(fileFetchCount, 0)

      await mounted.updateOptions(baseHookOpts({ autoSelectFirstFile: false, filePath: 'src/a.ts' }))
      assert.equal(fileFetchCount, 1)
      assert.equal(mounted.model.activeFileResult?.filePath, 'src/a.ts')

      await mounted.updateOptions(baseHookOpts({ autoSelectFirstFile: false, filePath: 'src/b.ts' }))
      assert.equal(fileFetchCount, 2)
      assert.equal(mounted.model.activeFileResult?.filePath, 'src/b.ts')

      await mounted.updateOptions(baseHookOpts({ autoSelectFirstFile: false, filePath: 'src/a.ts' }))
      assert.equal(fileFetchCount, 2)
      assert.equal(mounted.model.activeFileResult?.filePath, 'src/a.ts')

      await act(async () => { await mounted.model.reloadSelectedFile(true) })
      assert.equal(fileFetchCount, 3)

      await act(async () => { mounted.model.refresh() })
      await mounted.flush()
      assert.equal(fileFetchCount, 4)

      const callsBeforeClear = harness.actionCalls.length
      await mounted.updateOptions(baseHookOpts({
        selection: undefined,
        autoSelectFirstFile: false,
        fallbackConversationId: undefined,
      }))
      assert.equal(harness.actionCalls.length, callsBeforeClear)
      assert.equal(mounted.model.currentWorkspace, undefined)
      assert.equal(mounted.model.activeFiles.length, 0)

      await mounted.updateOptions(baseHookOpts({ autoSelectFirstFile: false, filePath: 'src/a.ts', resetKey: 1 }))
      const countAtReset1 = fileFetchCount
      await mounted.updateOptions(baseHookOpts({ autoSelectFirstFile: false, filePath: 'src/a.ts', resetKey: 2 }))
      assert.ok(fileFetchCount > countAtReset1)
    } finally {
      mounted.unmount()
    }
  })

  test('useChangesInspectorModel: unified since/baseCommit handling and watched conversation turn-settle auto-refresh', async () => {
    let inspectCount = 0
    const harness = createModelHarness({
      conversationId: 1,
      conversations: [makeConv(1, { status: 'working', completionSeq: 1 })],
      onAction: (pluginId, actionId, input) => {
        if (pluginId === 'builtin:worktree' && actionId === 'list_worktrees') return { worktrees: [makeWorktreeRecord('wt-1', 1, 8)] }
        if (actionId === 'inspect_workspace') {
          inspectCount += 1
          return makeWorkspaceResult({
            scope: input['scope'],
            diffBase: input['scope'] === 'since' ? 'baseCommit' : 'HEAD',
            ...(input['baseCommit'] !== undefined ? { baseCommit: input['baseCommit'] } : {}),
          })
        }
        if (actionId === 'inspect_workspace_file') return makeDiffFileResult(String(input['filePath']))
        return {}
      },
    })

    const mounted = await harness.mountHook(baseHookOpts({ workspaceScope: 'since', base: '11223344', resetKey: 1 }))
    try {
      assert.equal(mounted.model.activeScope, 'since')
      assert.equal(mounted.model.effectiveBase, '11223344')
      assert.equal(mounted.model.scopeSegmentItems.some((item) => item.value === 'since'), true)
      assert.deepEqual(harness.actionCalls.find((c) => c.actionId === 'inspect_workspace')?.input, {
        conversationId: 1,
        scope: 'since',
        baseCommit: '11223344',
      })
      assert.deepEqual(harness.actionCalls.find((c) => c.actionId === 'inspect_workspace_file')?.input, {
        conversationId: 1,
        filePath: 'src/a.ts',
        scope: 'since',
        baseCommit: '11223344',
      })

      const beforeSettle = inspectCount
      await harness.updateConversation(makeConv(1, { status: 'idle', completionSeq: 2 }))
      assert.ok(inspectCount > beforeSettle)

      await mounted.updateOptions(baseHookOpts({ workspaceScope: 'since', resetKey: 1 }))
      assert.equal(mounted.model.activeScope, 'working')
      assert.equal(mounted.model.scopeSegmentItems.some((item) => item.value === 'since'), false)
      assert.deepEqual(harness.actionCalls.filter((c) => c.actionId === 'inspect_workspace').at(-1)?.input, {
        conversationId: 1,
        scope: 'working',
      })
    } finally {
      mounted.unmount()
    }
  })

  test('Screen & Workbench share identical bilingual invalid-response error copy and Workbench supports since/baseCommit end-to-end, including the same-instance since -> working rerender', async () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const expectedWsErr = locale === 'zh-CN' ? 'inspect_workspace 响应格式无效' : 'Invalid inspect_workspace response'
      const expectedWtErr = locale === 'zh-CN' ? 'inspect_worktree 响应格式无效' : 'Invalid inspect_worktree response'
      const expectedFileErr = locale === 'zh-CN' ? '单文件差异响应格式无效' : 'Invalid inspect file response'

      const invalidWs = createModelHarness({
        locale,
        conversationId: 1,
        onAction: (_p, actionId) =>
          actionId === 'list_worktrees' ? { worktrees: [] } : actionId === 'inspect_workspace' || actionId === 'inspect_worktree' ? { bogus: true } : {},
      })
      const screenUi = await invalidWs.mountElement(e(loaded.ChangesInspectorScreen, {}), { conv: '1' })
      const wbUi = await invalidWs.mountElement(e(loaded.ChangesWorkbenchPanel, { conversation: makeConv(1) }))
      try {
        assert.ok((screenUi.container.textContent ?? '').includes(expectedWsErr))
        assert.ok((wbUi.container.textContent ?? '').includes(expectedWsErr))
      } finally {
        screenUi.unmount()
        wbUi.unmount()
      }

      const invalidWt = createModelHarness({
        locale,
        conversationId: 1,
        onAction: (_p, actionId) => {
          if (actionId === 'list_worktrees') return { worktrees: [] }
          if (actionId === 'inspect_worktree') return { malformed: true }
          if (actionId === 'inspect_workspace') return makeWorkspaceResult()
          if (actionId === 'inspect_workspace_file') return { kind: 'corrupted' }
          return {}
        },
      })
      const wtHook = await invalidWt.mountHook(
        baseHookOpts({ selection: { kind: 'worktree', worktreeId: 'wt-bad' }, fallbackConversationId: undefined }),
      )
      try {
        assert.equal(wtHook.model.summaryError, expectedWtErr)
        await wtHook.updateOptions(baseHookOpts({ fallbackConversationId: undefined }))
        assert.equal(wtHook.model.summaryError, undefined)
        assert.equal(wtHook.model.fileError, expectedFileErr)
      } finally {
        wtHook.unmount()
      }
    }

    const wbSince = createModelHarness({
      conversationId: 1,
      onAction: (_p, actionId, input) => {
        if (actionId === 'list_worktrees') return { worktrees: [makeWorktreeInspect().record] }
        if (actionId === 'inspect_workspace') {
          return makeWorkspaceResult({
            scope: input['scope'],
            diffBase: input['scope'] === 'since' ? 'baseCommit' : 'HEAD',
            ...(input['baseCommit'] !== undefined ? { baseCommit: input['baseCommit'] } : {}),
          })
        }
        if (actionId === 'inspect_workspace_file') return makeDiffFileResult(
          String(input['filePath']),
          'since baseline diff',
        )
        return {}
      },
    })
    const wbUi = await wbSince.mountElement(
      e(
        loaded.ChangesWorkbenchPanel,
        { conversation: makeConv(1), params: { scope: 'since', base: 'abc1234', file: 'src/a.ts' } },
      ),
    )
    try {
      assert.match(wbUi.container.textContent ?? '', /Since/)
      assert.match(wbUi.container.textContent ?? '', /since baseline diff/)
      assert.deepEqual(wbSince.actionCalls.find((c) => c.actionId === 'inspect_workspace')?.input, {
        conversationId: 1,
        scope: 'since',
        baseCommit: 'abc1234',
      })
      assert.deepEqual(wbSince.actionCalls.find((c) => c.actionId === 'inspect_workspace_file')?.input, {
        conversationId: 1,
        filePath: 'src/a.ts',
        scope: 'since',
        baseCommit: 'abc1234',
      })
      assert.ok(wbUi.container.querySelector('.chg-wb-stage .helmx-master-detail') !== null)
      assert.ok(wbUi.container.querySelector('.chg-viewer') !== null)
      assert.ok(wbUi.container.querySelector('button[aria-label="Open in split view"]') === null)

      const callsBeforeSwitch = wbSince.actionCalls.length
      await wbUi.rerender(e(loaded.ChangesWorkbenchPanel, { conversation: makeConv(1), params: { scope: 'working' } }))
      assert.deepEqual(
        wbSince.actionCalls.slice(callsBeforeSwitch).map((c) => [c.actionId, c.input]),
        [
          ['inspect_workspace', { conversationId: 1, scope: 'working' }],
          ['inspect_workspace_file', { conversationId: 1, filePath: 'src/a.ts', scope: 'working' }],
        ],
      )
      assert.doesNotMatch(wbUi.container.textContent ?? '', /Since/)

      const callsBeforeBaseless = wbSince.actionCalls.length
      await wbUi.rerender(e(loaded.ChangesWorkbenchPanel, { conversation: makeConv(1), params: { scope: 'since' } }))
      assert.deepEqual(wbSince.actionCalls.slice(callsBeforeBaseless), [])
    } finally {
      wbUi.unmount()
    }
  })

  test('diff-model path helpers and useChangesInspectorModel explicit-file miss + authoritative file-open target', async () => {
    assert.equal(joinRepoFilePath('/repo/main/', '/packages/web/src/App.tsx'), '/repo/main/packages/web/src/App.tsx')
    assert.equal(joinRepoFilePath('C:\\repo\\main\\', 'src/a.ts'), 'C:/repo/main/src/a.ts')
    assert.equal(
      resolveRepoRelativeFilePath({ repoRoot: '/repo/main', cwd: '/repo/main/packages/web', path: 'src/App.tsx' }),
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
      resolveRepoRelativeFilePath({ repoRoot: '/repo/main', cwd: '/repo/main', path: '../outside/secret.txt' }),
      undefined,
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

    const remoteWt = {
      ...makeWorktreeRecord('wt-remote', 1),
      nodeId: 'node-remote',
      path: '/remote/.helmx-worktrees/wt-remote',
      conversationId: undefined,
    }
    const harness = createModelHarness({
      conversationId: 1,
      conversations: [makeConv(1, { nodeId: 'local' })],
      onAction: (pluginId, actionId, input) => {
        if (pluginId === 'builtin:worktree' && actionId === 'list_worktrees') return { worktrees: [remoteWt] }
        if (pluginId === 'builtin:worktree' && actionId === 'inspect_worktree') return {
          ...makeWorktreeInspect(),
          record: remoteWt,
        }
        if (actionId === 'inspect_workspace') return makeWorkspaceResult()
        if (actionId === 'inspect_workspace_file') return makeDiffFileResult(String(input['filePath']))
        return {}
      },
    })

    const mounted = await harness.mountHook(baseHookOpts({ filePath: 'src/clean-file.ts', resetKey: 1 }))
    try {
      assert.equal(mounted.model.explicitFile, undefined)
      assert.equal(mounted.model.isExplicitFileMissing, true)
      assert.equal(mounted.model.requestedFilePath, 'src/clean-file.ts')
      assert.equal(mounted.model.selectedFileEntry, undefined)
      assert.equal(mounted.model.fileOpenConversationId, 1)
      assert.equal(mounted.model.fileOpenRootPath, '/repo/main')
      assert.equal(harness.actionCalls.filter((c) => c.actionId === 'inspect_workspace_file').length, 0)

      await mounted.updateOptions(baseHookOpts({
        selection: { kind: 'worktree', worktreeId: 'wt-remote' },
        resetKey: 1,
      }))
      assert.equal(mounted.model.fileOpenConversationId, undefined)
      assert.equal(mounted.model.fileOpenRootPath, undefined)

      await mounted.updateOptions(baseHookOpts({
        selection: { kind: 'workspace', terminalId: 'term-1' },
        fallbackConversationId: undefined,
        resetKey: 'term-1',
      }))
      assert.equal(mounted.model.fileOpenConversationId, undefined)
    } finally {
      mounted.unmount()
    }
  })

  test('turn-changes-model 提取每轮成功 edit/write、忽略失败/回退条目并识别工作区内外路径', () => {
    assert.deepEqual(normalizeTurnFilePath('/repo/main/src/index.ts', '/repo/main'), {
      path: 'src/index.ts',
      outsideCwd: false,
    })
    assert.deepEqual(normalizeTurnFilePath('/etc/hosts', '/repo/main'), {
      path: '/etc/hosts',
      outsideCwd: true,
    })

    const groups = extractConversationTurnChanges(
      [
        {
          id: '10',
          createdAt: 1000,
          kind: 'helmx.input',
          data: { text: 'Fix greeting\nMore detail' },
          model: [],
        },
        {
          id: '11',
          createdAt: 1001,
          kind: 'pi.assistant',
          data: {},
          model: [
            {
              role: 'assistant',
              content: [
                { type: 'toolCall', id: 'c1', name: 'edit', arguments: { path: '/repo/main/src/a.ts' } },
                { type: 'toolCall', id: 'c2', name: 'write', arguments: { file_path: '../outside/tmp.txt', content: 'hi\nworld' } },
                { type: 'toolCall', id: 'c3', name: 'edit', arguments: { path: 'src/fail.ts' } },
              ],
            },
          ],
        },
        {
          id: '12',
          createdAt: 1002,
          kind: 'pi.tool-result',
          data: {},
          model: [
            {
              role: 'toolResult',
              toolCallId: 'c1',
              toolName: 'edit',
              isError: false,
              details: {
                path: '/repo/main/src/a.ts',
                diff: {
                  addedLines: 1,
                  removedLines: 1,
                  firstChangedLine: 4,
                  truncated: false,
                  rows: [
                    { kind: 'remove', oldLine: 4, text: 'oldLine' },
                    { kind: 'add', newLine: 4, text: 'newLine' },
                  ],
                },
              },
              content: [],
            },
            {
              role: 'toolResult',
              toolCallId: 'c2',
              toolName: 'write',
              isError: false,
              content: [],
            },
            {
              role: 'toolResult',
              toolCallId: 'c3',
              toolName: 'edit',
              isError: true,
              content: [{ type: 'text', text: 'failed' }],
            },
          ],
        },
        {
          id: '13',
          createdAt: 1003,
          kind: 'helmx.input',
          data: { text: 'Rewound edit' },
          model: [],
        },
        {
          id: '14',
          createdAt: 1004,
          kind: 'pi.tool-result',
          data: {},
          model: [
            {
              role: 'toolResult',
              toolCallId: 'c4',
              toolName: 'edit',
              isError: false,
              details: { path: 'src/rewound.ts', diff: { addedLines: 1, removedLines: 0, firstChangedLine: 1, truncated: false, rows: [{ kind: 'add', newLine: 1, text: 'x' }] } },
              content: [],
            },
          ],
        },
        {
          id: '15',
          createdAt: 1005,
          kind: 'helmx.rewind',
          data: { fromEntryId: '13', throughEntryId: '14' },
          model: [],
        },
      ],
      '/repo/main',
    )

    assert.equal(groups.length, 1)
    assert.equal(groups[0]?.turnNumber, 1)
    assert.equal(groups[0]?.turnEntryId, '11')
    assert.equal(groups[0]?.promptPreview, 'Fix greeting')
    assert.deepEqual(
      groups[0]?.files.map((f) => f.path),
      ['src/a.ts', '../outside/tmp.txt'],
    )
    assert.equal(groups[0]?.fileOutsideCwd.has('../outside/tmp.txt'), true)
    assert.equal(groups[0]?.fileOutsideCwd.has('src/a.ts'), false)
    assert.equal(findTurnChangeGroup(groups, '10')?.turnEntryId, '11')
  })
})
