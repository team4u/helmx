/** 详情按会话摘要和运行投影更新，避免订阅子会话全文或实时输出。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  React, createWorkflowHostHarness, loadWorkflowComponents, makeConvSummary,
  makeWorkflowNode, makeWorkflowRunSummary, mountSharedPluginNamespaces,
} from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const { SubagentToolDetail, WorkflowToolDetail } = await loadWorkflowComponents('index.tsx')
const parent = makeConvSummary(1)
const child = makeConvSummary(11, { parentConversationId: 1, parentToolCallId: 'call-bg' })

test('派工与工作流详情跟随审批和失败状态，同时保留原派工结果', async () => {
  for (const kind of ['subagent', 'workflow'] as const) {
    const run = makeWorkflowRunSummary({
      id: 'wf_bg', kind, parentToolCallId: 'call-bg',
      nodes: [makeWorkflowNode({ id: 'agent', status: 'running', conversationId: 11 })],
    })
    const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, child], runsByConversation: { 1: [run] }, locale: 'en' })
    const view = e(kind === 'subagent' ? SubagentToolDetail : WorkflowToolDetail, {
      callId: 'call-bg', toolName: kind === 'subagent' ? 'subagent' : 'SubagentWorkflow',
      presentationMeta: { ok: true, background: true, runId: run.id, status: 'running' }, status: 'done', conversationId: 1, onClose() {},
    })
    await h.withMounted(view, ({ container }) => {
      assert.match(container.textContent!, /Execution statusRunning/)
      h.setConversations([parent, { ...child, status: 'blocked' }])
      assert.match(container.textContent!, /Execution statusAwaiting approval/)
      h.setRuns(1, [{ ...run, status: 'failed', error: 'Gate command exited with code 1' }])
      assert.match(container.textContent!, /Dispatch statusDispatched.*Execution statusFailed.*Gate command exited with code 1/s)
      assert.deepEqual([h.log.loadDetailCalls, h.log.liveSubscriptions], [[], []])
    })
  }
})

test('续接子会话后，旧派工详情不再显示新回合的审批状态', async () => {
  const run = makeWorkflowRunSummary({
    id: 'wf_bg', kind: 'subagent', parentToolCallId: 'call-bg',
    nodes: [makeWorkflowNode({ id: 'agent', status: 'running', conversationId: 11 })],
  })
  const call = { callId: 'call-bg', toolName: 'subagent', index: 0, status: 'done' as const, presentationMeta: { ok: true, execution: { conversationId: 11 } } }
  const h = createWorkflowHostHarness({
    conversationId: 1, conversations: [parent, { ...child, pendingAskCount: 1 }],
    runsByConversation: { 1: [run] }, timelineToolCalls: [call], locale: 'en',
  })
  await h.withMounted(e(SubagentToolDetail, { ...call, conversationId: 1, onClose() {} }), ({ container }) => {
    assert.match(container.textContent!, /Execution statusAwaiting approval/)
    h.setTimelineToolCalls([call, { callId: 'new-call', toolName: 'subagent', index: 1, status: 'running', input: { resume: 11 } }])
    assert.match(container.textContent!, /Execution statusRunning/)
  })
})
