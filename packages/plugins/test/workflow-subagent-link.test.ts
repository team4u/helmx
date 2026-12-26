/** builtin:workflow subagent / SubagentWorkflow 运行期关联测试。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { importWorkflowModels, makeConvSummary, makeWorkflowRunSummary, mountSharedPluginNamespaces } from './helpers/workflow-client-harness.js'

mountSharedPluginNamespaces()
const m = await importWorkflowModels()

const conv = (id: number, parentConversationId?: number, parentToolCallId?: string) =>
  makeConvSummary(id, { title: `会话 ${id}`, profileId: 'assistant', ...(parentConversationId !== undefined ? { parentConversationId } : {}), ...(parentToolCallId !== undefined ? { parentToolCallId } : {}) })
const wfRun = (id: string, conversationId: number, status: WorkflowRunSummary['status'], updatedAt = 1, parentToolCallId?: string): WorkflowRunSummary =>
  makeWorkflowRunSummary({ id, name: `run ${id}`, conversationId, status, createdAt: 1, updatedAt, ...(parentToolCallId !== undefined ? { parentToolCallId } : {}) })

test('resolveSubagentConversationId：优先级与 resume 匹配/跨父拒绝；零 JSON.parse 兜底', () => {
  const convs = [conv(10, 1), conv(11, 1, 'call-abc'), conv(12, 2, 'call-abc')]
  const metaCases: Array<[Parameters<typeof m.resolveSubagentConversationId>[0], number | undefined]> = [
    [{ callId: 'call-abc', input: { prompt: '修构建' } }, 11],
    [{ callId: 'call-none', input: {}, presentationMeta: { ok: true, execution: { conversationId: 11, executionId: 'herdr:1' } } }, 11],
    [{ callId: 'call-none', input: {} }, undefined],
    [{ callId: 'call-none', input: {}, presentationMeta: '{"ok":true,"execution":{"conversationId":11}}' }, undefined],
    [{ callId: 'call-none', input: {}, presentationMeta: { ok: true, execution: { conversationId: 0 } } }, undefined],
    [{ callId: 'call-none', input: {}, presentationMeta: { ok: true, runId: 'wf_abc', execution: { executionId: 'pane-9' } } }, undefined],
  ]
  for (const [call, expected] of metaCases) assert.equal(m.resolveSubagentConversationId(call, 1, convs), expected)

  assert.equal(m.resolveSubagentConversationId({ callId: 'call-abc' }, 1, [...convs, conv(13, 1, 'call-abc')]), undefined)
  assert.equal(m.resolveSubagentConversationId({ callId: 'call-abc', presentationMeta: { ok: false } }, 1, convs), undefined)
  const resumeConvs = [conv(21, 1), conv(22, 2)]
  for (const [resume, expected] of [['21', 21], [21, 21], ['22', undefined], ['worker-1', undefined], [0, undefined], [-21, undefined], [1.5, undefined], [99, undefined]] as const) {
    assert.equal(m.resolveSubagentConversationId({ callId: 'call-xyz', input: { resume } }, 1, resumeConvs), expected)
  }
})

test('resolveWorkflowRunForTool / resolveSubagentExecutionMeta / isBackgroundWorkflowResultHandle', () => {
  const dual = [wfRun('run-a', 1, 'running', 5, 'call-wf'), wfRun('run-b', 1, 'running', 9, 'call-other')]
  assert.equal(m.resolveWorkflowRunForTool({ callId: 'call-wf' }, 1, dual)?.id, 'run-a')
  assert.equal(m.resolveWorkflowRunForTool({ callId: 'call-wf' }, 2, dual), undefined)
  assert.equal(m.resolveWorkflowRunForTool({ callId: 'call-missing', presentationMeta: { ok: true, runId: 'run-a' } }, 1, dual)?.id, 'run-a')
  assert.equal(m.resolveWorkflowRunForTool({ callId: undefined }, 1, dual), undefined)

  const reused = [dual[0]!, wfRun('wf_later', 1, 'completed', 12, 'call-wf')]
  const later = { callId: 'call-wf', presentationMeta: { ok: true, runId: 'wf_later' } }
  assert.equal(m.resolveSubagentExecutionMeta(later, 1, reused).run?.id, 'wf_later')
  assert.equal(m.resolveWorkflowRunForTool(later, 1, dual), undefined)
  assert.equal(m.resolveWorkflowRunForTool({ callId: 'call-wf' }, 1, reused), undefined)
  assert.equal(m.resolveWorkflowRunForTool({ callId: 'call-wf', presentationMeta: { ok: false } }, 1, dual), undefined)

  for (const [raw, expected] of [[{ ok: true, background: true, runId: 'wf_1' }, true], [{ ok: true, runId: 'wf_1' }, false], ['{"background":true}', false]] as const) {
    assert.equal(m.isBackgroundWorkflowResultHandle(raw), expected)
  }
  for (const [input, meta, expected] of [
    [{ resumeFromRunId: 'wf_1' }, { ok: true, runId: 'wf_2', label: 'Daily Audit' }, 'Daily Audit'],
    [{ resumeFromRunId: 'wf_1' }, { ok: true, runId: 'wf_2', label: 'wf_2' }, 'Resume wf_1'],
    [{ skill: { skillId: 'code-review', path: 'workflows/review.js' } }, undefined, 'code-review/workflows/review.js'],
    [{ skill: { skillId: 'code-review', path: 'workflows/review.js' }, label: 'PR Review' }, undefined, 'PR Review'],
  ] as const) assert.equal(m.resolveWorkflowToolFallbackLabel(input, 'en', meta), expected)

  const prefRun = wfRun('wf_pref', 1, 'running', 3, 'call-p')
  prefRun.nodes = [{ id: 'n1', kind: 'agent', status: 'running', worktree: { path: '/wt/from-run', branch: 'helmx/from-run' } }]
  const meta = m.resolveSubagentExecutionMeta({
    callId: 'call-p',
    presentationMeta: { ok: true, runId: 'wf_pref', execution: { nodeId: 'node-a', executionId: 'pane-9', effectiveCwd: '/wt dir/sub', worktree: { path: '/wt/from-meta', branch: 'helmx/from-meta' } } },
  }, 1, [prefRun])
  assert.deepEqual([meta.run?.id, meta.worktree, meta.executionId, meta.nodeId, meta.effectiveCwd], ['wf_pref', { path: '/wt/from-run', branch: 'helmx/from-run' }, 'pane-9', 'node-a', '/wt dir/sub'])
  assert.deepEqual(m.resolveSubagentExecutionMeta({ callId: 'call-p' }, 2, [prefRun]), {})

  const bgRun = wfRun('wf_bg_acp', 1, 'running', 10, 'call-bg-acp')
  bgRun.nodes = [{ id: 'subagent', kind: 'agent', status: 'running', agentType: 'acp:agy', executionId: 'acp_bg_99', nodeId: 'gpu-1', effectiveCwd: '/srv/wt/bg' }]
  const bgMeta = m.resolveSubagentExecutionMeta({ callId: 'call-bg-acp', presentationMeta: { ok: true, background: true, runId: 'wf_bg_acp' } }, 1, [bgRun])
  assert.deepEqual([bgMeta.agentType, bgMeta.executionId, bgMeta.nodeId, bgMeta.effectiveCwd], ['acp:agy', 'acp_bg_99', 'gpu-1', '/srv/wt/bg'])
})
