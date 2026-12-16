/** builtin:workflow 插件 client 会话文档响应、后台活动注册与 60Hz 零订阅回归测试。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { TimelineToolCallSummary } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { React, act, createWorkflowHostHarness, importWorkflowClientModule, makeConvSummary, makeWorkflowRunSummary, mountSharedPluginNamespaces } from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const mod = await importWorkflowClientModule('index.tsx', undefined, { realHooks: true })
const SubagentToolView = mod['SubagentToolView'] as React.ComponentType<Record<string, unknown>>
const WorkflowToolView = mod['WorkflowToolView'] as React.ComponentType<Record<string, unknown>>
const makeRun = (p: Partial<WorkflowRunSummary>): WorkflowRunSummary => makeWorkflowRunSummary({ createdAt: 1, updatedAt: 2, ...p })
const parent = makeConvSummary(1)

test('SubagentToolView：消费 runs 增量、登记/释放后台活动、零 detail 加载且零 live 60Hz 订阅、点击开抽屉', async () => {
  const child = makeConvSummary(11, { parentConversationId: 1, parentToolCallId: 'call-bg' })
  const run = makeRun({ id: 'wf_bg', kind: 'subagent', name: '后台任务', parentToolCallId: 'call-bg', nodes: [{ id: 'agent', kind: 'agent', status: 'running', conversationId: 11 }] })
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, child], runsByConversation: { 1: [run] }, locale: 'en' })
  const view = e(SubagentToolView, { callId: 'call-bg', toolName: 'subagent', input: { prompt: '跑后台测试' }, result: '已提交', presentationMeta: { ok: true, execution: { conversationId: 11 } }, status: 'done', conversationId: 1 })
  await h.withMounted(view, (ui) => {
    assert.match(ui.container.textContent!, /Running in background/)
    assert.deepEqual([h.log.activeToolCallIds.has('call-bg'), h.log.loadDetailCalls, h.log.liveSubscriptions], [true, [], []])
    act(() => { ui.container.querySelector<HTMLElement>('button.helmx-timeline-row-body')!.click() })
    assert.deepEqual([h.log.drawers, h.log.screens, h.log.workbenchOpens], [[11], [], []])

    h.setConversations([parent, { ...child, status: 'blocked' }])
    assert.ok(/Awaiting approval/.test(ui.container.textContent!) && h.log.activeToolCallIds.has('call-bg'))

    h.setConversations([parent, child])
    // 调用本身成功、run 失败/中止：红叉只跟随调用失败所以不出现，run 的真实执行状态仍由状态灯表达，摘要保留错误首行作诊断
    for (const [status, pattern, lightTone, error] of [
      ['failed', /Failed/, 'failed', 'Gate 命令退出码 1'], ['aborted', /Aborted/, 'aborted', undefined], ['completed', /Completed/, 'done', undefined],
    ] as const) {
      h.setRuns(1, [{ ...run, status, ...(error !== undefined ? { error } : {}) }])
      ui.rerender(view)
      assert.ok(ui.container.querySelector('.helmx-timeline-row[data-error]') === null)
      assert.equal(ui.container.querySelector('.helmx-status-light')?.getAttribute('data-tone'), lightTone)
      assert.ok((ui.container.querySelector('.helmx-timeline-row-summary')?.textContent ?? '').includes(error ?? '') && pattern.test(ui.container.textContent!) && !h.log.activeToolCallIds.has('call-bg'))
    }
  })
})

test('子会话 working/blocked 与真实 run.running 报告活动；静态文本不伪造；终态与卸载释放', async () => {
  const child = makeConvSummary(11, { parentConversationId: 1, parentToolCallId: 'child-call' })
  for (const status of ['working', 'blocked', 'idle', 'done', 'error'] as const) {
    const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, { ...child, status }], runsByConversation: { 1: [] } })
    await h.withMounted(e(SubagentToolView, { callId: 'child-call', toolName: 'subagent', input: { prompt: '子任务' }, result: '已提交', status: 'done', conversationId: 1 }), () => {
      assert.equal(h.log.activeToolCallIds.has('child-call'), status === 'working' || status === 'blocked')
    })
  }
  const hStatic = createWorkflowHostHarness({ conversationId: 1, conversations: [parent], runsByConversation: { 1: [] } })
  await hStatic.withMounted(e(SubagentToolView, { callId: 'unknown', toolName: 'subagent', input: {}, result: '{"status":"running"}', status: 'done', conversationId: 1 }), () => {
    assert.equal(hStatic.log.activeToolCallIds.has('unknown'), false)
  })
  for (const toolName of ['SubagentWorkflow', 'subagent'] as const) {
    const callId = `${toolName}-call`
    const Comp = toolName === 'SubagentWorkflow' ? WorkflowToolView : SubagentToolView
    const run = makeRun({ id: `run-${toolName}`, kind: toolName === 'subagent' ? 'subagent' : 'workflow', name: '真实后台运行', parentToolCallId: callId, nodes: [{ id: 'external', kind: 'agent', status: 'running', executionId: 'pane-42' }] })
    const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent], runsByConversation: { 1: [run] } })
    await h.withMounted(e(Comp, { callId, toolName, input: {}, result: '已提交', status: 'done', conversationId: 1 }), () => {
      assert.equal(h.log.activeToolCallIds.has(callId), true)
      for (const status of ['failed', 'aborted', 'completed'] as const) { h.setRuns(1, [{ ...run, status }]); assert.equal(h.log.activeToolCallIds.has(callId), false) }
      h.setRuns(1, [{ ...run, status: 'running' }])
      assert.equal(h.log.activeToolCallIds.has(callId), true)
    })
    assert.equal(h.log.activeToolCallIds.has(callId), false)
  }
})

test('resume 仅最新调用报告活动；卸载旧卡不误删新卡登记；无关工具更新零通知/零重渲染', async () => {
  const child = makeConvSummary(11, { status: 'working', parentConversationId: 1, parentToolCallId: 'old-call' })
  const oldRun = makeRun({ id: 'old-run', kind: 'subagent', name: '首次运行', parentToolCallId: 'old-call', nodes: [{ id: 'agent', kind: 'agent', status: 'running', conversationId: 11 }] })
  const exec11 = { ok: true, execution: { conversationId: 11 } }
  const oldInput = { prompt: '首轮' }
  const newInput = { resume: 11, prompt: '继续' }
  const oldCall = { callId: 'old-call', toolName: 'subagent', status: 'done' as const, input: oldInput, result: '已提交', presentationMeta: exec11 }
  const newCall = { callId: 'new-call', toolName: 'subagent', status: 'done' as const, input: newInput, result: '已提交', presentationMeta: exec11 }
  const summaries: TimelineToolCallSummary[] = [
    { callId: 'old-call', toolName: 'subagent', index: 0, status: 'done', input: oldInput, presentationMeta: exec11 },
    { callId: 'new-call', toolName: 'subagent', index: 1, status: 'done', input: newInput, presentationMeta: exec11 },
  ]
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, child], runsByConversation: { 1: [oldRun] }, timelineToolCalls: [summaries[0]!], locale: 'en' })
  await h.withMounted(e(SubagentToolView, { ...oldCall, conversationId: 1 }), (ui) => {
    assert.deepEqual([...h.log.activeToolCallIds], ['old-call'])
    h.setConversations([parent, { ...child, status: 'working', parentToolCallId: 'new-call' }])
    h.setTimelineToolCalls(summaries)
    ui.rerender(e(React.Fragment, null, e(SubagentToolView, { ...oldCall, conversationId: 1 }), e(SubagentToolView, { ...newCall, conversationId: 1 })))
    assert.deepEqual([...h.log.activeToolCallIds], ['new-call'])
    const rows = ui.container.querySelectorAll('button.helmx-timeline-row-body')
    assert.ok(rows.length === 2 && /Resumed below/.test(rows[0]!.textContent ?? '') && !/Resumed below/.test(rows[1]!.textContent ?? ''))
    ui.rerender(e(SubagentToolView, { ...newCall, conversationId: 1 }))
    assert.deepEqual([...h.log.activeToolCallIds], ['new-call'])
    h.setConversations([parent, { ...child, status: 'idle', parentToolCallId: 'new-call' }])
    assert.deepEqual([...h.log.activeToolCallIds], [])
  })

  const h2 = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, { ...child, parentToolCallId: 'new-call' }], runsByConversation: { 1: [] }, timelineToolCalls: summaries, locale: 'en' })
  let subagentNotifies = 0
  let renderCount = 0
  const unsub = h2.timelineToolCallsStore.subscribe('subagent', () => { subagentNotifies++ })
  const Tracked = React.memo(function Tracked(props: Record<string, unknown>) { renderCount++; return e(SubagentToolView, props) })
  try {
    await h2.withMounted(e(React.Fragment, null, e(Tracked, { ...oldCall, conversationId: 1 }), e(Tracked, { ...newCall, conversationId: 1 })), () => {
      const afterMount = renderCount
      h2.setTimelineToolCalls([
        ...summaries,
        { callId: 'bash-1', toolName: 'bash', index: 2, status: 'running', input: { command: 'ls' } },
        { callId: 'read-1', toolName: 'read', index: 3, status: 'done', input: { path: 'README.md' } },
      ])
      assert.deepEqual([subagentNotifies, renderCount], [0, afterMount])
    })
  } finally { unsub() }
})
