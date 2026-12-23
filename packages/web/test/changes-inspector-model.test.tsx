/**
 * Unit tests for `builtin:changes` shared state machine (`useChangesInspectorModel` & `inspector-helpers`)
 * and Screen/Workbench parity (stale guards, LRU cache, since/baseCommit, turn-settle refresh, bilingual errors).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import type { ConversationSummary, PluginSummary, ScreenProps } from '@helmx/protocol/browser'
import type { HelmxLocale } from '@helmx/ui'
import type { ChangesInspectorModel, UseChangesInspectorModelOptions } from '../../plugins/src/changes/client/useChangesInspectorModel.ts'
import type { ChangesActionRequest, ParsedWorkbenchParams, WatchedConversationSnapshot } from '../../plugins/src/changes/client/inspector-helpers.ts'
import { extractConversationTurnChanges, findTurnChangeGroup, normalizeTurnFilePath } from '../../plugins/src/changes/client/turn-changes-model.js'
import { firstDiffStartLine, joinRepoFilePath, parseGitDiffFileResult, resolveRepoRelativeFilePath } from '../../plugins/src/changes/client/diff-model.js'
import { createBuiltinHostHarness, importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { ensureHappyDom, flushMacrotask } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const e = React.createElement

interface InspectorHelpersModule {
  resolveEffectiveWorkspaceScope: (scope: string, base: string | undefined) => string
  buildSummaryScopeKey: (parts: { targetKey: string; scope: string; commit?: string; base?: string }) => string
  buildInspectSummaryRequest: (params: Record<string, unknown>) => ChangesActionRequest
  buildInspectFileRequest: (params: Record<string, unknown>) => ChangesActionRequest
  hasConversationSettled: (prev: WatchedConversationSnapshot, next: { id: number; status: string; completionSeq: number }) => boolean
  getBoundedCacheEntry: <K, V>(cache: Map<K, V>, key: K) => V | undefined
  putBoundedCacheEntry: <K, V>(cache: Map<K, V>, key: K, value: V, maxEntries?: number) => void
  readWorkbenchChangesParams: (params: Readonly<Record<string, unknown>> | undefined) => ParsedWorkbenchParams
}

let loaded: {
  helpers: InspectorHelpersModule
  useChangesInspectorModel: (options: UseChangesInspectorModelOptions) => ChangesInspectorModel
  ChangesInspectorScreen: (p: Partial<ScreenProps>) => React.ReactElement
  ChangesWorkbenchPanel: (p: { conversation?: ConversationSummary; params?: Readonly<Record<string, unknown>> }) => React.ReactElement
}

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({ id, title: `Session ${id}`, profileId: 'assistant', ownedBy: 'human', cwd: `/repo/conv-${id}`, model: 'faux/faux-1', stateChangeSeq: 1, completionSeq: 1, createdAt: 1000, updatedAt: 1000, ...overrides })

const makeWorkspaceResult = (overrides: Record<string, unknown> = {}) => ({
  isGitRepo: true, nodeId: 'local', cwd: '/repo/main', repoRoot: '/repo/main', currentBranch: 'main',
  currentHead: 'aaaa111122223333444455556666777788889999', upstream: 'origin/main',
  commitsAheadOfUpstream: 1, commitsBehindUpstream: 0, scope: 'working', diffBase: 'HEAD',
  commits: [{ oid: 'aaaa111122223333444455556666777788889999', shortOid: 'aaaa111', subject: 'feat: latest commit', author: 'Dev', committedAt: 1_700_000_000_000, unpushed: true }],
  commitsTruncated: false,
  summary: { totalFiles: 2, additions: 5, deletions: 2, untrackedCount: 0, dirtyFileCount: 2 },
  files: [
    { path: 'src/a.ts', status: 'M', additions: 3, deletions: 1, binary: false, untracked: false },
    { path: 'src/b.ts', status: 'M', additions: 2, deletions: 1, binary: false, untracked: false },
  ],
  filesTruncated: false,
  ...overrides,
})

const makeWorktreeRecord = (id: string, parentConversationId: number, conversationId?: number) => ({
  id, nodeId: 'local', repoRoot: '/repo/main', path: `/repo/.helmx-worktrees/${id}`, branch: `helmx/${id}`,
  baseCommit: 'bbbb111122223333444455556666777788889999', parentConversationId,
  ...(conversationId !== undefined ? { conversationId } : {}), status: 'active', createdAt: 1000,
})

const makeWorktreeInspect = (record = makeWorktreeRecord('wt-1', 1, 8), overrides: Record<string, unknown> = {}) => ({
  record, exists: true, currentBranch: record.branch, currentHead: 'cccc111122223333444455556666777788889999',
  commitsAhead: 1, unmergedCommits: 1, diffBase: 'baseCommit', scope: 'all',
  commits: [{ oid: 'cccc111122223333444455556666777788889999', shortOid: 'cccc111', subject: 'feat: wt commit', author: 'Agent', committedAt: 1_700_000_500_000 }],
  commitsTruncated: false, summary: { totalFiles: 1, additions: 2, deletions: 0, untrackedCount: 0, dirtyFileCount: 0 },
  files: [{ path: 'src/wt.ts', status: 'A', additions: 2, deletions: 0, binary: false, untracked: false }],
  filesTruncated: false, ...overrides,
})

const makeDiffFileResult = (filePath: string, lineText = `updated ${filePath}`) => ({
  kind: 'diff', filePath, status: 'M', additions: 1, deletions: 1,
  hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: '@@ -1,1 +1,1 @@', rows: [{ kind: 'remove', oldLine: 1, text: `old ${filePath}` }, { kind: 'add', newLine: 1, text: lineText }] }],
})

function createModelHarness(options: {
  locale?: HelmxLocale; conversationId?: number; conversations?: ConversationSummary[]; worktreeEnabled?: boolean
  onAction: (pluginId: string, actionId: string, input: Record<string, unknown>) => unknown
}) {
  const plugins: PluginSummary[] = [
    makePlugin({ id: 'builtin:changes', name: { en: 'Changes', 'zh-CN': '改动' }, version: '0.1.0', status: 'active' }),
    ...(options.worktreeEnabled === false ? [] : [makePlugin({ id: 'builtin:worktree', name: { en: 'Managed Worktrees', 'zh-CN': '受管工作树' }, version: '0.1.0', status: 'active' })]),
  ]
  const host = createBuiltinHostHarness({ pluginId: 'builtin:changes', locale: options.locale, conversationId: options.conversationId, conversations: options.conversations ?? [makeConv(1)], plugins, onAction: options.onAction })

  const withHook = async <T,>(
    initialOptions: UseChangesInspectorModelOptions,
    fn: (api: { readonly model: ChangesInspectorModel; updateOptions: (next: UseChangesInspectorModelOptions) => Promise<void>; flush: () => Promise<void> }) => Promise<T> | T,
  ): Promise<T> => {
    let latestModel!: ChangesInspectorModel
    let setHookOptions!: (next: UseChangesInspectorModelOptions) => void
    function Probe() {
      const [hookOptions, setOpts] = useState(initialOptions)
      setHookOptions = setOpts
      latestModel = loaded.useChangesInspectorModel(hookOptions)
      return e('div', { 'data-ready': String(latestModel.hasReadySummary) })
    }
    return host.withMount(e(Probe), () => fn({
      get model() { return latestModel },
      updateOptions: async (next) => { await act(async () => { setHookOptions(next) }); await act(async () => { await flushMacrotask(0) }) },
      flush: async () => { await act(async () => { await flushMacrotask(0) }) },
    }))
  }
  return { actionCalls: host.logs.actions, updateConversation: host.updateConversation, withHook, withMount: host.withMount }
}

const baseHookOpts = (overrides: Partial<UseChangesInspectorModelOptions> = {}): UseChangesInspectorModelOptions =>
  ({ selection: { kind: 'workspace', conversationId: 1 }, worktreeScope: 'all', workspaceScope: 'working', autoSelectFirstFile: true, searchQuery: '', fallbackConversationId: 1, ...overrides })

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

  test('pure helpers: since/baseCommit resolution, request builders, LRU cache, settle detection, and workbench params', () => {
    const h = loaded.helpers
    assert.deepEqual(
      [h.resolveEffectiveWorkspaceScope('since', 'abc1234'), h.resolveEffectiveWorkspaceScope('since', undefined), h.resolveEffectiveWorkspaceScope('unpushed', undefined)],
      ['since', 'working', 'unpushed'],
    )
    assert.deepEqual(
      h.buildInspectSummaryRequest({ selection: { kind: 'workspace', conversationId: 4 }, worktreeScope: 'all', workspaceScope: 'since', base: 'deadbeef' }),
      { actionId: 'inspect_workspace', input: { conversationId: 4, scope: 'since', baseCommit: 'deadbeef' } },
    )
    assert.deepEqual(
      h.buildInspectSummaryRequest({ selection: { kind: 'workspace', conversationId: 4 }, worktreeScope: 'all', workspaceScope: 'since' }),
      { actionId: 'inspect_workspace', input: { conversationId: 4, scope: 'working' } },
    )
    assert.deepEqual(
      h.buildInspectFileRequest({ selection: { kind: 'workspace', conversationId: 4 }, filePath: 'src/new.ts', oldPath: 'src/old.ts', worktreeScope: 'all', workspaceScope: 'since', base: 'deadbeef' }),
      { actionId: 'inspect_workspace_file', input: { conversationId: 4, filePath: 'src/new.ts', oldPath: 'src/old.ts', scope: 'since', baseCommit: 'deadbeef' } },
    )
    assert.deepEqual(
      h.buildInspectFileRequest({ selection: { kind: 'worktree', worktreeId: 'wt-9' }, filePath: 'src/wt.ts', worktreeScope: 'committed', workspaceScope: 'working', commit: '1234567' }),
      { actionId: 'inspect_worktree_file', pluginId: 'builtin:worktree', input: { worktreeId: 'wt-9', filePath: 'src/wt.ts', scope: 'committed', commit: '1234567' } },
    )

    const cache = new Map<string, number>()
    h.putBoundedCacheEntry(cache, 'k1', 1, 2)
    h.putBoundedCacheEntry(cache, 'k2', 2, 2)
    assert.equal(h.getBoundedCacheEntry(cache, 'k1'), 1)
    h.putBoundedCacheEntry(cache, 'k3', 3, 2)
    assert.deepEqual([cache.has('k2'), cache.get('k1'), cache.get('k3')], [false, 1, 3])

    const settleCases: Array<[WatchedConversationSnapshot, { id: number; status: string; completionSeq: number }, boolean]> = [
      [{ id: 1, status: 'working', completionSeq: 2 }, { id: 1, status: 'idle', completionSeq: 2 }, true],
      [{ id: 1, status: 'idle', completionSeq: 2 }, { id: 1, status: 'idle', completionSeq: 3 }, true],
      [{ id: 1, status: 'working', completionSeq: 2 }, { id: 2, status: 'idle', completionSeq: 5 }, false],
      [{ id: 1, status: 'idle', completionSeq: 2 }, { id: 1, status: 'working', completionSeq: 2 }, false],
    ]
    for (const [prev, next, expected] of settleCases) assert.equal(h.hasConversationSettled(prev, next), expected)

    const missingBase = h.readWorkbenchChangesParams({ scope: 'since' })
    assert.deepEqual([missingBase.workspaceScope, missingBase.base], ['working', undefined])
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

    await harness.withHook(baseHookOpts(), async (m) => {
      assert.equal(m.model.summaryLoading, true)
      await m.updateOptions(baseHookOpts({ workspaceScope: 'unpushed' }))

      await act(async () => sum2!.resolve(makeWorkspaceResult({ scope: 'unpushed', diffBase: 'upstream' })))
      await m.flush()
      assert.ok(m.model.currentWorkspace?.isGitRepo && m.model.currentWorkspace.scope === 'unpushed' && !m.model.summaryLoading)

      await act(async () => sum1!.reject(new Error('stale summary boom')))
      await m.flush()
      assert.ok(m.model.summaryError === undefined && !m.model.summaryLoading && m.model.currentWorkspace?.isGitRepo)

      await m.updateOptions(baseHookOpts({ workspaceScope: 'unpushed', filePath: 'src/b.ts' }))
      await act(async () => file2!.resolve(makeDiffFileResult('src/b.ts', 'fresh B')))
      await m.flush()
      assert.ok(m.model.activeFileResult?.filePath === 'src/b.ts' && !m.model.fileLoading)

      await act(async () => file1!.resolve(makeDiffFileResult('src/a.ts', 'stale A')))
      await m.flush()
      assert.ok(m.model.activeFileResult?.filePath === 'src/b.ts' && m.model.fileError === undefined)

      await act(async () => m.model.refresh())
      await m.flush()
      await act(async () => wt2!.resolve({ worktrees: [makeWorktreeRecord('wt-new', 1)] }))
      await m.flush()
      assert.deepEqual(m.model.worktrees.map((w) => w.id), ['wt-new'])
      await act(async () => wt1!.resolve({ worktrees: [makeWorktreeRecord('wt-stale', 1)] }))
      await m.flush()
      assert.deepEqual(m.model.worktrees.map((w) => w.id), ['wt-new'])
    })
  })

  test('useChangesInspectorModel: caches file diffs, bypasses cache on reload/refresh, respects autoSelectFirstFile and worktreeEnabled', async () => {
    let fileFetchCount = 0
    const harness = createModelHarness({
      conversationId: 1, worktreeEnabled: false,
      onAction: (_p, actionId, input) => {
        if (actionId === 'inspect_workspace') return makeWorkspaceResult()
        if (actionId === 'inspect_workspace_file') return makeDiffFileResult(String(input['filePath']), `fetch#${++fileFetchCount}`)
        return {}
      },
    })

    await harness.withHook(baseHookOpts({ autoSelectFirstFile: false }), async (m) => {
      assert.ok(!m.model.worktreeEnabled && harness.actionCalls.filter((c) => c.actionId === 'list_worktrees').length === 0 && !m.model.selectedFileEntry && fileFetchCount === 0)

      await m.updateOptions(baseHookOpts({ autoSelectFirstFile: false, filePath: 'src/a.ts' }))
      assert.deepEqual([fileFetchCount, m.model.activeFileResult?.filePath], [1, 'src/a.ts'])
      await m.updateOptions(baseHookOpts({ autoSelectFirstFile: false, filePath: 'src/b.ts' }))
      assert.deepEqual([fileFetchCount, m.model.activeFileResult?.filePath], [2, 'src/b.ts'])
      await m.updateOptions(baseHookOpts({ autoSelectFirstFile: false, filePath: 'src/a.ts' }))
      assert.deepEqual([fileFetchCount, m.model.activeFileResult?.filePath], [2, 'src/a.ts'])

      await act(async () => { await m.model.reloadSelectedFile(true) })
      assert.equal(fileFetchCount, 3)
      await act(async () => m.model.refresh())
      await m.flush()
      assert.equal(fileFetchCount, 4)

      const callsBeforeClear = harness.actionCalls.length
      await m.updateOptions(baseHookOpts({ selection: undefined, autoSelectFirstFile: false, fallbackConversationId: undefined }))
      assert.deepEqual([harness.actionCalls.length, m.model.currentWorkspace, m.model.activeFiles.length], [callsBeforeClear, undefined, 0])

      await m.updateOptions(baseHookOpts({ autoSelectFirstFile: false, filePath: 'src/a.ts', resetKey: 1 }))
      const countAtReset1 = fileFetchCount
      await m.updateOptions(baseHookOpts({ autoSelectFirstFile: false, filePath: 'src/a.ts', resetKey: 2 }))
      assert.ok(fileFetchCount > countAtReset1)
    })
  })

  test('useChangesInspectorModel: unified since/baseCommit handling and watched conversation turn-settle auto-refresh', async () => {
    let inspectCount = 0
    const harness = createModelHarness({
      conversationId: 1, conversations: [makeConv(1, { status: 'working', completionSeq: 1 })],
      onAction: (pluginId, actionId, input) => {
        if (pluginId === 'builtin:worktree' && actionId === 'list_worktrees') return { worktrees: [makeWorktreeRecord('wt-1', 1, 8)] }
        if (actionId === 'inspect_workspace') {
          inspectCount += 1
          return makeWorkspaceResult({ scope: input['scope'], diffBase: input['scope'] === 'since' ? 'baseCommit' : 'HEAD', ...(input['baseCommit'] !== undefined ? { baseCommit: input['baseCommit'] } : {}) })
        }
        return actionId === 'inspect_workspace_file' ? makeDiffFileResult(String(input['filePath'])) : {}
      },
    })

    await harness.withHook(baseHookOpts({ workspaceScope: 'since', base: '11223344', resetKey: 1 }), async (m) => {
      assert.deepEqual([m.model.activeScope, m.model.effectiveBase, m.model.scopeSegmentItems.some((i) => i.value === 'since')], ['since', '11223344', true])
      assert.deepEqual(harness.actionCalls.find((c) => c.actionId === 'inspect_workspace')?.input, { conversationId: 1, scope: 'since', baseCommit: '11223344' })
      assert.deepEqual(harness.actionCalls.find((c) => c.actionId === 'inspect_workspace_file')?.input, { conversationId: 1, filePath: 'src/a.ts', scope: 'since', baseCommit: '11223344' })

      const beforeSettle = inspectCount
      await harness.updateConversation(makeConv(1, { status: 'idle', completionSeq: 2 }))
      assert.ok(inspectCount > beforeSettle)

      await m.updateOptions(baseHookOpts({ workspaceScope: 'since', resetKey: 1 }))
      assert.deepEqual([m.model.activeScope, m.model.scopeSegmentItems.some((i) => i.value === 'since')], ['working', false])
      assert.deepEqual(harness.actionCalls.filter((c) => c.actionId === 'inspect_workspace').at(-1)?.input, { conversationId: 1, scope: 'working' })
    })
  })

  test('Screen & Workbench bilingual invalid-response error copy and Workbench since/baseCommit + same-instance rerender', async () => {
    for (const [locale, wsErr, wtErr, fileErr] of [
      ['en', 'Invalid inspect_workspace response', 'Invalid inspect_worktree response', 'Invalid inspect file response'],
      ['zh-CN', 'inspect_workspace 响应格式无效', 'inspect_worktree 响应格式无效', '单文件差异响应格式无效'],
    ] as const) {
      const invalidWs = createModelHarness({
        locale, conversationId: 1,
        onAction: (_p, a) => a === 'list_worktrees' ? { worktrees: [] } : a === 'inspect_workspace' || a === 'inspect_worktree' ? { bogus: true } : {},
      })
      await invalidWs.withMount(e(loaded.ChangesInspectorScreen, {}), ({ container }) => assert.ok((container.textContent ?? '').includes(wsErr)), { conv: '1' })
      await invalidWs.withMount(e(loaded.ChangesWorkbenchPanel, { conversation: makeConv(1) }), ({ container }) => assert.ok((container.textContent ?? '').includes(wsErr)))

      const invalidWt = createModelHarness({
        locale, conversationId: 1,
        onAction: (_p, a) => a === 'list_worktrees' ? { worktrees: [] } : a === 'inspect_worktree' ? { malformed: true } : a === 'inspect_workspace' ? makeWorkspaceResult() : a === 'inspect_workspace_file' ? { kind: 'corrupted' } : {},
      })
      await invalidWt.withHook(baseHookOpts({ selection: { kind: 'worktree', worktreeId: 'wt-bad' }, fallbackConversationId: undefined }), async (m) => {
        assert.equal(m.model.summaryError, wtErr)
        await m.updateOptions(baseHookOpts({ fallbackConversationId: undefined }))
        assert.deepEqual([m.model.summaryError, m.model.fileError], [undefined, fileErr])
      })
    }

    const wbSince = createModelHarness({
      conversationId: 1,
      onAction: (_p, a, inp) => {
        if (a === 'list_worktrees') return { worktrees: [makeWorktreeInspect().record] }
        if (a === 'inspect_workspace') return makeWorkspaceResult({ scope: inp['scope'], diffBase: inp['scope'] === 'since' ? 'baseCommit' : 'HEAD', ...(inp['baseCommit'] !== undefined ? { baseCommit: inp['baseCommit'] } : {}) })
        return a === 'inspect_workspace_file' ? makeDiffFileResult(String(inp['filePath']), 'since baseline diff') : {}
      },
    })
    await wbSince.withMount(e(loaded.ChangesWorkbenchPanel, { conversation: makeConv(1), params: { scope: 'since', base: 'abc1234', file: 'src/a.ts' } }), async ({ container, rerender }) => {
      assert.ok(/Since/.test(container.textContent ?? '') && /since baseline diff/.test(container.textContent ?? ''))
      assert.deepEqual(wbSince.actionCalls.find((c) => c.actionId === 'inspect_workspace')?.input, { conversationId: 1, scope: 'since', baseCommit: 'abc1234' })
      assert.deepEqual(wbSince.actionCalls.find((c) => c.actionId === 'inspect_workspace_file')?.input, { conversationId: 1, filePath: 'src/a.ts', scope: 'since', baseCommit: 'abc1234' })
      assert.ok(container.querySelector('.chg-wb-stage .helmx-master-detail') && container.querySelector('.chg-viewer') && !container.querySelector('button[aria-label="Open in split view"]'))

      const callsBeforeSwitch = wbSince.actionCalls.length
      await rerender(e(loaded.ChangesWorkbenchPanel, { conversation: makeConv(1), params: { scope: 'working' } }))
      assert.deepEqual(wbSince.actionCalls.slice(callsBeforeSwitch).map((c) => [c.actionId, c.input]), [
        ['inspect_workspace', { conversationId: 1, scope: 'working' }],
        ['inspect_workspace_file', { conversationId: 1, filePath: 'src/a.ts', scope: 'working' }],
      ])
      assert.doesNotMatch(container.textContent ?? '', /Since/)

      const callsBeforeBaseless = wbSince.actionCalls.length
      await rerender(e(loaded.ChangesWorkbenchPanel, { conversation: makeConv(1), params: { scope: 'since' } }))
      assert.deepEqual(wbSince.actionCalls.slice(callsBeforeBaseless), [])
    })
  })

  test('diff-model path helpers and useChangesInspectorModel explicit-file miss + authoritative file-open target', async () => {
    assert.equal(joinRepoFilePath('/repo/main/', '/packages/web/src/App.tsx'), '/repo/main/packages/web/src/App.tsx')
    assert.equal(joinRepoFilePath('C:\\repo\\main\\', 'src/a.ts'), 'C:/repo/main/src/a.ts')
    for (const [opts, expected] of [
      [{ repoRoot: '/repo/main', cwd: '/repo/main/packages/web', path: 'src/App.tsx' }, 'packages/web/src/App.tsx'],
      [{ repoRoot: '/repo/main', cwd: '/repo/main/packages/web', path: 'src/App.tsx', resolvedPath: '/repo/main/packages/web/src/App.tsx' }, 'packages/web/src/App.tsx'],
      [{ repoRoot: '/repo/main', cwd: '/repo/main', path: '../outside/secret.txt' }, undefined],
      [{ repoRoot: '/repo/main', cwd: '/repo/main', path: '/etc/nginx/nginx.conf', resolvedPath: '/etc/nginx/nginx.conf' }, undefined],
    ] as const) assert.equal(resolveRepoRelativeFilePath(opts), expected)

    assert.equal(firstDiffStartLine(parseGitDiffFileResult(makeDiffFileResult('src/a.ts'))), 1)
    assert.equal(firstDiffStartLine({ kind: 'unchanged', filePath: 'src/a.ts' }), undefined)

    const remoteWt = { ...makeWorktreeRecord('wt-remote', 1), nodeId: 'node-remote', path: '/remote/.helmx-worktrees/wt-remote', conversationId: undefined }
    const harness = createModelHarness({
      conversationId: 1, conversations: [makeConv(1, { nodeId: 'local' })],
      onAction: (p, a, inp) => {
        if (p === 'builtin:worktree' && a === 'list_worktrees') return { worktrees: [remoteWt] }
        if (p === 'builtin:worktree' && a === 'inspect_worktree') return { ...makeWorktreeInspect(), record: remoteWt }
        if (a === 'inspect_workspace') return makeWorkspaceResult()
        return a === 'inspect_workspace_file' ? makeDiffFileResult(String(inp['filePath'])) : {}
      },
    })

    await harness.withHook(baseHookOpts({ filePath: 'src/clean-file.ts', resetKey: 1 }), async (m) => {
      assert.deepEqual(
        [m.model.explicitFile, m.model.isExplicitFileMissing, m.model.requestedFilePath, m.model.selectedFileEntry, m.model.fileOpenConversationId, m.model.fileOpenRootPath, harness.actionCalls.filter((c) => c.actionId === 'inspect_workspace_file').length],
        [undefined, true, 'src/clean-file.ts', undefined, 1, '/repo/main', 0],
      )
      await m.updateOptions(baseHookOpts({ selection: { kind: 'worktree', worktreeId: 'wt-remote' }, resetKey: 1 }))
      assert.deepEqual([m.model.fileOpenConversationId, m.model.fileOpenRootPath], [undefined, undefined])

      await m.updateOptions(baseHookOpts({ selection: { kind: 'workspace', terminalId: 'term-1' }, fallbackConversationId: undefined, resetKey: 'term-1' }))
      assert.equal(m.model.fileOpenConversationId, undefined)
    })
  })

  test('turn-changes-model 聚合同一文件的省略状态并保留统计与可见差异', () => {
    const [group] = extractConversationTurnChanges([{
      id: 10, createdAt: 1000, kind: 'pi.tool-result', data: {}, model: [
        { role: 'toolResult', toolName: 'edit', details: { path: 'partial.ts', diff: { addedLines: 32, removedLines: 32, truncated: true, rows: [] } } },
        { role: 'toolResult', toolName: 'edit', details: { path: 'partial.ts', diff: { addedLines: 1, removedLines: 0, truncated: false, rows: [{ kind: 'add', newLine: 4, text: 'visible' }] } } },
        { role: 'toolResult', toolName: 'edit', details: { path: 'omitted.ts', diff: { addedLines: 15, removedLines: 10, truncated: true, rows: [] } } },
        { role: 'toolResult', toolName: 'edit', details: { path: 'unchanged.ts', diff: { addedLines: 0, removedLines: 0, truncated: false, rows: [] } } },
      ],
    }])
    const partial = group?.fileResults.get('partial.ts')
    assert.ok(partial?.kind === 'diff')
    assert.deepEqual([partial.truncated, partial.additions, partial.deletions], [true, 33, 32])
    assert.deepEqual(partial.hunks.flatMap((hunk) => hunk.rows), [{ kind: 'add', newLine: 4, text: 'visible' }])
    assert.deepEqual(group?.fileResults.get('omitted.ts'), {
      kind: 'diff', filePath: 'omitted.ts', status: 'M', additions: 15, deletions: 10, hunks: [], truncated: true,
    })
    assert.deepEqual(group?.fileResults.get('unchanged.ts'), { kind: 'unchanged', filePath: 'unchanged.ts' })
  })

  test('turn-changes-model 提取每轮成功 edit/write、忽略失败/回退条目并识别工作区内外路径', () => {
    assert.deepEqual(normalizeTurnFilePath('/repo/main/src/index.ts', '/repo/main'), { path: 'src/index.ts', outsideCwd: false })
    assert.deepEqual(normalizeTurnFilePath('/etc/hosts', '/repo/main'), { path: '/etc/hosts', outsideCwd: true })

    const groups = extractConversationTurnChanges([
      { id: 10, createdAt: 1000, kind: 'helmx.input', data: { text: 'Fix greeting\nMore detail' }, model: [] },
      { id: 11, createdAt: 1001, kind: 'pi.assistant', data: {}, model: [{ role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'edit', arguments: { path: '/repo/main/src/a.ts' } },
        { type: 'toolCall', id: 'c2', name: 'write', arguments: { file_path: '../outside/tmp.txt', content: 'hi\nworld' } },
        { type: 'toolCall', id: 'c3', name: 'edit', arguments: { path: 'src/fail.ts' } },
      ] }] },
      { id: 12, createdAt: 1002, kind: 'pi.tool-result', data: {}, model: [
        { role: 'toolResult', toolCallId: 'c1', toolName: 'edit', isError: false, details: { path: '/repo/main/src/a.ts', diff: { addedLines: 1, removedLines: 1, firstChangedLine: 4, truncated: false, rows: [{ kind: 'remove', oldLine: 4, text: 'oldLine' }, { kind: 'add', newLine: 4, text: 'newLine' }] } }, content: [] },
        { role: 'toolResult', toolCallId: 'c2', toolName: 'write', isError: false, content: [] },
        { role: 'toolResult', toolCallId: 'c3', toolName: 'edit', isError: true, content: [{ type: 'text', text: 'failed' }] },
      ] },
      { id: 13, createdAt: 1003, kind: 'helmx.input', data: { text: 'Rewound edit' }, model: [] },
      { id: 14, createdAt: 1004, kind: 'pi.tool-result', data: {}, model: [{ role: 'toolResult', toolCallId: 'c4', toolName: 'edit', isError: false, details: { path: 'src/rewound.ts', diff: { addedLines: 1, removedLines: 0, firstChangedLine: 1, truncated: false, rows: [{ kind: 'add', newLine: 1, text: 'x' }] } }, content: [] }] },
      { id: 15, createdAt: 1005, kind: 'helmx.rewind', data: { fromEntryId: '13', throughEntryId: '14' }, model: [] },
    ], '/repo/main')

    assert.equal(groups.length, 1)
    assert.deepEqual([groups[0]?.turnNumber, groups[0]?.turnEntryId, groups[0]?.promptPreview], [1, 11, 'Fix greeting'])
    assert.deepEqual(groups[0]?.files.map((f) => f.path), ['src/a.ts', '../outside/tmp.txt'])
    assert.deepEqual([groups[0]?.fileOutsideCwd.has('../outside/tmp.txt'), groups[0]?.fileOutsideCwd.has('src/a.ts')], [true, false])
    assert.equal(findTurnChangeGroup(groups, '10')?.turnEntryId, 11)
  })
})
