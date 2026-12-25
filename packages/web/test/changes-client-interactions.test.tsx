/**
 * `builtin:changes` compiled client TSX interactive DOM tests:
 * Inspector screen, Workbench panel, SwarmWorktreeActionsSlot, PreviewFileDiffSlot & narrow/wide URL params.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import type { ConversationDetail, ConversationSummary, PluginSummary, PreviewToolbarSlotProps, ScreenProps, ToolDiffRow } from '@helmx/protocol/browser'
import type { HelmxLocale } from '@helmx/ui'
import { createBuiltinHostHarness, importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, actKey, buttonByText, ensureHappyDom, flushMacrotask, mustQuery, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { WorkbenchSurfaceBody } from '../src/conversation/WorkbenchView.js'
import { clearPendingComposerInserts, registerComposerInsertTarget, type NormalizedComposerInsertPayload } from '../src/conversation/conversation-stores.js'

ensureHappyDom()
const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let C: {
  ChangesInspectorScreen: (p: Partial<ScreenProps>) => React.ReactElement
  ChangesWorkbenchPanel: (p: { conversation?: ConversationSummary; params?: Readonly<Record<string, unknown>> }) => React.ReactElement
  SwarmWorktreeActionsSlot: (p: { worktreeId?: string; path?: string; branch?: string; nodeId?: string; parentConversationId?: number; mode?: 'member' | 'retained' | 'snapshot' }) => React.ReactElement
  PreviewFileDiffSlot: (p: PreviewToolbarSlotProps) => React.ReactElement | null
}

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({ id, title: `Main session ${id}`, profileId: 'assistant', ownedBy: 'human', cwd: '/repo/main', model: 'faux/faux-1', stateChangeSeq: 1, completionSeq: 1, createdAt: 1000, updatedAt: 1000, ...overrides })

const clickAndFlush = async (el: Element | null | undefined) => { await actClick(el); await flushMacrotask(0) }

const dispatchDragStart = (el: Element): Map<string, string> => {
  const dragData = new Map<string, string>()
  const ev = new Event('dragstart', { bubbles: true, cancelable: true }) as unknown as DragEvent
  Object.defineProperty(ev, 'dataTransfer', { value: { effectAllowed: '', setData: (k: string, v: string) => dragData.set(k, v) } })
  el.dispatchEvent(ev)
  return dragData
}

const selectNodeText = async (el: Element) => {
  const sel = document.getSelection()!
  const range = document.createRange()
  range.selectNodeContents(el)
  React.act(() => {
    sel.removeAllRanges()
    sel.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
  await flushMacrotask(0)
}

const makeFileEntry = (path: string, status: 'M' | 'A' | 'D' = 'M', additions = 1, deletions = 0, binary = false) =>
  ({ path, status, additions, deletions, binary, untracked: false })

const makeDiffRes = (filePath: string, rows: Array<{ kind: 'add' | 'remove' | 'context'; oldLine?: number; newLine?: number; text: string }>, extra: Record<string, unknown> = {}) => ({
  kind: 'diff', filePath, status: 'M', additions: 1, deletions: 1,
  hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: '@@ -1,1 +1,1 @@', rows }],
  ...extra,
})

function createChangesHarness(options: {
  locale?: HelmxLocale; conversationId?: number; conversations?: ConversationSummary[]; plugins?: PluginSummary[]
  onAction: (pluginId: string, actionId: string, input: Record<string, unknown>) => unknown
}) {
  return createBuiltinHostHarness({
    pluginId: 'builtin:changes',
    locale: options.locale,
    conversationId: options.conversationId,
    conversations: options.conversations ?? [makeConv(1)],
    plugins: options.plugins ?? [
      makePlugin({ id: 'builtin:changes', name: { en: 'Changes', 'zh-CN': '改动' }, version: '0.1.0', status: 'active' }),
      makePlugin({ id: 'builtin:worktree', name: { en: 'Managed Worktrees', 'zh-CN': '受管工作树' }, version: '0.1.0', status: 'active' }),
    ],
    onAction: options.onAction,
  })
}

const SAMPLE_WORKSPACE_WORKING = {
  isGitRepo: true, nodeId: 'local', cwd: '/repo/main', repoRoot: '/repo/main', currentBranch: 'main',
  currentHead: 'aaaa111122223333444455556666777788889999', upstream: 'origin/main',
  commitsAheadOfUpstream: 1, commitsBehindUpstream: 0, scope: 'working', diffBase: 'HEAD',
  commits: [
    { oid: 'aaaa111122223333444455556666777788889999', shortOid: 'aaaa111', subject: 'feat: unpushed work', author: 'Dev', committedAt: 1_700_000_000_000, unpushed: true },
    { oid: '9999111122223333444455556666777788880000', shortOid: '9999111', subject: 'chore: earlier commit', author: 'Dev', committedAt: 1_699_999_000_000, unpushed: false },
  ],
  commitsTruncated: false,
  summary: { totalFiles: 3, additions: 4, deletions: 1, untrackedCount: 1, dirtyFileCount: 3 },
  files: [makeFileEntry('src/app.ts', 'M', 4, 1), makeFileEntry('assets/logo.png', 'M', 0, 0, true), makeFileEntry('dist/bundle.min.js', 'M', 5200, 0)],
  filesTruncated: false,
}

const SAMPLE_WORKTREE_INSPECT = {
  record: {
    id: 'local:/repo/.helmx-worktrees/wt-1', nodeId: 'local', repoRoot: '/repo/main', path: '/repo/.helmx-worktrees/wt-1',
    branch: 'helmx/spawn-wt1', baseCommit: 'bbbb111122223333444455556666777788889999', dirtySource: false,
    parentConversationId: 1, conversationId: 8, origin: 'native', status: 'active', createdAt: 1000,
  },
  exists: true, currentBranch: 'helmx/spawn-wt1', currentHead: 'cccc111122223333444455556666777788889999',
  commitsAhead: 1, unmergedCommits: 1, diffBase: 'baseCommit', scope: 'all',
  commits: [{ oid: 'cccc111122223333444455556666777788889999', shortOid: 'cccc111', subject: 'feat: worktree patch', author: 'Agent', committedAt: 1_700_000_500_000 }],
  commitsTruncated: false,
  summary: { totalFiles: 1, additions: 3, deletions: 0, untrackedCount: 0, dirtyFileCount: 0 },
  files: [makeFileEntry('wt-file.ts', 'A', 3, 0)],
  filesTruncated: false,
}

const SAMPLE_OTHER_WORKTREE = {
  ...SAMPLE_WORKTREE_INSPECT.record,
  id: 'local:/repo/.helmx-worktrees/wt-other', repoRoot: '/repo/other', path: '/repo/.helmx-worktrees/wt-other',
  branch: 'helmx/spawn-other', baseCommit: 'dddd111122223333444455556666777788889999', parentConversationId: 99, conversationId: 100,
}

function handleSampleAction(pluginId: string, actionId: string, input: Record<string, unknown>): unknown {
  if (pluginId === 'builtin:worktree' && actionId === 'list_worktrees') return { worktrees: [SAMPLE_WORKTREE_INSPECT.record, SAMPLE_OTHER_WORKTREE] }
  if (pluginId === 'builtin:worktree' && actionId === 'inspect_worktree') {
    return { ...SAMPLE_WORKTREE_INSPECT, scope: input['scope'] ?? 'all', ...(input['commit'] !== undefined ? { selectedCommit: input['commit'] } : {}) }
  }
  if (pluginId === 'builtin:worktree' && actionId === 'inspect_worktree_file') {
    return makeDiffRes(String(input['filePath']), [{ kind: 'add', newLine: 1, text: 'export const wt = 1' }], { status: 'A', additions: 3, deletions: 0 })
  }
  if (actionId === 'inspect_workspace') {
    if (input['scope'] === 'unpushed') return { ...SAMPLE_WORKSPACE_WORKING, scope: 'unpushed', diffBase: 'upstream', files: [makeFileEntry('unpushed-only.ts', 'A', 5, 0)] }
    if (input['scope'] === 'commit') return { ...SAMPLE_WORKSPACE_WORKING, scope: 'commit', diffBase: 'commit', selectedCommit: String(input['commit'] ?? SAMPLE_WORKSPACE_WORKING.commits[0]!.oid) }
    return SAMPLE_WORKSPACE_WORKING
  }
  if (actionId === 'inspect_workspace_file') {
    const filePath = String(input['filePath'])
    if (filePath === 'assets/logo.png') return { kind: 'binary', filePath, status: 'M', size: 2048 }
    if (filePath === 'dist/bundle.min.js') return { kind: 'too_large', filePath, status: 'M', reason: 'line_budget_exceeded', additions: 5200, deletions: 0 }
    if (filePath === 'unpushed-only.ts') return makeDiffRes(filePath, [{ kind: 'add', newLine: 1, text: 'unpushed line' }], { kind: 'untracked', status: 'U', additions: 1, deletions: 0 })
    return makeDiffRes(filePath, [{ kind: 'remove', oldLine: 1, text: 'const x = oldVal' }, { kind: 'add', newLine: 1, text: 'const x = newVal' }])
  }
  return {}
}

function makeChangesWorkbenchElement(
  store: ReturnType<typeof makeTestStore>,
  conversation: ConversationSummary,
  params: Record<string, string>,
) {
  return e(HostStoreProviders, { value: store }, e(WorkbenchSurfaceBody, {
    conversationId: conversation.id,
    conversation,
    activeTab: 'plugin:builtin:changes/changes',
    tabs: [{
      id: 'plugin:builtin:changes/changes', label: 'Changes', order: 25, count: 0, tone: 'neutral', pluginId: 'builtin:changes',
      spec: { id: 'changes', label: 'Changes', layout: 'full-bleed', preferredWidth: 'wide', purpose: 'workspace-changes', client: { module: 'workbench.tsx', export: 'ChangesWorkbenchPanel' } },
    }],
    params,
  }))
}

describe('changes-client-interactions', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces({ realHooks: true })
    const [screenMod, wbMod, slotsMod] = await Promise.all([
      importBuiltinClientModule('builtin:changes', 'screen.tsx'),
      importBuiltinClientModule('builtin:changes', 'workbench.tsx'),
      importBuiltinClientModule('builtin:changes', 'slots.tsx'),
    ])
    C = {
      ChangesInspectorScreen: screenMod['ChangesInspectorScreen'] as typeof C.ChangesInspectorScreen,
      ChangesWorkbenchPanel: wbMod['ChangesWorkbenchPanel'] as typeof C.ChangesWorkbenchPanel,
      SwarmWorktreeActionsSlot: slotsMod['SwarmWorktreeActionsSlot'] as typeof C.SwarmWorktreeActionsSlot,
      PreviewFileDiffSlot: slotsMod['PreviewFileDiffSlot'] as typeof C.PreviewFileDiffSlot,
    }
  })

  test('ChangesInspectorScreen：作用域严格收敛、无参数空态不盲猜、URL sp.file 窄屏导航、Commit 下拉框与换行切换', async () => {
    const convs = [makeConv(1), makeConv(2, { title: 'Other conv', cwd: '/repo/other' })]
    const emptyH = createChangesHarness({ conversations: convs, onAction: handleSampleAction })
    await emptyH.withMount(e(C.ChangesInspectorScreen, {}), ({ container }) => {
      assert.match(container.textContent ?? '', /No workspace or worktree selected/)
      assert.equal(emptyH.logs.actions.filter((a) => a.actionId === 'inspect_workspace').length, 0)
    })

    const noWtH = createChangesHarness({
      conversations: convs,
      onAction: (p, a, inp) => p === 'builtin:worktree' && a === 'list_worktrees' ? { worktrees: [SAMPLE_OTHER_WORKTREE] } : handleSampleAction(p, a, inp),
    })
    await noWtH.withMount(e(C.ChangesInspectorScreen, {}), ({ container }) => {
      assert.ok(container.querySelector('button[aria-label="Select workspace or worktree"]') === null)
    }, { conv: '1' })

    let summaryRefreshCount = 0
    const h = createChangesHarness({
      conversations: convs,
      onAction: (p, a, inp) => { if (a === 'inspect_workspace') summaryRefreshCount += 1; return handleSampleAction(p, a, inp) },
    })
    await h.withMount(e(C.ChangesInspectorScreen, {}), async ({ container, setParams }) => {
      const text = container.textContent ?? ''
      assert.ok(!EMOJI_RE.test(text) && /const x = oldVal/.test(text) && /const x = newVal/.test(text) && /1 unpushed/.test(text))

      const targetTrigger = mustQuery<HTMLButtonElement>(container, 'button[aria-label="Select workspace or worktree"]')
      await actKey(targetTrigger, 'Enter')
      const opts = [...document.body.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '').join('\n')
      assert.ok(/Current workspace/.test(opts) && /helmx\/spawn-wt1/.test(opts) && !opts.includes('Other conv') && !opts.includes('helmx/spawn-other'))
      await actKey(targetTrigger, 'Escape')

      for (const forbidden of ['Ask session about file', 'Compare to current', 'Ask main to review', 'Clean up']) assert.equal(text.includes(forbidden), false, forbidden)

      assert.ok(container.querySelector('.screen-toolbar-bar .chg-toolbar') !== null)
      const beforeRefresh = summaryRefreshCount
      await clickAndFlush(mustQuery(container, '.screen-header button[aria-label="Refresh"]'))
      assert.ok(summaryRefreshCount > beforeRefresh)
      assert.ok(!container.querySelector('.chg-sidebar-search') && !container.querySelector('button[aria-label="Inspect commit"]'))

      const screenEl = mustQuery(container, '.chg-screen')
      const stageEl = mustQuery(container, '.chg-split-stage')
      assert.ok(stageEl.classList.contains('helmx-master-detail') && !screenEl.classList.contains('chg-is-narrow-diff') && stageEl.getAttribute('data-mobile-pane') === 'master' && !container.querySelector('.chg-mobile-back'))

      assert.ok(container.querySelectorAll('.helmx-diff-num-single').length > 0 && !container.querySelector('.helmx-diff-surface')?.classList.contains('is-wrap'))
      const wrapBtn = mustQuery<HTMLButtonElement>(container, 'button[aria-label="Wrap lines"]')
      assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false')
      await actClick(wrapBtn)
      assert.equal(container.querySelector('button[aria-label="Horizontal scroll"]')?.getAttribute('aria-pressed'), 'true')
      assert.equal(container.querySelector('.helmx-diff-surface')?.classList.contains('is-wrap'), true)

      await clickAndFlush(buttonByText(container, 'logo.png'))
      assert.ok(/Binary file/.test(container.textContent ?? '') && screenEl.classList.contains('chg-is-narrow-diff') && stageEl.getAttribute('data-mobile-pane') === 'detail')
      assert.ok(container.querySelector('.chg-file-pager-count')?.textContent === '2/3' && container.querySelector('.chg-mobile-back') !== null)
      assert.equal(h.logs.paramUpdates.find((u) => u.patch['file'] === 'assets/logo.png')?.push, true)

      await clickAndFlush(mustQuery(container, 'button[aria-label="Next file"]'))
      assert.ok(/Single-file diff exceeds preview budget/.test(container.textContent ?? '') && /\+5200/.test(container.textContent ?? '') && container.querySelector('.chg-file-pager-count')?.textContent === '3/3')
      assert.equal(h.logs.paramUpdates.at(-1)?.patch['file'], 'dist/bundle.min.js')
      assert.notEqual(h.logs.paramUpdates.at(-1)?.push, true)

      await clickAndFlush(mustQuery(container, '.chg-mobile-back'))
      assert.ok(stageEl.getAttribute('data-mobile-pane') === 'master' && !screenEl.classList.contains('chg-is-narrow-diff'))

      await clickAndFlush(buttonByText(container, 'Commits'))
      assert.match(container.querySelector('button[aria-label="Inspect commit"]')?.textContent ?? '', /aaaa111/)

      await clickAndFlush(buttonByText(container, 'Unpushed'))
      assert.ok(/unpushed-only\.ts/.test(container.textContent ?? '') && /Untracked file \(full bounded preview\)/.test(container.textContent ?? ''))
      assert.ok(container.querySelector('.chg-split-stage')?.getAttribute('data-mobile-pane') === 'detail' && !container.querySelector('.chg-screen')?.classList.contains('chg-is-narrow-diff') && !container.querySelector('.chg-mobile-back'))

      await setParams({ wt: SAMPLE_WORKTREE_INSPECT.record.id, scope: 'committed' })
      assert.ok(/export const wt = 1/.test(container.textContent ?? '') && /All committed/.test(container.querySelector('button[aria-label="Inspect commit"]')?.textContent ?? '') && h.logs.submissions.length === 0)
    }, { conv: '1' })
  })

  test('ChangesInspectorScreen：文件数 >= 8 时展示搜索框并实时筛选', async () => {
    const eightFiles = Array.from({ length: 8 }, (_, idx) => makeFileEntry(`src/file-${idx + 1}.ts`))
    const h = createChangesHarness({
      onAction: (_p, a) => a === 'inspect_workspace'
        ? { ...SAMPLE_WORKSPACE_WORKING, summary: { totalFiles: 8, additions: 8, deletions: 0, untrackedCount: 0, dirtyFileCount: 8 }, files: eightFiles }
        : { kind: 'unchanged', filePath: 'src/file-1.ts' },
    })
    await h.withMount(e(C.ChangesInspectorScreen, {}), ({ container }) => {
      assert.ok(container.querySelector('.chg-sidebar-search input[aria-label="Filter changed files…"]') !== null)
      assert.equal(container.querySelectorAll('.chg-file-row').length, 8)
    }, { conv: '1' })
  })

  test('ChangesWorkbenchPanel & SwarmWorktreeActionsSlot：统一 MasterDetail 自适应舞台、本会话收敛、无嵌套分屏与工作台切签', async () => {
    const conv = makeConv(1)
    const cleanH = createChangesHarness({
      conversationId: 1, conversations: [conv],
      onAction: (p, a, inp) => {
        if (p === 'builtin:worktree' && a === 'list_worktrees') return { worktrees: [SAMPLE_OTHER_WORKTREE] }
        if (a === 'inspect_workspace' && inp['scope'] !== 'commit') {
          return { ...SAMPLE_WORKSPACE_WORKING, summary: { totalFiles: 0, additions: 0, deletions: 0, untrackedCount: 0, dirtyFileCount: 0 }, files: [] }
        }
        return handleSampleAction(p, a, inp)
      },
    })
    await cleanH.withMount(e(C.ChangesWorkbenchPanel, { conversation: conv }), async ({ container }) => {
      assert.ok(!container.querySelector('button[aria-label="Change target"]') && /Working tree is clean/.test(container.textContent ?? ''))
      await clickAndFlush(buttonByText(container, 'Inspect recent commits'))
      assert.ok(cleanH.logs.splitScreens.length === 0 && /aaaa111/.test(container.querySelector('button[aria-label="Inspect commit"]')?.textContent ?? ''))
    })

    const h = createChangesHarness({ conversationId: 1, conversations: [conv, makeConv(99, { title: 'Unrelated conv' })], onAction: handleSampleAction })
    const swarmSlot = () => e(C.SwarmWorktreeActionsSlot, {
      worktreeId: SAMPLE_WORKTREE_INSPECT.record.id, path: SAMPLE_WORKTREE_INSPECT.record.path,
      branch: SAMPLE_WORKTREE_INSPECT.record.branch, nodeId: 'local', parentConversationId: 1, mode: 'retained',
    })
    await h.withMount(e('div', null, e(C.ChangesWorkbenchPanel, { conversation: conv }), swarmSlot()), async ({ container, rerender }) => {
      const text = container.textContent ?? ''
      assert.ok(!EMOJI_RE.test(text) && !text.includes('Full view') && !text.includes('Managed worktrees'))
      assert.ok(!container.querySelector('button[aria-label="Ask coordinator to review & merge"]') && !container.querySelector('button[aria-label="Open in split view"]'))

      const wbStage = mustQuery(container, '.chg-wb-stage')
      const stageEl = mustQuery(container, '.chg-split-stage')
      assert.ok(stageEl.classList.contains('helmx-master-detail') && stageEl.getAttribute('data-mobile-pane') === 'master')
      assert.ok(/const x = oldVal/.test(text) && /const x = newVal/.test(text) && container.querySelectorAll('.helmx-diff-num-single').length > 0)

      const targetTrigger = mustQuery<HTMLButtonElement>(container, 'button[aria-label="Change target"]')
      await actKey(targetTrigger, 'Enter')
      const targetOpts = [...document.body.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '').join('\n')
      assert.ok(/Current workspace/.test(targetOpts) && /helmx\/spawn-wt1/.test(targetOpts) && !targetOpts.includes('helmx/spawn-other'))
      await actKey(targetTrigger, 'Escape')

      await clickAndFlush(buttonByText(container, 'logo.png'))
      assert.ok(h.logs.splitScreens.length === 0 && /Binary file/.test(container.textContent ?? '') && stageEl.getAttribute('data-mobile-pane') === 'detail' && wbStage.classList.contains('chg-is-narrow-diff'))
      await clickAndFlush(mustQuery(container, '.chg-mobile-back'))
      assert.ok(stageEl.getAttribute('data-mobile-pane') === 'master' && !wbStage.classList.contains('chg-is-narrow-diff'))

      await rerender(e('div', null, e(C.ChangesWorkbenchPanel, { conversation: conv, params: { wt: SAMPLE_WORKTREE_INSPECT.record.id } }), swarmSlot()))
      assert.match(container.textContent ?? '', /wt-file\.ts/)
      await clickAndFlush(buttonByText(container, 'wt-file.ts'))
      assert.match(container.textContent ?? '', /export const wt = 1/)

      await actClick(mustQuery(container, 'button[aria-label="View changes: helmx/spawn-wt1"]'))
      assert.deepEqual(h.logs.workbenchOpens, [{ panelId: 'plugin:builtin:changes/changes', conversationId: 1, params: { wt: SAMPLE_WORKTREE_INSPECT.record.id } }])
      assert.deepEqual([h.logs.splitScreens.length, h.logs.submissions.length], [0, 0])
    })
  })

  test('DiffViewer Open full file (workspace + worktree authoritative path, hidden for deleted) & PreviewFileDiffSlot dirty-only repoRoot gate', async () => {
    const conv = makeConv(1, { cwd: '/repo/main/packages/web' })
    const subdirWorkspace = {
      ...SAMPLE_WORKSPACE_WORKING, cwd: '/repo/main/packages/web', repoRoot: '/repo/main',
      files: [makeFileEntry('packages/web/src/App.tsx', 'M', 3, 1), makeFileEntry('packages/web/src/removed.ts', 'D', 0, 4)],
    }
    const h = createChangesHarness({
      conversationId: 1, conversations: [conv],
      onAction: (p, a, inp) => {
        if (a === 'inspect_workspace') return subdirWorkspace
        if (a === 'inspect_workspace_file') {
          const fp = String(inp['filePath'] ?? '')
          if (fp === 'packages/web/src/removed.ts') return { kind: 'diff', filePath: fp, status: 'D', additions: 0, deletions: 4, hunks: [] }
          return {
            kind: 'diff', filePath: fp, status: 'M', additions: 3, deletions: 1,
            hunks: [{ oldStart: 10, oldLines: 2, newStart: 10, newLines: 4, header: '@@ -10,2 +10,4 @@', rows: [{ kind: 'context', oldLine: 10, newLine: 10, text: 'export function App() {' }, { kind: 'add', newLine: 11, text: '  const ok = true' }] }],
          }
        }
        return handleSampleAction(p, a, inp)
      },
    })

    await h.withMount(e(C.ChangesWorkbenchPanel, { conversation: conv, params: { file: 'packages/web/src/App.tsx' } }), async ({ container, rerender }) => {
      await clickAndFlush(mustQuery(container, 'button[aria-label="Open full file"]'))
      assert.deepEqual(h.logs.workspaceFileOpens, [{ conversationId: 1, path: '/repo/main/packages/web/src/App.tsx', startLine: 11 }])

      await clickAndFlush(buttonByText(container, 'removed.ts'))
      assert.ok(container.querySelector('button[aria-label="Open full file"]') === null)

      h.logs.workspaceFileOpens.length = 0
      await rerender(e(C.ChangesWorkbenchPanel, { conversation: conv, params: { wt: SAMPLE_WORKTREE_INSPECT.record.id, file: 'wt-file.ts' } }))
      await clickAndFlush(mustQuery(container, 'button[aria-label="Open full file"]'))
      assert.deepEqual(h.logs.workspaceFileOpens, [{ conversationId: SAMPLE_WORKTREE_INSPECT.record.conversationId, path: `${SAMPLE_WORKTREE_INSPECT.record.path}/wt-file.ts`, startLine: 1 }])

      await rerender(e(C.ChangesWorkbenchPanel, { conversation: conv, params: { wt: SAMPLE_WORKTREE_INSPECT.record.id, file: 'already-committed.ts' } }))
      assert.ok(/No diff in the current scope/.test(container.textContent ?? '') && /already-committed\.ts/.test(container.textContent ?? ''))
    })

    h.logs.workbenchOpens.length = 0
    const previewEl = (props: PreviewToolbarSlotProps) => e(C.PreviewFileDiffSlot, props)
    await h.withMount(previewEl({
      source: { kind: 'workspace-file', conversationId: 1, path: 'src/App.tsx', resolvedPath: '/repo/main/packages/web/src/App.tsx', nodeId: 'local' },
      name: 'App.tsx', mime: 'text/typescript', markdown: false, loaded: true, surface: 'surface',
    }), async ({ container, rerender }) => {
      await actClick(mustQuery(container, 'button[data-changes-preview-diff="true"]'))
      assert.deepEqual(h.logs.workbenchOpens, [{ panelId: 'plugin:builtin:changes/changes', conversationId: 1, params: { scope: 'working', file: 'packages/web/src/App.tsx' } }])

      for (const hidden of [
        { source: { kind: 'workspace-file' as const, conversationId: 1, path: 'src/Clean.tsx', resolvedPath: '/repo/main/packages/web/src/Clean.tsx', nodeId: 'local' }, name: 'Clean.tsx', mime: 'text/typescript', markdown: false },
        { source: { kind: 'workspace-file' as const, conversationId: 1, path: '/etc/hosts', resolvedPath: '/etc/hosts', nodeId: 'local' }, name: 'hosts', mime: 'text/plain', markdown: false },
        { source: { kind: 'artifact' as const, artifactId: 'art-1', conversationId: 1 }, name: 'report.md', mime: 'text/markdown', markdown: true },
      ]) {
        await rerender(previewEl({ ...hidden, loaded: true, surface: 'surface' }))
        assert.ok(container.querySelector('button[data-changes-preview-diff="true"]') === null, hidden.name)
      }
    })
  })

  test('ChangesWorkbenchPanel 只收无效筛选：已加载会话窗口内无按轮改动、提交为空时隐藏对应范围入口，生效范围与深链始终保留', async () => {
    const pluginSummary = makePlugin({ id: 'builtin:changes', name: { en: 'Changes', 'zh-CN': '改动' }, status: 'active', actions: ['inspect_workspace', 'inspect_workspace_file'], clientHashes: { 'workbench.tsx': 'seeded' } })
    const worktreePlugin = makePlugin({ id: 'builtin:worktree', name: { en: 'Managed Worktrees', 'zh-CN': '受管工作树' }, version: '0.1.0', status: 'active' })
    seedPluginClientModule('builtin:changes', 'workbench.tsx', { ChangesWorkbenchPanel: C.ChangesWorkbenchPanel })
    const conv1 = makeConv(1)
    const noEditDetail = {
      ...conv1,
      entries: [
        { id: 31, createdAt: 1000, kind: 'helmx.input', data: { text: 'Just explain' }, model: [] },
        { id: 32, createdAt: 1001, kind: 'pi.assistant', data: {}, model: [{ role: 'assistant', content: [{ type: 'text', text: 'No files touched' }] }] },
      ],
    }
    const editDetail = {
      ...conv1,
      entries: [
        ...noEditDetail.entries,
        { id: 33, createdAt: 1002, kind: 'helmx.input', data: { text: 'Write notes' }, model: [] },
        { id: 34, createdAt: 1003, kind: 'pi.assistant', data: {}, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'tc-w', name: 'write', arguments: { path: '/repo/main/notes.md', content: 'hello' } }] }] },
        { id: 35, createdAt: 1004, kind: 'pi.tool-result', data: {}, model: [{ role: 'toolResult', toolCallId: 'tc-w', toolName: 'write', isError: false, content: [] }] },
      ],
    }
    const noCommitsWorkspace = {
      ...SAMPLE_WORKSPACE_WORKING, commits: [], upstream: undefined, commitsAheadOfUpstream: 0,
      summary: { totalFiles: 1, additions: 1, deletions: 0, untrackedCount: 0, dirtyFileCount: 1 }, files: [makeFileEntry('notes.md', 'M', 1, 0)],
    }
    const noCommitWorktree = {
      ...SAMPLE_WORKTREE_INSPECT, commits: [], commitsAhead: 0, unmergedCommits: 0,
      summary: { totalFiles: 1, additions: 3, deletions: 0, untrackedCount: 0, dirtyFileCount: 0 }, files: [makeFileEntry('wt-file.ts', 'A', 3, 0)],
    }
    const scopes = (root: ParentNode) => [...root.querySelectorAll('[aria-label="Diff scope"] [role="tab"]')].map((el) => el.textContent?.trim())
    const mountScope = (detail: ConversationDetail, params: Record<string, string>, check: (host: HTMLElement) => void, workspace: Record<string, unknown> = noCommitsWorkspace) => {
      const store = makeTestStore({ conversations: [conv1], primaryTarget: { kind: 'conversation', conversationId: 1 }, plugins: [pluginSummary, worktreePlugin], conversationDetails: { 1: detail }, workbenchOpen: true, workbenchTab: 'plugin:builtin:changes/changes' })
      return withFetchStub(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const body = JSON.parse(String(init?.body ?? '{}')) as { input?: Record<string, unknown> }
        if (url.includes('/inspect_workspace_file')) return jsonOk(makeDiffRes(String(body.input?.filePath ?? 'notes.md'), [{ kind: 'add', newLine: 1, text: 'hello' }]))
        if (url.includes('/inspect_worktree')) return jsonOk({ ...noCommitWorktree, ...(typeof body.input?.['commit'] === 'string' ? { selectedCommit: body.input['commit'] } : {}) })
        return jsonOk(url.includes('/inspect_workspace') ? workspace : { worktrees: [SAMPLE_WORKTREE_INSPECT.record] })
      }, () => withMountedRoot(makeChangesWorkbenchElement(store, conv1, params), async ({ host }) => {
        await waitForCondition(() => scopes(host).length > 0 && host.querySelector('.chg-file-row, .chg-stage-state') !== null)
        check(host)
      }))
    }

    // 会话工作区：无提交 → 「提交」隐藏；会话详情完整且确无文件改动 → 「按轮」隐藏；只留生效的「未提交」
    await mountScope(noEditDetail, { scope: 'working' }, (host) => {
      assert.deepEqual(scopes(host), ['Uncommitted'])
    })
    // 详情带 nextCursor（更早轮次尚未加载）时无法断言无改动，「按轮」保持可达
    await mountScope({ ...noEditDetail, nextCursor: '30' }, { scope: 'working' }, (host) => {
      assert.deepEqual(scopes(host), ['Uncommitted', 'By turn'])
    })
    await mountScope(editDetail, { scope: 'working' }, (host) => {
      assert.deepEqual(scopes(host), ['Uncommitted', 'By turn'])
    })
    // 显式深链进入按轮范围时即使无改动也保留入口（避免生效范围消失）；按轮视图不加载摘要，「提交」按可能有效保留
    await mountScope(noEditDetail, { scope: 'turn' }, (host) => {
      assert.deepEqual(scopes(host), ['Uncommitted', 'By turn', 'Commits'])
      assert.match(host.textContent ?? '', /No file changes in turns yet/)
    }, { ...SAMPLE_WORKSPACE_WORKING, files: [makeFileEntry('src/app.ts', 'M', 1, 0)] })
    // 受管工作树：基线后无提交 → 「已提交」隐藏；深链 committed 范围仍保留
    await mountScope(noEditDetail, { wt: SAMPLE_WORKTREE_INSPECT.record.id }, (host) => {
      assert.deepEqual(scopes(host), ['All', 'Uncommitted'])
    })
    await mountScope(noEditDetail, { wt: SAMPLE_WORKTREE_INSPECT.record.id, scope: 'committed' }, (host) => {
      assert.deepEqual(scopes(host), ['All', 'Committed', 'Uncommitted'])
    })
  })

  test('ChangesWorkbenchPanel 区分完全省略、部分省略、完整预览和无差异', async () => {
    const conv = makeConv(1)
    const edit = (path: string, addedLines: number, removedLines: number, truncated: boolean, rows: ToolDiffRow[] = []) => ({
      role: 'toolResult', toolName: 'edit', details: { path, diff: { addedLines, removedLines, truncated, rows } },
    })
    const detail: ConversationDetail = {
      ...conv,
      entries: [{ id: 22, createdAt: 1000, kind: 'pi.tool-result', data: {}, model: [
        edit('omitted.ts', 32, 32, true),
        edit('partial.ts', 15, 10, true),
        edit('partial.ts', 1, 0, false, [{ kind: 'add', newLine: 4, text: 'partial row' }]),
        edit('complete.ts', 1, 0, false, [{ kind: 'add', newLine: 1, text: 'complete row' }]),
        edit('unchanged.ts', 0, 0, false),
      ] }],
    }
    const plugin = makePlugin({ id: 'builtin:changes', name: { en: 'Changes', 'zh-CN': '改动' }, status: 'active', clientHashes: { 'workbench.tsx': 'seeded' } })
    seedPluginClientModule('builtin:changes', 'workbench.tsx', { ChangesWorkbenchPanel: C.ChangesWorkbenchPanel })
    const store = makeTestStore({
      conversations: [conv], primaryTarget: { kind: 'conversation', conversationId: 1 }, plugins: [plugin],
      conversationDetails: { 1: detail }, workbenchOpen: true, workbenchTab: 'plugin:builtin:changes/changes',
    })
    await withFetchStub(async () => jsonOk(detail), () => withMountedRoot(
      makeChangesWorkbenchElement(store, conv, { scope: 'turn', file: 'omitted.ts' }),
      async ({ host }) => {
        await waitForCondition(() => host.querySelector('.chg-viewer-body') !== null)
        const bodyText = () => mustQuery(host, '.chg-viewer-body').textContent ?? ''
        const headerText = () => mustQuery(host, '.chg-viewer-head').textContent ?? ''
        assert.match(bodyText(), /Diff content omitted/)
        assert.match(headerText(), /\+32.*−32/)

        await clickAndFlush(buttonByText(host, 'partial.ts'))
        assert.match(bodyText(), /Some changes were omitted/)
        assert.match(bodyText(), /partial row/)
        assert.match(headerText(), /\+16.*−10/)

        await clickAndFlush(buttonByText(host, 'complete.ts'))
        assert.match(bodyText(), /complete row/)
        assert.doesNotMatch(bodyText(), /omitted/)

        await clickAndFlush(buttonByText(host, 'unchanged.ts'))
        assert.match(bodyText(), /No diff in the current scope/)
      },
    ))
  })

  test('ChangesWorkbenchPanel under ScreenParamsContext: narrow <=680px pushes history, wide >680px replaces, back/scope clear file', async () => {
    const h = createChangesHarness({ conversationId: 1, conversations: [makeConv(1)], onAction: handleSampleAction })
    await h.withMount(e(C.ChangesWorkbenchPanel, { conversation: makeConv(1) }), async ({ container, setParams }) => {
      const stage = mustQuery<HTMLDivElement>(container, '.chg-wb-stage')
      const rowApp = [...container.querySelectorAll<HTMLButtonElement>('.chg-file-row')].find((b) => (b.textContent ?? '').includes('app.ts'))!

      Object.defineProperty(stage, 'clientWidth', { value: 900, configurable: true })
      await clickAndFlush(rowApp)
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: 'src/app.ts' } })

      await setParams({})
      Object.defineProperty(stage, 'clientWidth', { value: 390, configurable: true })
      await clickAndFlush(rowApp)
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: 'src/app.ts' }, push: true })

      await clickAndFlush(mustQuery(container, 'button[aria-label*="Next"], button[aria-label*="下一个"]'))
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: 'assets/logo.png' } })

      await clickAndFlush(mustQuery(container, '.chg-mobile-back'))
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: undefined } })

      await clickAndFlush(rowApp)
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: 'src/app.ts' }, push: true })
      await clickAndFlush(buttonByText(container, 'Commits'))
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: undefined } })
    })
  })

  test('工作台深链选中文件后切换范围，路由清除文件时保留新范围', async () => {
    const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
    const pluginId = 'builtin:changes'
    const tab = 'plugin:builtin:changes/changes'
    const conv = makeConv(1)
    const store = makeTestStore({
      conversations: [conv], conversationDetails: { 1: { ...conv, entries: [] } },
      plugins: [makePlugin({ id: pluginId, actions: ['inspect_workspace', 'inspect_workspace_file'], clientHashes: { 'workbench.tsx': 'seeded' } })],
      uiContributions: [{ pluginId, surface: 'workbench.panel', spec: { id: 'changes', label: 'Changes', client: { module: 'workbench.tsx', export: 'ChangesWorkbenchPanel' } } }],
    })
    seedPluginClientModule(pluginId, 'workbench.tsx', { ChangesWorkbenchPanel: C.ChangesWorkbenchPanel })
    store.actions.openRightWorkbench({ tab, conversationId: 1, params: { scope: 'working', file: 'src/app.ts' } })
    const el = e(HostStoreProviders, { value: store }, e(RightStageShell, { inline: true, activeConversationId: 1, renderTargetPane: () => null }))
    await withFetchStub(async (input, init) => {
      const action = String(input).split('/').at(-1) ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as { input?: Record<string, unknown> }
      return jsonOk(handleSampleAction(pluginId, action, body.input ?? {}))
    }, () => withMountedRoot(el, async ({ host }) => {
      await waitForCondition(() => host.querySelector('.chg-viewer-body') !== null)
      const scopes = mustQuery(host, '[aria-label="Diff scope"]')
      await clickAndFlush(buttonByText(scopes, 'Commits'))
      await waitForCondition(() => buttonByText(scopes, 'Commits').getAttribute('aria-selected') === 'true')
      assert.deepEqual(store.getLocationState().rightFrame, { kind: 'workbench', conversationId: 1, tab, params: { scope: 'working' } })
    }))
  })

  test('点击 diff 行号定位文件、划词询问、拖放写 context ref、非 Git 按轮视图与跨会话注入拦截', async () => {
    clearPendingComposerInserts()
    const inserted: NormalizedComposerInsertPayload[] = []
    const unregister = registerComposerInsertTarget({ conversationId: 1, panel: 'primary', isActive: () => true, apply: (p) => inserted.push(p) })
    try {
      const h = createChangesHarness({ conversationId: 1, conversations: [makeConv(1)], onAction: handleSampleAction })
      await h.withMount(e(C.ChangesWorkbenchPanel, { conversation: makeConv(1) }), async ({ container }) => {
        const lineBtns = container.querySelectorAll<HTMLButtonElement>('.helmx-diff-num-btn')
        assert.ok(lineBtns.length > 0)
        await clickAndFlush(lineBtns[0]!)
        const opened = h.logs.workspaceFileOpens.at(-1)!
        assert.equal(opened.path, '/repo/main/src/app.ts')
        assert.equal(typeof opened.startLine, 'number')

        const rowApp = [...container.querySelectorAll<HTMLButtonElement>('.chg-file-row')].find((b) => (b.textContent ?? '').includes('app.ts'))!
        assert.equal(rowApp.getAttribute('draggable'), 'true')
        assert.match(dispatchDragStart(rowApp).get('application/x-helmx-context-ref') ?? '', /"id":"src\/app\.ts"/)

        await selectNodeText(mustQuery(container, '.helmx-diff-row-add .helmx-diff-content'))
        assert.ok(container.querySelector('[data-helmx-selection-bar="true"]') !== null)
      })

      const pluginSummary = makePlugin({ id: 'builtin:changes', name: { en: 'Changes', 'zh-CN': '改动' }, status: 'active', actions: ['inspect_workspace', 'inspect_workspace_file'], clientHashes: { 'workbench.tsx': 'seeded' } })
      const conv1 = makeConv(1, { cwd: '/tmp/non-git-dir' })
      const conv1Detail = {
        ...conv1,
        entries: [
          { id: 21, createdAt: 1000, kind: 'helmx.input', data: { text: 'Edit notes' }, model: [] },
          { id: 22, createdAt: 1001, kind: 'pi.assistant', data: {}, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: 'edit', arguments: { path: '/tmp/non-git-dir/notes.md' } }] }] },
          { id: 23, createdAt: 1002, kind: 'pi.tool-result', data: {}, model: [{ role: 'toolResult', toolCallId: 'tc-1', toolName: 'edit', isError: false, details: { path: '/tmp/non-git-dir/notes.md', diff: { addedLines: 1, removedLines: 0, firstChangedLine: 3, truncated: false, rows: [{ kind: 'add', newLine: 3, text: 'hello turn diff' }] } }, content: [] }] },
        ],
      }
      const store = makeTestStore({ conversations: [conv1], primaryTarget: { kind: 'conversation', conversationId: 1 }, plugins: [pluginSummary], conversationDetails: { 1: conv1Detail }, workbenchOpen: true, workbenchTab: 'plugin:builtin:changes/changes' })
      seedPluginClientModule('builtin:changes', 'workbench.tsx', { ChangesWorkbenchPanel: C.ChangesWorkbenchPanel })

      await withFetchStub(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('/api/conversations/1')) return jsonOk(conv1Detail)
        if (url.includes('/inspect_workspace')) return jsonOk({ isGitRepo: false, nodeId: 'local', cwd: '/tmp/non-git-dir', nonGitReason: 'not_a_git_repo' })
        return jsonOk({ worktrees: [] })
      }, () => withMountedRoot(makeChangesWorkbenchElement(store, conv1, { scope: 'turn', turnEntryId: '22', file: 'notes.md' }), async ({ host }) => {
        await waitForCondition(() => (host.textContent ?? '').includes('hello turn diff'))
        assert.equal(host.textContent?.includes('Not a Git repository'), false)
        await clickAndFlush(buttonByText(host, 'Locate in conversation'))
        assert.deepEqual(store.zustand.getState().nav.highlightedEntry, { conversationId: 1, entryId: 22 })

        await selectNodeText(mustQuery(host, '.helmx-diff-row-add .helmx-diff-content'))
        await waitForCondition(() => host.querySelector('[data-helmx-selection-bar="true"]') !== null)
        await clickAndFlush(buttonByText(host, 'Ask AI'))
        assert.ok(inserted.length === 1 && inserted[0]!.references[0]?.provider === 'core:workspace' && /hello turn diff/.test(inserted[0]!.insertText ?? ''))

        const foreignEvent = new CustomEvent('helmx:workbench-composer-insert', { bubbles: true, cancelable: true, detail: { conversationId: 999, insertText: 'cross-session injection' } })
        mustQuery(host, '.workbench-plugin-body').dispatchEvent(foreignEvent)
        assert.ok(!foreignEvent.defaultPrevented && inserted.length === 1)
      }))
    } finally {
      unregister()
      clearPendingComposerInserts()
    }
  })

  test('子目录 cwd 同会话 changes 联动：cwd 相对路径自动匹配、仅 cwd 内非删除文件可拖放/生成 workspace 引用', async () => {
    clearPendingComposerInserts()
    const inserted: NormalizedComposerInsertPayload[] = []
    const unregister = registerComposerInsertTarget({ conversationId: 1, panel: 'primary', isActive: () => true, apply: (p) => inserted.push(p) })
    const subdirWorkspace = {
      ...SAMPLE_WORKSPACE_WORKING, cwd: '/repo/main/packages/web', repoRoot: '/repo/main',
      currentHead: '1111111122223333444455556666777788889999', commits: [],
      summary: { totalFiles: 3, dirtyFileCount: 3, additions: 5, deletions: 2, untrackedCount: 0 },
      files: [makeFileEntry('packages/web/src/App.tsx', 'M', 3, 1), makeFileEntry('packages/kernel/src/index.ts', 'M', 2, 0), makeFileEntry('packages/web/src/removed.ts', 'D', 0, 1)],
    }
    const subdirConv = makeConv(1, { cwd: '/repo/main/packages/web' })
    const pluginSummary = makePlugin({ id: 'builtin:changes', name: { en: 'Changes', 'zh-CN': '改动' }, status: 'active', actions: ['inspect_workspace', 'inspect_workspace_file'], clientHashes: { 'workbench.tsx': 'seeded' } })
    const store = makeTestStore({ conversations: [subdirConv], primaryTarget: { kind: 'conversation', conversationId: 1 }, plugins: [pluginSummary], workbenchOpen: true, workbenchTab: 'plugin:builtin:changes/changes' })
    seedPluginClientModule('builtin:changes', 'workbench.tsx', { ChangesWorkbenchPanel: C.ChangesWorkbenchPanel })

    try {
      await withFetchStub(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('/inspect_workspace_file')) {
          const fp = (JSON.parse(String(init?.body ?? '{}')) as { input?: { filePath?: string } }).input?.filePath ?? 'packages/web/src/App.tsx'
          return jsonOk(makeDiffRes(fp, [{ kind: 'add', newLine: 1, text: `changed:${fp}` }], { status: fp.endsWith('removed.ts') ? 'D' : 'M', additions: 1, deletions: 0 }))
        }
        return jsonOk(url.includes('/inspect_workspace') ? subdirWorkspace : { worktrees: [] })
      }, () => withMountedRoot(makeChangesWorkbenchElement(store, subdirConv, { scope: 'working', file: 'src/App.tsx' }), async ({ host }) => {
        await waitForCondition(() => (host.textContent ?? '').includes('changed:packages/web/src/App.tsx'))
        const rows = [...host.querySelectorAll<HTMLButtonElement>('.chg-file-row')]
        const [appRow, siblingRow, deletedRow] = ['App.tsx', 'index.ts', 'removed.ts'].map((n) => rows.find((b) => (b.textContent ?? '').includes(n))!)
        assert.deepEqual([appRow!.getAttribute('draggable'), siblingRow!.getAttribute('draggable'), deletedRow!.getAttribute('draggable')], ['true', 'false', 'false'])
        assert.match(dispatchDragStart(appRow!).get('application/x-helmx-context-ref') ?? '', /"id":"src\/App\.tsx"/)

        await clickAndFlush(mustQuery(host, 'button[aria-label*="Reference"], button[aria-label*="引用"]'))
        assert.equal(inserted.length, 1)
        assert.ok(inserted[0]!.references[0]?.provider === 'core:workspace' && inserted[0]!.references[0]?.id === 'src/App.tsx')

        await clickAndFlush(siblingRow!)
        await waitForCondition(() => (host.textContent ?? '').includes('changed:packages/kernel/src/index.ts'))
        await clickAndFlush(mustQuery(host, 'button[aria-label*="Reference"], button[aria-label*="引用"]'))
        assert.equal(inserted.length, 2)
        assert.ok(inserted[1]!.references.length === 0 && /\/repo\/main\/packages\/kernel\/src\/index\.ts/.test(inserted[1]!.insertText ?? ''))
      }))
    } finally {
      unregister()
      clearPendingComposerInserts()
    }
  })
})
