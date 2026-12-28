/** 详情按会话摘要和运行投影更新，避免订阅子会话全文或实时输出。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import {
  React, act, createWorkflowHostHarness, findButtonByText, loadWorkflowComponents, makeConvSummary,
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

test('工具详情按精确调用关联区分零、唯一和多候选，且续接按已知 ID 验证父会话', async () => {
  const other = makeConvSummary(21, { parentConversationId: 2, parentToolCallId: 'call-bg' })
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent], coldSummaries: [other], forbidCatalog: true, locale: 'en' })
  const view = (input?: unknown) => e(SubagentToolDetail, { callId: 'call-bg', toolName: 'subagent', status: 'running', conversationId: 1, input, onClose() {} })
  await h.withMounted(view(), async ({ container, rerender }) => {
    const navigation = () => container.querySelector('button')?.textContent ?? ''
    const change = async (summaries: typeof child[]) => {
      await act(async () => {
        h.setColdSummaries(summaries)
        const scope = h.getTaskScope(1)
        h.setTaskScope(1, { ...scope, links: scope.links + 1 })
      })
    }
    assert.equal(navigation(), '')
    assert.doesNotMatch(container.textContent!, /multiple child/)
    await change([other, child])
    assert.match(navigation(), /#11/)
    await change([other, child, { ...child, id: 12 }])
    assert.equal(navigation(), '')
    assert.match(container.textContent!, /multiple child/)
    await change([other, child])
    assert.match(navigation(), /#11/)
    await change([other])
    assert.equal(navigation(), '')
    await change([other, { ...child, parentToolCallId: 'new-call' }])
    const actionCount = h.log.actions.length
    rerender(view({ resume: 11 }))
    assert.match(navigation(), /#11/)
    rerender(view({ resume: 21 }))
    assert.equal(navigation(), '')
    assert.equal(h.log.actions.length, actionCount)
    assert.deepEqual(h.log.actions[0]?.input, { conversationId: 1, pairs: [{ parentConversationId: 1, parentToolCallId: 'call-bg' }] })
  })
})

test('工具关联忽略跨启动的迟到结果，读取失败后可重试', async () => {
  const oldLookup = deferred<unknown>()
  let attempts = 0
  const h = createWorkflowHostHarness({
    conversationId: 1, conversations: [parent], coldSummaries: [child], forbidCatalog: true, locale: 'en',
    onAction(_plugin, action) {
      if (action !== 'child_links') return undefined
      attempts++
      if (attempts === 1) return oldLookup.promise
      if (attempts === 2) throw new Error('Child link read failed')
      return undefined
    },
  })
  const tool = e(SubagentToolDetail, { callId: 'call-bg', toolName: 'subagent', status: 'running', conversationId: 1, onClose() {} })
  await h.withMounted(tool, async ({ container }) => {
    const previous = h.getTaskScope(1)
    await act(async () => h.setTaskScope(1, { ...previous, epoch: 'after-restart' }))
    assert.match(container.textContent!, /Child link read failed/)
    await act(async () => oldLookup.resolve({ scope: previous, links: [{ match: 'unique', conversationId: 11 }] }))
    assert.doesNotMatch(container.textContent!, /#11/)
    assert.match(container.textContent!, /Child link read failed/)
    await act(async () => findButtonByText(container, 'Retry').click())
    assert.match(container.textContent!, /#11/)
    assert.equal(attempts, 3)
  })
})
