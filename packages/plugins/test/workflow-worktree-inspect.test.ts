/** builtin:workflow 只读工作树插槽集成（builtin:changes）与重放 Popover 测试。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { WorkflowRunSummary } from '../src/contracts.js'
import {
  React, SDK, act, actClick, actSetValue, createWorkflowHostHarness, findButtonByText as buttonByText,
  importChangesClientModule, importChangesModels, importWorkflowClientModule, importWorkflowModels,
  makeConvSummary, makeWorkflowNode as node, makeWorkflowRunSummary, mountSharedPluginNamespaces, type WorktreeSlotComponents,
} from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const [m, chg] = await Promise.all([importWorkflowModels(), importChangesModels()])
const WorkflowWorkbenchPanel = (await importWorkflowClientModule('workbench.tsx', undefined, { realHooks: true }))['WorkflowWorkbenchPanel'] as React.ComponentType<Record<string, unknown>>
const changesSlots = await importChangesClientModule('slots.tsx', undefined, { realHooks: true, scope: 'chg-slots' })
const worktreeSlots: WorktreeSlotComponents = {
  WorktreeInspectSlot: changesSlots['WorkflowWorktreeInspectSlot'] as React.ComponentType<Record<string, unknown>>,
  WorktreeTraceInspectSlot: changesSlots['WorktreeTraceInspectSlot'] as React.ComponentType<Record<string, unknown>>,
}
const run = (p: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => makeWorkflowRunSummary({ status: 'completed', ...p })

const INSPECT_RAW = {
  record: { id: 'local:/repo/.helmx-worktrees/app-ab12cd34', nodeId: 'local', path: '/repo/.helmx-worktrees/app-ab12cd34', branch: 'helmx/spawn-ab12cd34', baseCommit: '5f1e9c0ffffffffffffffffffffffffffffffffff', repoRoot: '/repo', dirtySource: false, parentConversationId: 1, conversationId: 7, origin: 'native', status: 'active', createdAt: 123 },
  exists: true, currentBranch: 'helmx/spawn-ab12cd34', currentHead: 'aa11'.repeat(10), commitsAhead: 1, diffBase: 'baseCommit', scope: 'all',
  commits: [{ oid: 'aa11'.repeat(10), shortOid: 'aa11aa1', subject: 'feat: sample change', author: 'Agent', committedAt: 1_700_000_000_000 }], commitsTruncated: false,
  summary: { totalFiles: 3, additions: 12, deletions: 2, untrackedCount: 2, dirtyFileCount: 2 },
  files: [
    { path: 'feature.txt', status: 'A', additions: 12, deletions: 2, binary: false, untracked: false },
    { path: 'draft.txt', status: 'U', additions: 0, deletions: 0, binary: false, untracked: true },
    { path: 'note.txt', status: 'U', additions: 0, deletions: 0, binary: false, untracked: true },
  ],
  filesTruncated: false,
}

test('parseWorktreeInspectResult / buildChangesScreenTarget / parseWorkflowArgsInput', () => {
  const parsed = chg.parseWorktreeInspectResult(INSPECT_RAW)!
  assert.deepEqual([parsed.record.id, parsed.summary.dirtyFileCount, parsed.commitsAhead], ['local:/repo/.helmx-worktrees/app-ab12cd34', 2, 1])
  for (const bad of [undefined, { exists: true }, { ...INSPECT_RAW, summary: { totalFiles: 'bad' } }]) assert.equal(chg.parseWorktreeInspectResult(bad), undefined)
  assert.equal(chg.buildChangesScreenTarget({ wt: 'local:/a', conv: undefined, file: '' }), 'screen:builtin:changes/inspector?wt=local%3A%2Fa')
  assert.deepEqual([m.parseWorkflowArgsInput(''), m.parseWorkflowArgsInput('   '), m.parseWorkflowArgsInput('{"a":1}')], [{ ok: true }, { ok: true }, { ok: true, args: { a: 1 } }])
  for (const [locale, pattern] of [['en', /Invalid JSON arguments/], ['zh-CN', /JSON 格式无效/]] as const) {
    const res = m.parseWorkflowArgsInput('{a:1}', locale)
    assert.ok(!res.ok && pattern.test(res.error))
  }
})

test('工作流节点卡 WorktreeInspectSlot 与 Replay Popover（正常提交、JSON 覆盖、非法阻断、双击防重）', async () => {
  const parent = makeConvSummary(1, { cwd: '/repo' })
  const wtNode = node({ id: 'c1', status: 'done', label: '实现者', prompt: '实现功能', worktree: { path: '/repo/.helmx-worktrees/app-ab12cd34', branch: 'helmx/spawn-ab12cd34', id: 'local:/repo/.helmx-worktrees/app-ab12cd34', baseCommit: '5f1e9c0aaa' } })
  const h = createWorkflowHostHarness({
    conversationId: 1, conversations: [parent], runsByConversation: { 1: [run({ id: 'wf_done', savedName: 'release', nodes: [wtNode] })] },
    worktreeSlots, locale: 'en', onAction: (_p, id) => (id === 'run' ? { run: { id: 'wf_replayed' } } : undefined),
  })
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: parent }), async (ui) => {
    const runToggle = ui.container.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!
    assert.deepEqual([ui.container.querySelectorAll('.chg-compact-slot-btn').length, runToggle.getAttribute('aria-expanded')], [0, 'false'])
    await actClick(runToggle)
    assert.deepEqual([runToggle.getAttribute('aria-expanded'), ui.container.querySelectorAll('.chg-compact-slot-btn').length, h.log.actions.length], ['true', 1, 0])

    await actClick(buttonByText(ui.container, 'View changes'))
    assert.deepEqual([h.log.workbenchTabs, h.log.workbenchParams, h.log.splitScreens], [['plugin:builtin:changes/changes'], [{ wt: 'local:/repo/.helmx-worktrees/app-ab12cd34' }], []])
    await actClick(ui.container.querySelector<HTMLButtonElement>('.helmx-exec-card-nested .helmx-exec-card-main[aria-expanded]')!)
    assert.equal(ui.container.querySelectorAll('.chg-compact-slot-btn').length, 1)

    await actClick(buttonByText(ui.container, 'Checkpoint replay'))
    const pop = document.body.querySelector('.wf-replay-popover') ?? document.body
    assert.match(pop.textContent!, /Replay release \(wf_done\) in conversation #1/)
    await actClick(buttonByText(pop, 'Start replay'))
    assert.deepEqual(h.log.actions.find((a) => a.actionId === 'run')!.input, { resumeFromRunId: 'wf_done', conversationId: 1 })
    assert.ok(h.log.notices.some((n) => n.message.includes('wf_replayed')))
  })

  let resolveRun: ((v: unknown) => void) | undefined
  const h2 = createWorkflowHostHarness({
    conversationId: 1, conversations: [parent], runsByConversation: { 1: [run({ id: 'wf_inline', nodes: [] })] }, locale: 'en',
    onAction: (_p, id) => (id === 'run' ? new Promise((r) => { resolveRun = r }) : undefined),
  })
  await h2.withMounted(e(WorkflowWorkbenchPanel, { conversation: parent }), async (ui) => {
    await actClick(buttonByText(ui.container, 'Checkpoint replay'))
    const pop = document.body.querySelector('.wf-replay-popover') ?? document.body
    const argsInput = pop.querySelector<HTMLInputElement>('.wf-replay-input')!
    await actSetValue(argsInput, '{oops}')
    await actClick(buttonByText(pop, 'Start replay'))
    assert.ok(h2.log.actions.filter((a) => a.actionId === 'run').length === 0 && /Invalid JSON arguments/.test(pop.textContent!))

    await actSetValue(argsInput, '{"target":"prod"}')
    const submitBtn = buttonByText(pop, 'Start replay')
    await act(async () => { submitBtn.click(); submitBtn.click() })
    const calls = h2.log.actions.filter((a) => a.actionId === 'run')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0]!.input, { resumeFromRunId: 'wf_inline', conversationId: 1, args: { target: 'prod' } })
    await act(async () => { resolveRun?.({ run: { id: 'wf_new' } }) })
  })
})

test('独立子代理卡与直接挂载的 WorkflowWorktreeInspectSlot：按 nodeId 构造 target，无会话上下文回退分屏且不触发抽屉', async () => {
  const parent = makeConvSummary(1)
  const child12 = makeConvSummary(12, { parentConversationId: 1, nodeId: 'remote-1', cwd: '/wt' })
  const bgRun = run({ id: 'wf_bg2', kind: 'subagent', name: '远端后台任务', nodes: [{ id: 'n1', kind: 'agent', status: 'done', conversationId: 12, worktree: { path: '/shared/wt', branch: 'helmx/wt' } }] })
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, child12], runsByConversation: { 1: [bgRun] }, worktreeSlots, locale: 'en' })

  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: parent }), async (ui) => {
    const collapseBtn = ui.container.querySelector<HTMLButtonElement>('.helmx-exec-card-disclosure[aria-expanded]')!
    assert.deepEqual([collapseBtn.getAttribute('aria-expanded'), ui.container.querySelectorAll('.chg-compact-slot-btn').length], ['false', 1])
    await actClick(buttonByText(ui.container, 'View changes'))
    assert.deepEqual([h.log.workbenchTabs, h.log.workbenchParams, h.log.splitScreens, h.log.drawers], [['plugin:builtin:changes/changes'], [{ wt: 'remote-1:/shared/wt' }], [], []])
    await actClick(collapseBtn)
    assert.deepEqual([collapseBtn.getAttribute('aria-expanded'), ui.container.querySelectorAll('.chg-compact-slot-btn').length], ['true', 1])
  })

  await h.withMounted(e(worktreeSlots.WorktreeInspectSlot!, { worktree: { path: '/standalone/wt', branch: 'helmx/standalone' }, nodeId: 'local' }), async (ui) => {
    await actClick(buttonByText(ui.container, 'View changes'))
    assert.deepEqual([h.log.workbenchTabs, h.log.workbenchParams, h.log.splitScreens], [['plugin:builtin:changes/changes', 'plugin:builtin:changes/changes'], [{ wt: 'remote-1:/shared/wt' }, { wt: 'local:/standalone/wt' }], []])
  })

  const noConvCtx = SDK.createPluginClientContext(h.port, 'builtin:changes', undefined)
  await h.withMounted(
    e(SDK.PluginClientContext.Provider, { value: noConvCtx }, e(worktreeSlots.WorktreeInspectSlot!, { worktree: { path: '/no-conv/wt', branch: 'helmx/no-conv' }, nodeId: 'local' })),
    async (ui) => {
      await actClick(buttonByText(ui.container, 'View changes'))
      assert.deepEqual(h.log.splitScreens, ['screen:builtin:changes/inspector?wt=local%3A%2Fno-conv%2Fwt'])
    },
  )
})
