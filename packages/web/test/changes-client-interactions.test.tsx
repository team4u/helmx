/**
 * `builtin:changes` compiled client TSX interactive DOM tests:
 * Inspector screen, Workbench panel, SwarmWorktreeActionsSlot, PreviewFileDiffSlot & narrow/wide URL params.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import type { ConversationSummary, PluginSummary, PreviewToolbarSlotProps, ScreenProps } from '@helmx/protocol/browser'
import type { HelmxLocale } from '@helmx/ui'
import {
  createBuiltinHostHarness,
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
} from './helpers/builtin-clients.js'
import { actClick, actKey, buttonByText, ensureHappyDom, flushMacrotask } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let components: {
  ChangesInspectorScreen: (p: Partial<ScreenProps>) => React.ReactElement
  ChangesWorkbenchPanel: (p: { conversation?: ConversationSummary; params?: Readonly<Record<string, unknown>> }) => React.ReactElement
  SwarmWorktreeActionsSlot: (p: {
    worktreeId?: string
    path?: string
    branch?: string
    nodeId?: string
    parentConversationId?: number
    mode?: 'member' | 'retained' | 'snapshot'
  }) => React.ReactElement
  PreviewFileDiffSlot: (p: PreviewToolbarSlotProps) => React.ReactElement | null
}

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return makeConversation({
    id,
    title: `Main session ${id}`,
    profileId: 'assistant',
    ownedBy: 'human',
    cwd: '/repo/main',
    model: 'faux/faux-1',
    thinkingLevel: '',
    stateChangeSeq: 1,
    completionSeq: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  })
}

async function clickAndFlush(el: Element): Promise<void> {
  await actClick(el)
  await flushMacrotask(0)
}

function createChangesHarness(options: {
  locale?: HelmxLocale
  conversationId?: number
  conversations?: ConversationSummary[]
  plugins?: PluginSummary[]
  onAction: (pluginId: string, actionId: string, input: Record<string, unknown>) => unknown
}) {
  return createBuiltinHostHarness({
    pluginId: 'builtin:changes',
    locale: options.locale,
    conversationId: options.conversationId,
    conversations: options.conversations ?? [makeConv(1)],
    plugins: options.plugins ?? [
      makePlugin({ id: 'builtin:changes', name: { en: 'Changes', 'zh-CN': '改动' }, version: '0.1.0', status: 'active' }),
      makePlugin({
        id: 'builtin:worktree',
        name: { en: 'Managed Worktrees', 'zh-CN': '受管工作树' },
        version: '0.1.0',
        status: 'active',
      }),
    ],
    onAction: options.onAction,
  })
}

const SAMPLE_WORKSPACE_WORKING = {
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
      subject: 'feat: unpushed work',
      author: 'Dev',
      committedAt: 1_700_000_000_000,
      unpushed: true,
    },
    {
      oid: '9999111122223333444455556666777788880000',
      shortOid: '9999111',
      subject: 'chore: earlier commit',
      author: 'Dev',
      committedAt: 1_699_999_000_000,
      unpushed: false,
    },
  ],
  commitsTruncated: false,
  summary: { totalFiles: 3, additions: 4, deletions: 1, untrackedCount: 1, dirtyFileCount: 3 },
  files: [
    { path: 'src/app.ts', status: 'M', additions: 4, deletions: 1, binary: false, untracked: false },
    { path: 'assets/logo.png', status: 'M', additions: 0, deletions: 0, binary: true, untracked: false },
    { path: 'dist/bundle.min.js', status: 'M', additions: 5200, deletions: 0, binary: false, untracked: false },
  ],
  filesTruncated: false,
}

const SAMPLE_WORKTREE_INSPECT = {
  record: {
    id: 'local:/repo/.helmx-worktrees/wt-1',
    nodeId: 'local',
    repoRoot: '/repo/main',
    path: '/repo/.helmx-worktrees/wt-1',
    branch: 'helmx/spawn-wt1',
    baseCommit: 'bbbb111122223333444455556666777788889999',
    dirtySource: false,
    parentConversationId: 1,
    conversationId: 8,
    origin: 'native',
    status: 'active',
    createdAt: 1000,
  },
  exists: true,
  currentBranch: 'helmx/spawn-wt1',
  currentHead: 'cccc111122223333444455556666777788889999',
  commitsAhead: 1,
  unmergedCommits: 1,
  diffBase: 'baseCommit',
  scope: 'all',
  commits: [
    {
      oid: 'cccc111122223333444455556666777788889999',
      shortOid: 'cccc111',
      subject: 'feat: worktree patch',
      author: 'Agent',
      committedAt: 1_700_000_500_000,
    },
  ],
  commitsTruncated: false,
  summary: { totalFiles: 1, additions: 3, deletions: 0, untrackedCount: 0, dirtyFileCount: 0 },
  files: [{ path: 'wt-file.ts', status: 'A', additions: 3, deletions: 0, binary: false, untracked: false }],
  filesTruncated: false,
}

const SAMPLE_OTHER_WORKTREE = {
  id: 'local:/repo/.helmx-worktrees/wt-other',
  nodeId: 'local',
  repoRoot: '/repo/other',
  path: '/repo/.helmx-worktrees/wt-other',
  branch: 'helmx/spawn-other',
  baseCommit: 'dddd111122223333444455556666777788889999',
  dirtySource: false,
  parentConversationId: 99,
  conversationId: 100,
  origin: 'native',
  status: 'active',
  createdAt: 1000,
}

function handleSampleAction(pluginId: string, actionId: string, input: Record<string, unknown>): unknown {
  if (pluginId === 'builtin:worktree' && actionId === 'list_worktrees') {
    return { worktrees: [SAMPLE_WORKTREE_INSPECT.record, SAMPLE_OTHER_WORKTREE] }
  }
  if (pluginId === 'builtin:worktree' && actionId === 'inspect_worktree') {
    return {
      ...SAMPLE_WORKTREE_INSPECT,
      scope: input['scope'] ?? 'all',
      ...(input['commit'] !== undefined ? { selectedCommit: input['commit'] } : {}),
    }
  }
  if (pluginId === 'builtin:worktree' && actionId === 'inspect_worktree_file') {
    return {
      kind: 'diff',
      filePath: String(input['filePath']),
      status: 'A',
      additions: 3,
      deletions: 0,
      hunks: [{
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 1,
        header: '@@ -0,0 +1,1 @@',
        rows: [{ kind: 'add', newLine: 1, text: 'export const wt = 1' }],
      }],
    }
  }
  if (actionId === 'inspect_workspace') {
    if (input['scope'] === 'unpushed') {
      return {
        ...SAMPLE_WORKSPACE_WORKING,
        scope: 'unpushed',
        diffBase: 'upstream',
        files: [{ path: 'unpushed-only.ts', status: 'A', additions: 5, deletions: 0, binary: false, untracked: false }],
      }
    }
    if (input['scope'] === 'commit') {
      return {
        ...SAMPLE_WORKSPACE_WORKING,
        scope: 'commit',
        diffBase: 'commit',
        selectedCommit: String(input['commit'] ?? SAMPLE_WORKSPACE_WORKING.commits[0]!.oid),
      }
    }
    return SAMPLE_WORKSPACE_WORKING
  }
  if (actionId === 'inspect_workspace_file') {
    const filePath = String(input['filePath'])
    if (filePath === 'assets/logo.png') return { kind: 'binary', filePath, status: 'M', size: 2048 }
    if (filePath === 'dist/bundle.min.js') return {
      kind: 'too_large',
      filePath,
      status: 'M',
      reason: 'line_budget_exceeded',
      additions: 5200,
      deletions: 0,
    }
    if (filePath === 'unpushed-only.ts') {
      return {
        kind: 'untracked',
        filePath,
        status: 'U',
        additions: 1,
        deletions: 0,
        hunks: [{
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 1,
          header: '@@ -0,0 +1,1 @@',
          rows: [{ kind: 'add', newLine: 1, text: 'unpushed line' }],
        }],
      }
    }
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
            { kind: 'remove', oldLine: 1, text: 'const x = oldVal' },
            { kind: 'add', newLine: 1, text: 'const x = newVal' },
          ],
        },
      ],
    }
  }
  return {}
}

describe('changes-client-interactions', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces({ realHooks: true })
    const [screenMod, wbMod, slotsMod] = await Promise.all([
      importBuiltinClientModule('builtin:changes', 'screen.tsx'),
      importBuiltinClientModule('builtin:changes', 'workbench.tsx'),
      importBuiltinClientModule('builtin:changes', 'slots.tsx'),
    ])
    components = {
      ChangesInspectorScreen: screenMod['ChangesInspectorScreen'] as typeof components.ChangesInspectorScreen,
      ChangesWorkbenchPanel: wbMod['ChangesWorkbenchPanel'] as typeof components.ChangesWorkbenchPanel,
      SwarmWorktreeActionsSlot: slotsMod['SwarmWorktreeActionsSlot'] as typeof components.SwarmWorktreeActionsSlot,
      PreviewFileDiffSlot: slotsMod['PreviewFileDiffSlot'] as typeof components.PreviewFileDiffSlot,
    }
  })

  test('ChangesInspectorScreen：作用域严格收敛、无参数空态不盲猜、URL sp.file 窄屏导航、Commit 下拉框与换行切换', async () => {
    const convs = [makeConv(1), makeConv(2, { title: 'Other conv', cwd: '/repo/other' })]
    const emptyH = createChangesHarness({ conversations: convs, onAction: handleSampleAction })
    await emptyH.withMount(e(components.ChangesInspectorScreen, {}), ({ container }) => {
      assert.match(container.textContent ?? '', /No workspace or worktree selected/)
      assert.equal(emptyH.logs.actions.filter((a) => a.actionId === 'inspect_workspace').length, 0)
    })

    const noWtH = createChangesHarness({
      conversations: convs,
      onAction: (p, a, inp) =>
        p === 'builtin:worktree' && a === 'list_worktrees' ? { worktrees: [SAMPLE_OTHER_WORKTREE] } : handleSampleAction(p, a, inp),
    })
    await noWtH.withMount(
      e(components.ChangesInspectorScreen, {}),
      ({ container }) => {
        assert.ok(container.querySelector('button[aria-label="Select workspace or worktree"]') === null)
      },
      { conv: '1' },
    )

    let summaryRefreshCount = 0
    const h = createChangesHarness({
      conversations: convs,
      onAction: (p, a, inp) => {
        if (a === 'inspect_workspace') summaryRefreshCount += 1
        return handleSampleAction(p, a, inp)
      },
    })
    await h.withMount(
      e(components.ChangesInspectorScreen, {}),
      async ({ container, setParams }) => {
        const text = container.textContent ?? ''
        assert.equal(EMOJI_RE.test(text), false)
        assert.match(text, /const x = oldVal/)
        assert.match(text, /const x = newVal/)
        assert.match(text, /1 unpushed/)

        const targetTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Select workspace or worktree"]')!
        await actKey(targetTrigger, 'Enter')
        const optionsText = [...document.body.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '').join('\n')
        assert.match(optionsText, /Current workspace/)
        assert.match(optionsText, /helmx\/spawn-wt1/)
        assert.equal(optionsText.includes('Other conv'), false)
        assert.equal(optionsText.includes('helmx/spawn-other'), false)
        await actKey(targetTrigger, 'Escape')

        for (const forbidden of ['Ask session about file', 'Compare to current', 'Ask main to review', 'Clean up']) {
          assert.equal(text.includes(forbidden), false, forbidden)
        }

        const refreshBtn = container.querySelector<HTMLButtonElement>('.screen-header button[aria-label="Refresh"]')!
        assert.ok(container.querySelector('.screen-toolbar-bar .chg-toolbar') !== null)
        const beforeRefresh = summaryRefreshCount
        await clickAndFlush(refreshBtn)
        assert.ok(summaryRefreshCount > beforeRefresh)

        assert.ok(container.querySelector('.chg-sidebar-search') === null)
        assert.ok(container.querySelector('button[aria-label="Inspect commit"]') === null)

        const screenEl = container.querySelector('.chg-screen')!
        const stageEl = container.querySelector('.chg-split-stage')!
        assert.equal(stageEl.classList.contains('helmx-master-detail'), true)
        assert.equal(screenEl.classList.contains('chg-is-narrow-diff'), false)
        assert.equal(stageEl.getAttribute('data-mobile-pane'), 'master')
        assert.ok(container.querySelector('.chg-mobile-back') === null)

        assert.ok(container.querySelectorAll('.chg-diff-num-single').length > 0)
        assert.equal(container.querySelector('.chg-diff-surface')?.classList.contains('is-wrap'), false)
        const wrapBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Wrap lines"]')!
        assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false')
        await actClick(wrapBtn)
        assert.equal(
          container.querySelector('button[aria-label="Horizontal scroll"]')?.getAttribute('aria-pressed'),
          'true',
        )
        assert.equal(container.querySelector('.chg-diff-surface')?.classList.contains('is-wrap'), true)

        await clickAndFlush(buttonByText(container, 'logo.png')!)
        assert.match(container.textContent ?? '', /Binary file/)
        assert.equal(screenEl.classList.contains('chg-is-narrow-diff'), true)
        assert.equal(stageEl.getAttribute('data-mobile-pane'), 'detail')
        assert.equal(container.querySelector('.chg-file-pager-count')?.textContent, '2/3')
        assert.ok(container.querySelector('.chg-mobile-back') !== null)
        assert.equal(h.logs.paramUpdates.find((u) => u.patch['file'] === 'assets/logo.png')?.push, true)

        await clickAndFlush(container.querySelector<HTMLButtonElement>('button[aria-label="Next file"]')!)
        assert.match(container.textContent ?? '', /Single-file diff exceeds preview budget/)
        assert.match(container.textContent ?? '', /\+5200/)
        assert.equal(container.querySelector('.chg-file-pager-count')?.textContent, '3/3')
        assert.equal(h.logs.paramUpdates.at(-1)?.patch['file'], 'dist/bundle.min.js')
        assert.notEqual(h.logs.paramUpdates.at(-1)?.push, true)

        await clickAndFlush(container.querySelector<HTMLButtonElement>('.chg-mobile-back')!)
        assert.equal(stageEl.getAttribute('data-mobile-pane'), 'master')
        assert.equal(screenEl.classList.contains('chg-is-narrow-diff'), false)

        await clickAndFlush(buttonByText(container, 'Commits')!)
        assert.match(container.querySelector('button[aria-label="Inspect commit"]')?.textContent ?? '', /aaaa111/)

        await clickAndFlush(buttonByText(container, 'Unpushed')!)
        assert.match(container.textContent ?? '', /unpushed-only\.ts/)
        assert.match(container.textContent ?? '', /Untracked file \(full bounded preview\)/)
        assert.equal(container.querySelector('.chg-split-stage')?.getAttribute('data-mobile-pane'), 'detail')
        assert.equal(container.querySelector('.chg-screen')?.classList.contains('chg-is-narrow-diff'), false)
        assert.ok(container.querySelector('.chg-mobile-back') === null)

        await setParams({ wt: SAMPLE_WORKTREE_INSPECT.record.id, scope: 'committed' })
        assert.match(container.textContent ?? '', /export const wt = 1/)
        assert.match(container.querySelector('button[aria-label="Inspect commit"]')?.textContent ?? '', /All committed/)
        assert.equal(h.logs.submissions.length, 0)
      },
      { conv: '1' },
    )
  })

  test('ChangesInspectorScreen：文件数 >= 8 时展示搜索框并实时筛选', async () => {
    const eightFiles = Array.from({ length: 8 }, (_, idx) => ({
      path: `src/file-${idx + 1}.ts`,
      status: 'M' as const,
      additions: 1,
      deletions: 0,
      binary: false,
      untracked: false,
    }))
    const h = createChangesHarness({
      onAction: (_p, a) =>
        a === 'inspect_workspace'
          ? {
            ...SAMPLE_WORKSPACE_WORKING,
            summary: { totalFiles: 8, additions: 8, deletions: 0, untrackedCount: 0, dirtyFileCount: 8 },
            files: eightFiles,
          }
          : { kind: 'unchanged', filePath: 'src/file-1.ts' },
    })
    await h.withMount(
      e(components.ChangesInspectorScreen, {}),
      ({ container }) => {
        assert.ok(container.querySelector('.chg-sidebar-search input[aria-label="Filter changed files…"]') !== null)
        assert.equal(container.querySelectorAll('.chg-file-row').length, 8)
      },
      { conv: '1' },
    )
  })

  test('ChangesWorkbenchPanel & SwarmWorktreeActionsSlot：统一 MasterDetail 自适应舞台、本会话收敛、无嵌套分屏与工作台切签', async () => {
    const conv = makeConv(1)
    const cleanH = createChangesHarness({
      conversationId: 1,
      conversations: [conv],
      onAction: (p, a, inp) => {
        if (p === 'builtin:worktree' && a === 'list_worktrees') return { worktrees: [SAMPLE_OTHER_WORKTREE] }
        if (a === 'inspect_workspace' && inp['scope'] !== 'commit') {
          return {
            ...SAMPLE_WORKSPACE_WORKING,
            summary: { totalFiles: 0, additions: 0, deletions: 0, untrackedCount: 0, dirtyFileCount: 0 },
            files: [],
          }
        }
        return handleSampleAction(p, a, inp)
      },
    })
    await cleanH.withMount(e(components.ChangesWorkbenchPanel, { conversation: conv }), async ({ container }) => {
      assert.ok(container.querySelector('button[aria-label="Change target"]') === null)
      assert.match(container.textContent ?? '', /Working tree is clean/)
      await clickAndFlush(buttonByText(container, 'Inspect recent commits')!)
      assert.equal(cleanH.logs.splitScreens.length, 0)
      assert.match(container.querySelector('button[aria-label="Inspect commit"]')?.textContent ?? '', /aaaa111/)
    })

    const h = createChangesHarness({
      conversationId: 1,
      conversations: [conv, makeConv(99, { title: 'Unrelated conv' })],
      onAction: handleSampleAction,
    })
    const swarmSlot = () =>
      e(components.SwarmWorktreeActionsSlot, {
        worktreeId: SAMPLE_WORKTREE_INSPECT.record.id,
        path: SAMPLE_WORKTREE_INSPECT.record.path,
        branch: SAMPLE_WORKTREE_INSPECT.record.branch,
        nodeId: 'local',
        parentConversationId: 1,
        mode: 'retained',
      })

    await h.withMount(e(
      'div',
      null,
      e(components.ChangesWorkbenchPanel, { conversation: conv }),
      swarmSlot(),
    ), async ({ container, rerender }) => {
      const text = container.textContent ?? ''
      assert.equal(EMOJI_RE.test(text), false)
      assert.equal(text.includes('Full view') || text.includes('Managed worktrees'), false)
      assert.ok(container.querySelector('button[aria-label="Ask coordinator to review & merge"]') === null)
      assert.ok(container.querySelector('button[aria-label="Open in split view"]') === null)

      const wbStage = container.querySelector('.chg-wb-stage')!
      const stageEl = container.querySelector('.chg-split-stage')!
      assert.equal(stageEl.classList.contains('helmx-master-detail'), true)
      assert.equal(stageEl.getAttribute('data-mobile-pane'), 'master')
      assert.match(text, /const x = oldVal/)
      assert.match(text, /const x = newVal/)
      assert.ok(container.querySelectorAll('.chg-diff-num-single').length > 0)

      const targetTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Change target"]')!
      await actKey(targetTrigger, 'Enter')
      const targetOpts = [...document.body.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '').join('\n')
      assert.match(targetOpts, /Current workspace/)
      assert.match(targetOpts, /helmx\/spawn-wt1/)
      assert.equal(targetOpts.includes('helmx/spawn-other'), false)
      await actKey(targetTrigger, 'Escape')

      await clickAndFlush(buttonByText(container, 'logo.png')!)
      assert.equal(h.logs.splitScreens.length, 0)
      assert.match(container.textContent ?? '', /Binary file/)
      assert.equal(stageEl.getAttribute('data-mobile-pane'), 'detail')
      assert.equal(wbStage.classList.contains('chg-is-narrow-diff'), true)
      await clickAndFlush(container.querySelector<HTMLButtonElement>('.chg-mobile-back')!)
      assert.equal(stageEl.getAttribute('data-mobile-pane'), 'master')
      assert.equal(wbStage.classList.contains('chg-is-narrow-diff'), false)

      await rerender(
        e(
          'div',
          null,
          e(
            components.ChangesWorkbenchPanel,
            { conversation: conv, params: { wt: SAMPLE_WORKTREE_INSPECT.record.id } },
          ),
          swarmSlot(),
        ),
      )
      assert.match(container.textContent ?? '', /wt-file\.ts/)
      await clickAndFlush(buttonByText(container, 'wt-file.ts')!)
      assert.match(container.textContent ?? '', /export const wt = 1/)

      await actClick(container.querySelector<HTMLButtonElement>('button[aria-label="View changes: helmx/spawn-wt1"]')!)
      assert.deepEqual(h.logs.workbenchOpens, [
        {
          panelId: 'plugin:builtin:changes/changes',
          conversationId: 1,
          params: { wt: SAMPLE_WORKTREE_INSPECT.record.id },
        },
      ])
      assert.equal(h.logs.splitScreens.length, 0)
      assert.equal(h.logs.submissions.length, 0)
    })
  })

  test('DiffViewer Open full file (workspace + worktree authoritative path, hidden for deleted) & PreviewFileDiffSlot dirty-only repoRoot gate', async () => {
    const conv = makeConv(1, { cwd: '/repo/main/packages/web' })
    const subdirWorkspace = {
      ...SAMPLE_WORKSPACE_WORKING,
      cwd: '/repo/main/packages/web',
      repoRoot: '/repo/main',
      files: [
        { path: 'packages/web/src/App.tsx', status: 'M', additions: 3, deletions: 1, binary: false, untracked: false },
        {
          path: 'packages/web/src/removed.ts',
          status: 'D',
          additions: 0,
          deletions: 4,
          binary: false,
          untracked: false,
        },
      ],
    }
    const h = createChangesHarness({
      conversationId: 1,
      conversations: [conv],
      onAction: (p, a, inp) => {
        if (a === 'inspect_workspace') return subdirWorkspace
        if (a === 'inspect_workspace_file') {
          const fp = String(inp['filePath'] ?? '')
          if (fp === 'packages/web/src/removed.ts') return {
            kind: 'diff',
            filePath: fp,
            status: 'D',
            additions: 0,
            deletions: 4,
            hunks: [],
          }
          return {
            kind: 'diff',
            filePath: fp,
            status: 'M',
            additions: 3,
            deletions: 1,
            hunks: [
              {
                oldStart: 10,
                oldLines: 2,
                newStart: 10,
                newLines: 4,
                header: '@@ -10,2 +10,4 @@',
                rows: [
                  { kind: 'context', oldLine: 10, newLine: 10, text: 'export function App() {' },
                  { kind: 'add', newLine: 11, text: '  const ok = true' },
                ],
              },
            ],
          }
        }
        return handleSampleAction(p, a, inp)
      },
    })

    await h.withMount(
      e(components.ChangesWorkbenchPanel, { conversation: conv, params: { file: 'packages/web/src/App.tsx' } }),
      async ({ container, rerender }) => {
        await clickAndFlush(container.querySelector<HTMLButtonElement>('button[aria-label="Open full file"]')!)
        assert.deepEqual(
          h.logs.workspaceFileOpens,
          [{ conversationId: 1, path: '/repo/main/packages/web/src/App.tsx', startLine: 11 }],
        )

        await clickAndFlush(buttonByText(container, 'removed.ts')!)
        assert.ok(container.querySelector('button[aria-label="Open full file"]') === null)

        h.logs.workspaceFileOpens.length = 0
        await rerender(e(
          components.ChangesWorkbenchPanel,
          { conversation: conv, params: { wt: SAMPLE_WORKTREE_INSPECT.record.id, file: 'wt-file.ts' } },
        ))
        await clickAndFlush(container.querySelector<HTMLButtonElement>('button[aria-label="Open full file"]')!)
        assert.deepEqual(h.logs.workspaceFileOpens, [
          {
            conversationId: SAMPLE_WORKTREE_INSPECT.record.conversationId,
            path: `${SAMPLE_WORKTREE_INSPECT.record.path}/wt-file.ts`,
            startLine: 1,
          },
        ])

        await rerender(e(
          components.ChangesWorkbenchPanel,
          { conversation: conv, params: { wt: SAMPLE_WORKTREE_INSPECT.record.id, file: 'already-committed.ts' } },
        ))
        assert.match(container.textContent ?? '', /No diff in the current scope/)
        assert.match(container.textContent ?? '', /already-committed\.ts/)
      },
    )

    h.logs.workbenchOpens.length = 0
    const previewEl = (props: PreviewToolbarSlotProps) => e(components.PreviewFileDiffSlot, props)
    await h.withMount(
      previewEl({
        source: {
          kind: 'workspace-file',
          conversationId: 1,
          path: 'src/App.tsx',
          resolvedPath: '/repo/main/packages/web/src/App.tsx',
          nodeId: 'local',
        },
        name: 'App.tsx',
        mime: 'text/typescript',
        markdown: false,
        loaded: true,
        surface: 'surface',
      }),
      async ({ container, rerender }) => {
        await actClick(container.querySelector<HTMLButtonElement>('button[data-changes-preview-diff="true"]')!)
        assert.deepEqual(h.logs.workbenchOpens, [
          {
            panelId: 'plugin:builtin:changes/changes',
            conversationId: 1,
            params: { scope: 'working', file: 'packages/web/src/App.tsx' },
          },
        ])

        for (const hiddenProps of [
          {
            source: {
              kind: 'workspace-file' as const,
              conversationId: 1,
              path: 'src/Clean.tsx',
              resolvedPath: '/repo/main/packages/web/src/Clean.tsx',
              nodeId: 'local',
            },
            name: 'Clean.tsx',
            mime: 'text/typescript',
            markdown: false,
          },
          {
            source: {
              kind: 'workspace-file' as const,
              conversationId: 1,
              path: '/etc/hosts',
              resolvedPath: '/etc/hosts',
              nodeId: 'local',
            },
            name: 'hosts',
            mime: 'text/plain',
            markdown: false,
          },
          {
            source: { kind: 'artifact' as const, artifactId: 'art-1', conversationId: 1 },
            name: 'report.md',
            mime: 'text/markdown',
            markdown: true,
          },
        ]) {
          await rerender(previewEl({ ...hiddenProps, loaded: true, surface: 'surface' }))
          assert.ok(container.querySelector('button[data-changes-preview-diff="true"]') === null, hiddenProps.name)
        }
      },
    )
  })

  test('ChangesWorkbenchPanel under ScreenParamsContext: narrow <=680px pushes history on file drill-down, wide >680px replaces without pushing, and back/scope clear ssp.file', async () => {
    const h = createChangesHarness({ conversationId: 1, conversations: [makeConv(1)], onAction: handleSampleAction })
    await h.withMount(e(
      components.ChangesWorkbenchPanel,
      { conversation: makeConv(1) },
    ), async ({ container, setParams }) => {
      const stage = container.querySelector<HTMLDivElement>('.chg-wb-stage')!
      Object.defineProperty(stage, 'clientWidth', { value: 900, configurable: true })
      const rowApp = [...container.querySelectorAll<HTMLButtonElement>('.chg-file-row')].find((b) => (b.textContent ?? '').includes('app.ts'))!
      await clickAndFlush(rowApp)
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: 'src/app.ts' } })

      await setParams({})
      Object.defineProperty(stage, 'clientWidth', { value: 390, configurable: true })
      await clickAndFlush(rowApp)
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: 'src/app.ts' }, push: true })

      await clickAndFlush(container.querySelector<HTMLButtonElement>('button[aria-label*="Next"], button[aria-label*="下一个"]')!)
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: 'assets/logo.png' } })

      await clickAndFlush(container.querySelector<HTMLButtonElement>('.chg-mobile-back')!)
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: undefined } })

      await clickAndFlush(rowApp)
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: 'src/app.ts' }, push: true })
      await clickAndFlush(buttonByText(container, 'Commits')!)
      assert.deepEqual(h.logs.paramUpdates.at(-1), { patch: { file: undefined } })
    })
  })
})
