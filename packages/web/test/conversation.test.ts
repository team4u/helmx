/**
 * timeline-model、fork/withdraw/RPC 契约、ancestry、archive/bulk-delete 纯函数与轻量 fetch 单测。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { createTimelineToolCallsStore } from '@helmx/plugin-client'
import { assetsApi, conversationsApi, coreRpc, ApiClientError } from '../src/lib/api.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { collectSubtreeIds } from '../src/conversation/ancestry-model.js'
import { archiveBatchNotice, patchConversationArchived, patchConversationsArchivedDetailed } from '../src/shell/archive-ops.js'
import { bulkDeleteConversations, bulkDeleteNotice } from '../src/shell/bulk-delete-ops.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import {
  buildTimelineItems,
  collectToolCallsByName,
  detectArtifactRef,
  filterRewoundEntries,
  findToolView,
  isFoldableStep,
  lastEditableHumanInput,
  lastHumanTextOf,
  matchTimelineRenderer,
  parseHelmxInputData,
  toolSummaryText,
  type ToolTrace,
} from '../src/conversation/timeline-model.js'
import { formatBytes, formatDurationMs } from '../src/lib/format.js'
import { jsonOk, stubFetch, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'

const enT = createWebTranslator('en')

const entry = (id: string, kind: string, extra: { data?: unknown; model?: unknown[] } = {}): ConversationEntry => ({
  id,
  kind,
  ...(extra.data !== undefined ? { data: extra.data } : {}),
  ...(extra.model !== undefined ? { model: extra.model } : {}),
})
const assistantEntry = (id: string, blocks: unknown[]): ConversationEntry =>
  entry(id, 'pi.assistant', { model: [{ role: 'assistant', content: blocks }] })
const toolCallBlock = (callId: string, name: string, input: Record<string, unknown>) => ({
  type: 'toolCall',
  id: callId,
  name,
  arguments: input,
})
const toolResultEntry = (
  id: string,
  callId: string,
  toolName: string,
  opts: { isError?: boolean; text?: string; durationMs?: number; details?: unknown } = {},
): ConversationEntry =>
  entry(id, 'pi.tool-result', {
    model: [
      {
        role: 'toolResult',
        toolCallId: callId,
        toolName,
        content: opts.text !== undefined ? [{ type: 'text', text: opts.text }] : [],
        isError: opts.isError === true,
        ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
        ...(opts.details !== undefined ? { details: opts.details } : {}),
      },
    ],
  })

function collectToolTraces(items: ReturnType<typeof buildTimelineItems>): ToolTrace[] {
  const traces: ToolTrace[] = []
  for (const item of items) {
    if (item.kind !== 'assistant') continue
    for (const seg of item.segments) {
      if (seg.kind === 'tool') traces.push(seg.tool)
      else if (seg.kind === 'step-group') {
        for (const step of seg.steps) if (step.kind === 'tool') traces.push(step.tool)
      }
    }
  }
  return traces
}

function stubFetchOnce(t: { onTestFinished: (fn: () => void) => void }, reply: () => object) {
  const captured: Array<{ path: string; body: unknown }> = []
  const restore = stubFetch(async (input, init) => {
    captured.push({
      path: String(input),
      body: init?.body !== undefined ? (JSON.parse(String(init.body)) as unknown) : undefined,
    })
    return jsonOk(reply(), 201)
  })
  t.onTestFinished(restore)
  return captured
}

// ---------------------------------------------------------------------------

test('helmx.input 归一化：以 helmx.input 为准，跳过紧随的重复 pi.user', () => {
  const items = buildTimelineItems([
    entry(
      '1',
      'helmx.input',
      { data: {
        id: 'sub-1',
        text: '帮我修复构建',
        origin: 'human',
        attachments: [{ id: 'a1', name: 'err.png', mimeType: 'image/png', size: 120 }],
      } },
    ),
    entry('2', 'pi.user', { model: [{ role: 'user', content: '帮我修复构建' }] }),
    assistantEntry('3', [{ type: 'text', text: '好的' }]),
  ])
  const humans = items.filter((i) => i.kind === 'human')
  assert.equal(humans.length, 1)
  assert.equal(humans[0]!.entryId, '1')
  assert.equal(humans[0]!.text, '帮我修复构建')
  assert.equal(humans[0]!.origin, 'human')
  assert.deepEqual(humans[0]!.attachments?.map((a) => a.name), ['err.png'])
  assert.equal(humans[0]!.fallback, false)
})

test('裸 pi.user（无前置 helmx.input）兜底展示；agent/trigger origin 标记保留', () => {
  const items = buildTimelineItems([
    entry('1', 'pi.user', { model: [{ role: 'user', content: '历史遗留输入' }] }),
    entry('2', 'helmx.input', { data: { text: '来自 Worker 的汇报', origin: 'agent', meta: { renderer: 'noop' } } }),
  ])
  const humans = items.filter((i) => i.kind === 'human')
  assert.equal(humans.length, 2)
  assert.equal(humans[0]!.fallback, true)
  assert.equal(humans[0]!.text, '历史遗留输入')
  assert.equal(humans[1]!.origin, 'agent')
  assert.deepEqual(humans[1]!.meta, { renderer: 'noop' })
})

test('parseHelmxInputData：非法形状返回 undefined，不伪造', () => {
  assert.equal(parseHelmxInputData(undefined), undefined)
  assert.equal(parseHelmxInputData('text'), undefined)
  assert.equal(parseHelmxInputData({ text: 42 }), undefined)
  const ok = parseHelmxInputData({
    text: 'x',
    origin: 'trigger',
    attachments: [null, { id: 'b', name: 'n', mimeType: 'a/b', size: 1 }],
  })
  assert.equal(ok?.origin, 'trigger')
  assert.equal(ok?.attachments?.length, 1)
})

test('toolCall + toolResult 按 callId 配对：状态、isError、耗时、startedAt 与结果文本合并', () => {
  const items = buildTimelineItems([
    {
      id: '1',
      kind: 'pi.assistant',
      createdAt: 1_700_000_000_500,
      model: [{
        role: 'assistant',
        content: [
          { type: 'text', text: '先看文件' },
          toolCallBlock('c1', 'read', { file_path: '/a/b.ts' }),
          toolCallBlock('c2', 'bash', { command: 'pnpm test' }),
        ],
      }],
    },
    toolResultEntry('2', 'c1', 'read', { text: '文件内容', durationMs: 120 }),
    toolResultEntry('3', 'c2', 'bash', { isError: true, text: '退出码 1' }),
  ])
  const traces = collectToolTraces(items)
  assert.equal(traces.length, 2)
  assert.equal(traces[0]!.toolName, 'read')
  assert.equal(traces[0]!.status, 'done')
  assert.equal(traces[0]!.isError, false)
  assert.equal(traces[0]!.resultText, '文件内容')
  assert.equal(traces[0]!.durationMs, 120)
  assert.equal(traces[0]!.startedAt, 1_700_000_000_500)
  assert.equal(traces[0]!.presentationMeta, undefined)
  assert.equal(traces[1]!.toolName, 'bash')
  assert.equal(traces[1]!.status, 'error')
  assert.equal(traces[1]!.isError, true)
  const turn = items.find((i) => i.kind === 'assistant')!
  assert.ok(turn.kind === 'assistant' && turn.segments.some((s) => s.kind === 'text' && s.text === '先看文件'))
})

test('toolResult 消息的 details 映射为 presentationMeta；非对象值不采纳', () => {
  const editMeta = {
    path: '/abs/a.ts',
    nodeId: 'local',
    replaced: true,
    diff: {
      rows: [{ kind: 'add' as const, newLine: 2, text: 'x' }],
      addedLines: 1,
      removedLines: 0,
      firstChangedLine: 2,
      truncated: false,
    },
  }
  const traces = collectToolTraces(
    buildTimelineItems([
      assistantEntry('1', [toolCallBlock('c1', 'edit', { path: 'a.ts' })]),
      assistantEntry('2', [toolCallBlock('c2', 'bash', { command: 'ls' })]),
      assistantEntry('3', [toolCallBlock('c3', 'bash', { command: 'pwd' })]),
      toolResultEntry('4', 'c1', 'edit', { text: 'edit_ok', details: editMeta }),
      toolResultEntry('5', 'c2', 'bash', { text: 'ok', details: 'not-an-object' }),
      toolResultEntry('6', 'c3', 'bash', { text: 'ok', details: [{ array: true }] }),
    ]),
  )
  assert.deepEqual(traces.map((t) => t.presentationMeta), [editMeta, undefined, undefined])
})

test('未配对的孤儿 toolResult 生成独立工具行', () => {
  const traces = collectToolTraces(buildTimelineItems([toolResultEntry('1', 'orphan', 'bash', { text: '孤儿结果' })]))
  assert.equal(traces.length, 1)
  assert.equal(traces[0]!.callId, 'orphan')
  assert.equal(traces[0]!.resultText, '孤儿结果')
})

test('连续常规步骤收拢为 step-group；出错工具保留在组内，tool.view / subagent 豁免折叠', () => {
  const items = buildTimelineItems([
    assistantEntry('1', [
      { type: 'thinking', thinking: '先想一下' },
      toolCallBlock('c1', 'read', { file_path: '/a' }),
      toolCallBlock('c2', 'bash', { command: 'ls' }),
      toolCallBlock('c3', 'bash', { command: 'boom' }),
      { type: 'text', text: '结论' },
    ]),
    toolResultEntry('2', 'c1', 'read', { text: 'ok' }),
    toolResultEntry('3', 'c2', 'bash', { text: 'ok' }),
    toolResultEntry('4', 'c3', 'bash', { isError: true, text: '失败' }),
  ])
  const turn = items.find((i) => i.kind === 'assistant')!
  assert.ok(turn.kind === 'assistant')
  const groups = turn.segments.filter((s) => s.kind === 'step-group')
  assert.equal(groups.length, 1)
  const g = groups[0]!
  assert.ok(g.kind === 'step-group')
  assert.equal(g.stepCount, 4)
  assert.deepEqual(g.steps.map((s) => s.kind), ['thinking', 'tool', 'tool', 'tool'])
  assert.ok(g.steps[3]!.kind === 'tool' && g.steps[3]!.tool.callId === 'c3' && g.steps[3]!.tool.isError === true)
  assert.equal(turn.segments.filter((s) => s.kind === 'tool').length, 0)
  assert.ok(turn.segments.some((s) => s.kind === 'text' && s.text === '结论'))
})

test('isFoldableStep：tool.view 命中与内置 ask_user 均豁免折叠，声明 foldable: true 的 tool.view 可进 step-group', () => {
  const toolViews = [
    { pluginId: 'builtin:superagent', spec: { id: 'v', toolNames: ['dispatch_worker'] } },
    { pluginId: 'builtin:workflow', spec: { id: 'subagent', toolNames: ['subagent', 'SubagentWorkflow'] } },
    {
      pluginId: 'builtin:steps',
      spec: { id: 'steps-row', toolNames: ['update_steps'], replaceRow: true, foldable: true },
    },
  ]
  const items = buildTimelineItems(
    [
      assistantEntry('1', [
        toolCallBlock('c1', 'dispatch_worker', { prompt: '去干活' }),
        toolCallBlock('c2', 'subagent', { prompt: '子代理' }),
        toolCallBlock('c3', 'SubagentWorkflow', { script: 'wf' }),
        toolCallBlock('c4', 'read', { file_path: '/x' }),
        toolCallBlock('c4b', 'update_steps', { steps: [{ title: 'Step 1', status: 'in_progress' }] }),
        toolCallBlock('c5', 'ask_user', { questions: [{ id: 'q1', question: 'Deploy?' }] }),
      ]),
      toolResultEntry('2', 'c1', 'dispatch_worker', { text: '{"workerConversationId":9}' }),
      toolResultEntry('3', 'c2', 'subagent', { text: 'ok' }),
      toolResultEntry('4', 'c3', 'SubagentWorkflow', { text: 'ok' }),
      toolResultEntry('5', 'c4', 'read', { text: 'ok' }),
      toolResultEntry('5b', 'c4b', 'update_steps', { text: 'Updated' }),
      toolResultEntry('6', 'c5', 'ask_user', { text: 'User answers:\n- q1 (Deploy?): yes' }),
    ],
    { toolViews },
  )
  const traces = collectToolTraces(items)
  assert.equal(traces.length, 6)
  assert.equal(traces[0]!.toolView?.pluginId, 'builtin:superagent')
  assert.equal(traces[1]!.toolView?.pluginId, 'builtin:workflow')
  assert.equal(traces[4]!.toolView?.pluginId, 'builtin:steps')
  assert.deepEqual(
    traces.map((t) => isFoldableStep({ kind: 'tool', tool: t })),
    [false, false, false, true, true, false],
  )

  const plainTraces = collectToolTraces(buildTimelineItems(
    [assistantEntry('1', [toolCallBlock('cx', 'subagent', { prompt: 'p' })])],
    {},
  ))
  assert.equal(plainTraces[0]!.toolView, undefined)
  assert.equal(isFoldableStep({ kind: 'tool', tool: plainTraces[0]! }), true)

  const turn = items.find((i) => i.kind === 'assistant')!
  assert.ok(turn.kind === 'assistant')
  assert.deepEqual(
    turn.segments.filter((s) => s.kind === 'tool').map((s) => (s.kind === 'tool' ? s.tool.callId : '')),
    ['c1', 'c2', 'c3', 'c5'],
  )
  const group = turn.segments.find((s) => s.kind === 'step-group')
  assert.ok(group?.kind === 'step-group')
  assert.deepEqual(group.steps.map((s) => (s.kind === 'tool' ? s.tool.callId : undefined)), ['c4', 'c4b'])
})

test('findToolView / matchTimelineRenderer 匹配判定', () => {
  const views = [{ pluginId: 'p1', spec: { id: 'tv', toolNames: ['dispatch_worker'] } }]
  assert.equal(findToolView('dispatch_worker', views)?.pluginId, 'p1')
  assert.equal(findToolView('read', views), undefined)

  const renderers = [{ pluginId: 'p2', spec: { id: 'r', matchMeta: { renderer: 'superagent:worker-report' } } }]
  assert.equal(
    matchTimelineRenderer(
      entry('1', 'helmx.input', { data: { meta: { renderer: 'superagent:worker-report' } } }),
      renderers,
    )?.pluginId,
    'p2',
  )
  assert.equal(
    matchTimelineRenderer(
      entry('2', 'helmx.input', { data: { renderer: 'superagent:worker-report' } }),
      renderers,
    )?.pluginId,
    'p2',
  )
  assert.equal(matchTimelineRenderer(entry('3', 'helmx.input', { data: { text: '普通' } }), renderers), undefined)

  const kindRenderers = [{ pluginId: 'p3', spec: { id: 'k', kinds: ['helmx.input'], matchMeta: { renderer: 'x' } } }]
  assert.equal(
    matchTimelineRenderer(entry('4', 'helmx.input', { data: { meta: { renderer: 'x' } } }), kindRenderers)?.pluginId,
    'p3',
  )
  assert.equal(
    matchTimelineRenderer(entry('5', 'pi.user', { data: { meta: { renderer: 'x' } } }), kindRenderers),
    undefined,
  )
})

test('timeline.renderer 命中的 entry 渲染为插件卡片（豁免折叠）', () => {
  const renderers = [{ pluginId: 'p2', spec: { id: 'r', matchMeta: { renderer: 'superagent:worker-report' } } }]
  const items = buildTimelineItems(
    [entry(
      '1',
      'helmx.input',
      { data: {
        text: 'Worker 12 已完成',
        origin: 'agent',
        meta: { renderer: 'superagent:worker-report', workerId: 12 },
      } },
    )],
    { timelineRenderers: renderers },
  )
  assert.equal(items.length, 1)
  assert.ok(items[0]!.kind === 'plugin-card' && items[0]!.renderer.pluginId === 'p2' && items[0]!.entryId === '1')
})

test('pi.reset / pi.compaction 转换为分割线；reset 携带 handoff', () => {
  const items = buildTimelineItems([
    assistantEntry('1', [{ type: 'text', text: '旧上下文' }]),
    entry('2', 'pi.reset', { data: { handoff: 'Handoff summary文本' } }),
    entry('3', 'pi.compaction', { model: [{ role: 'user', content: 'Compaction summary' }] }),
  ])
  const dividers = items.filter((i) => i.kind === 'divider')
  assert.equal(dividers.length, 2)
  assert.equal(dividers[0]!.divider, 'reset')
  assert.equal(dividers[0]!.handoff, 'Handoff summary文本')
  assert.equal(dividers[1]!.divider, 'compaction')
  assert.equal(dividers[1]!.summary, 'Compaction summary')
  assert.equal(items[0]!.kind, 'assistant')
})

test('live 合并：running 工具追加、流式文本并入进行中回合', () => {
  const live: ConversationLive = {
    conversationId: 1,
    text: '正在分析',
    tools: [
      { callId: 'c1', toolName: 'bash', input: { command: 'pnpm build' }, status: 'running' },
      { callId: 'c0', toolName: 'read', status: 'done' },
    ],
    updatedAt: 123,
  }
  const items = buildTimelineItems(
    [
      assistantEntry('1', [toolCallBlock('c0', 'read', { file_path: '/a' }), { type: 'text', text: '第一段' }]),
      toolResultEntry('2', 'c0', 'read', { text: 'ok' }),
    ],
    { live },
  )
  const turn = items.find((i) => i.kind === 'assistant')
  assert.ok(turn?.kind === 'assistant' && turn.live === true)
  const traces = collectToolTraces(items)
  assert.deepEqual(traces.map((t) => [t.toolName, t.status]), [['read', 'done'], ['bash', 'running']])
  assert.ok(turn.segments.some((s) => s.kind === 'text' && s.text.includes('正在分析')))
})

test('工具摘要与产物引用检测', () => {
  assert.equal(toolSummaryText('bash', { command: 'pnpm test --filter @helmx/web' }), 'pnpm test --filter @helmx/web')
  const long = 'x'.repeat(80)
  assert.equal(toolSummaryText('bash', { command: long }), long)
  assert.equal(toolSummaryText('bash', { command: 'a\nb' }), 'a')
  assert.equal(toolSummaryText('read', { file_path: '/root/code/helm/x.ts' }), '/root/code/helm/x.ts')
  assert.equal(
    detectArtifactRef('[Artifact] id=2f8c1a4b-1111 path=artifacts/1/x.txt（调用工具 read_artifact 获取全文）'),
    '2f8c1a4b-1111',
  )
  assert.equal(detectArtifactRef('输出含 art_abc123 引用'), 'art_abc123')
  assert.equal(detectArtifactRef('普通输出'), undefined)
  assert.equal(detectArtifactRef(undefined), undefined)
})

test('多回合连续文本合并与空 thinking 跳过', () => {
  const items = buildTimelineItems([
    assistantEntry('1', [{ type: 'thinking', thinking: '' }, { type: 'text', text: '第一' }]),
    assistantEntry('2', [{ type: 'text', text: '第二' }, { type: 'thinking', thinking: '继续' }]),
  ])
  const turns = items.filter((i) => i.kind === 'assistant')
  assert.equal(turns.length, 1)
  const texts = turns[0]!.segments.filter((s) => s.kind === 'text')
  assert.deepEqual(texts.map((s) => (s.kind === 'text' ? s.text : '')), ['第一第二'])
})

test('工具轨迹保持执行时序，不能被折叠缓冲移到最终回复之后', () => {
  const items = buildTimelineItems([
    assistantEntry('1', [toolCallBlock('call-1', 'bash', { command: 'pwd' })]),
    toolResultEntry('2', 'call-1', 'bash', { text: '/tmp' }),
    assistantEntry('3', [{ type: 'text', text: '完成' }]),
  ])
  const turn = items[0]
  assert.ok(turn?.kind === 'assistant')
  assert.deepEqual(turn.segments.map((s) => s.kind), ['step-group', 'text'])
  assert.ok(turn.segments[0]!.kind === 'step-group' && turn.segments[0]!.steps[0]!.kind === 'tool' &&
    turn.segments[0]!.steps[0]!.tool.callId === 'call-1')
})

test('流式文本已落库而 live 尚未清理时，不重复显示同一段回复', () => {
  const items = buildTimelineItems([assistantEntry('1', [{ type: 'text', text: '这是一条完整回复' }])], {
    live: { conversationId: 1, text: '这是一条完整回复', tools: [], updatedAt: 5 },
  })
  const turn = items[0]
  assert.ok(turn?.kind === 'assistant')
  assert.deepEqual(
    turn.segments.filter((s) => s.kind === 'text').map((s) => (s.kind === 'text' ? s.text : '')),
    ['这是一条完整回复'],
  )
})

test('step-group 在产出正文前保持 active=true 默认展开，产出正文或回合结束后自动收起', () => {
  const firstGroup = (items: ReturnType<typeof buildTimelineItems>) => {
    const turn = items[0]
    assert.ok(turn?.kind === 'assistant')
    const g = turn.segments[0]
    assert.ok(g?.kind === 'step-group')
    return { turn, g }
  }
  const thinking = firstGroup(buildTimelineItems(
    [],
    { live: { conversationId: 1, text: '', thinking: '正在推理目录结构…', tools: [], updatedAt: 1 } },
  ))
  assert.equal(thinking.turn.live, true)
  assert.equal(thinking.g.active, true)
  assert.equal(thinking.g.steps.length, 1)

  const baseEntries = [
    assistantEntry('1', [{ type: 'thinking', thinking: '先列出目录' }, toolCallBlock('c1', 'bash', { command: 'ls -la' })]),
    toolResultEntry('2', 'c1', 'bash', { text: 'total 0' }),
  ]
  assert.equal(firstGroup(buildTimelineItems(baseEntries, { working: true })).g.active, true)
  assert.equal(
    firstGroup(buildTimelineItems(
      baseEntries,
      { live: { conversationId: 1, text: '当前目录如下：', tools: [], updatedAt: 2 }, working: true },
    )).g.active,
    false,
  )
  assert.equal(
    firstGroup(buildTimelineItems([assistantEntry('1', [{ type: 'thinking', thinking: '仅思考' }])])).g.active,
    false,
  )
})

test('live 回合中思考后派发 tool.view 卡片（swarm/subagent）：思考组不再是活动边，立即折叠', () => {
  const toolViews = [{
    pluginId: 'builtin:swarm',
    spec: { id: 'swarm-tool-trace', toolNames: ['swarm_dispatch_worker'] },
  }]
  const items = buildTimelineItems(
    [assistantEntry(
      '1',
      [
        { type: 'thinking', thinking: '规划分派三个 worker' },
        toolCallBlock('c1', 'swarm_dispatch_worker', { name: 'impl', prompt: 'p' }),
      ],
    )],
    { toolViews, working: true },
  )
  const turn = items[0]!
  assert.ok(turn.kind === 'assistant')
  assert.deepEqual(turn.segments.map((s) => s.kind), ['step-group', 'tool'])
  assert.ok(turn.segments[1]!.kind === 'tool' && turn.segments[1]!.tool.status === 'running' &&
    turn.segments[1]!.tool.toolView?.pluginId === 'builtin:swarm')
  assert.ok(turn.segments[0]!.kind === 'step-group' && turn.segments[0]!.active === false &&
    turn.segments[0]!.steps[0]!.kind === 'thinking' && turn.segments[0]!.steps[0]!.thinking.active === false)

  const plainTurn = buildTimelineItems(
    [assistantEntry('1', [{ type: 'thinking', thinking: '先看目录' }, toolCallBlock('c1', 'bash', { command: 'ls' })])],
    { working: true },
  )[0]!
  assert.ok(plainTurn.kind === 'assistant' && plainTurn.segments[0]!.kind === 'step-group' &&
    plainTurn.segments[0]!.active === true)
  assert.equal(
    plainTurn.segments[0]!.steps[0]!.kind === 'thinking' ? plainTurn.segments[0]!.steps[0]!.thinking.active : undefined,
    false,
  )

  const nextTurn = buildTimelineItems(
    [
      assistantEntry(
        '1',
        [
          { type: 'thinking', thinking: '规划分派' },
          toolCallBlock('c1', 'swarm_dispatch_worker', { name: 'impl', prompt: 'p' }),
        ],
      ),
      toolResultEntry('2', 'c1', 'swarm_dispatch_worker', { text: '{"ok":true}' }),
    ],
    { toolViews, live: { conversationId: 1, text: '', thinking: '汇总 worker 结果…', tools: [], updatedAt: 3 } },
  )[0]!
  assert.ok(nextTurn.kind === 'assistant')
  const groups = nextTurn.segments.filter((s) => s.kind === 'step-group')
  assert.equal(groups.length, 2)
  assert.ok(groups[0]!.kind === 'step-group' && groups[0]!.active === false)
  assert.ok(groups[1]!.kind === 'step-group' && groups[1]!.active === true &&
    groups[1]!.steps.some((s) => s.kind === 'thinking' && s.thinking.active === true))
})

test('思考活动不变量：仅 live generation 尾块思考为「思考中」，其余一律折叠', () => {
  type GenBlock =
    { type: 'thinking'; thinking: string } | { type: 'text'; text: string } | { type: 'toolCall'; name: string; arguments?: unknown }
  const genLive = (content: GenBlock[], extra: Partial<ConversationLive> = {}): ConversationLive => ({
    conversationId: 1,
    text: '',
    tools: [],
    updatedAt: 1,
    generation: { taskId: 7, attempt: 1, message: { content } },
    ...extra,
  })
  const firstGroup = (items: ReturnType<typeof buildTimelineItems>) => {
    const t = items[0]!
    assert.ok(t.kind === 'assistant')
    const g = t.segments[0]!
    assert.ok(g.kind === 'step-group')
    return { t, g }
  }

  const two = firstGroup(buildTimelineItems(
    [],
    { live: genLive([{ type: 'thinking', thinking: '第一段推理已经结束' }, { type: 'thinking', thinking: '第二段推理正在增长' }]) },
  ))
  assert.deepEqual(two.g.steps.map((s) => (s.kind === 'thinking' ? s.thinking.active : null)), [false, true])
  assert.equal(two.g.active, true)

  const arg = firstGroup(buildTimelineItems(
    [],
    { live: genLive([
      { type: 'thinking', thinking: '规划完毕，开始写参数' },
      { type: 'toolCall', name: 'write', arguments: { file_path: '/x' } },
    ]) },
  ))
  assert.equal(arg.t.segments.length, 1)
  assert.equal(arg.g.steps[0]!.kind === 'thinking' && arg.g.steps[0]!.thinking.active, false)
  assert.equal(arg.g.active, true)

  const persisted = firstGroup(
    buildTimelineItems(
      [assistantEntry(
        '1',
        [
          { type: 'thinking', thinking: '第一段落库' },
          { type: 'thinking', thinking: '第二段落库' },
          toolCallBlock('c1', 'bash', { command: 'ls' }),
        ],
      )],
      { working: true },
    ),
  )
  assert.equal(
    persisted.g.steps.filter((s) => s.kind === 'thinking').every((s) => s.kind === 'thinking' && !s.thinking.active),
    true,
  )
  assert.equal(persisted.g.active, true)

  const overlap = firstGroup(buildTimelineItems(
    [assistantEntry('1', [{ type: 'thinking', thinking: '完全一致的思考' }])],
    { live: genLive([{ type: 'thinking', thinking: '完全一致的思考' }]) },
  ))
  assert.equal(overlap.g.steps.length, 1)
  assert.equal(overlap.g.steps[0]!.kind === 'thinking' && overlap.g.steps[0]!.thinking.active, false)

  const textT = firstGroup(buildTimelineItems(
    [],
    { live: genLive([{ type: 'thinking', thinking: '想完了' }, { type: 'text', text: '正在输出' }], { text: '正在输出' }) },
  ))
  assert.equal(textT.g.steps[0]!.kind === 'thinking' && textT.g.steps[0]!.thinking.active, false)
  assert.equal(textT.g.active, false)
  assert.ok(textT.t.segments.some((s) => s.kind === 'text' && s.text === '正在输出'))

  const settled = firstGroup(buildTimelineItems(
    [],
    { working: false, live: genLive([{ type: 'thinking', thinking: '残留快照' }]) },
  ))
  assert.equal(settled.g.steps[0]!.kind === 'thinking' && settled.g.steps[0]!.thinking.active, false)
  assert.equal(settled.g.active, false)
})

test('多轮工具执行期间 turn.key 恒定不变，且 running 工具保留在同一 step-group 内不跳出', () => {
  const userMsg = entry('10', 'helmx.input', { data: { text: '检查目录与配置', origin: 'human' } })
  const t1 = buildTimelineItems([userMsg], {
    live: {
      conversationId: 1,
      text: '',
      thinking: '先看目录',
      tools: [{ callId: 'c1', toolName: 'bash', input: { command: 'ls' }, status: 'running' }],
      updatedAt: 1,
    },
    working: true,
  }).find((i) => i.kind === 'assistant')!
  assert.ok(t1.kind === 'assistant' && t1.segments.length === 1 && t1.segments[0]!.kind === 'step-group')

  const t2 = buildTimelineItems(
    [
      userMsg,
      assistantEntry('11', [{ type: 'thinking', thinking: '先看目录' }, toolCallBlock('c1', 'bash', { command: 'ls' })]),
      toolResultEntry('12', 'c1', 'bash', { text: 'package.json' }),
      assistantEntry(
        '13',
        [{ type: 'thinking', thinking: '再读配置' }, toolCallBlock('c2', 'read', { path: 'package.json' })],
      ),
    ],
    { working: true },
  ).find((i) => i.kind === 'assistant')!
  assert.ok(t2.kind === 'assistant' && t2.key === t1.key && t2.segments.length === 1)
  assert.ok(t2.segments[0]!.kind === 'step-group' && t2.segments[0]!.active === true &&
    t2.segments[0]!.steps.length === 4)
})

test('单条工具从执行到完成再追加第二条时，保留同一分组与工具标识', () => {
  const userMsg = entry('1', 'helmx.input', { data: { text: '检查目录', origin: 'human' } })
  const call = assistantEntry('2', [toolCallBlock('c1', 'bash', { command: 'ls' })])
  const res = toolResultEntry('3', 'c1', 'bash', { text: 'package.json' })
  const groups = [
    buildTimelineItems([userMsg, call], { working: true }),
    buildTimelineItems([userMsg, call, res], { working: true }),
    buildTimelineItems(
      [userMsg, call, res, assistantEntry('4', [toolCallBlock('c2', 'read', { path: 'package.json' })])],
      { working: true },
    ),
  ].map((items) => {
    const turn = items.find((item) => item.kind === 'assistant')
    assert.ok(turn?.kind === 'assistant' && turn.segments[0]?.kind === 'step-group' && turn.segments[0].active === true)
    return turn.segments[0]
  })
  assert.equal(groups[0]!.key, groups[1]!.key)
  assert.equal(groups[0]!.key, groups[2]!.key)
  assert.equal(groups[2]!.steps.length, 2)
  const tools = groups.map((g) => {
    assert.ok(g.steps[0]?.kind === 'tool')
    return g.steps[0].tool
  })
  assert.equal(tools[0]!.key, tools[1]!.key)
  assert.equal(tools[0]!.key, tools[2]!.key)
  assert.deepEqual(tools.map((t) => t.status), ['running', 'done', 'done'])
})

test('流式正文更新、落库和结束回合时保留同一正文标识', () => {
  const userMsg = entry('1', 'helmx.input', { data: { text: '给我结果', origin: 'human' } })
  const streamed = (text: string, updatedAt: number) =>
    buildTimelineItems([userMsg], { working: true, live: { conversationId: 1, text, tools: [], updatedAt } })
  const committed = [userMsg, assistantEntry('2', [{ type: 'text', text: '检查完成' }])]
  const turns = [
    streamed('检查', 1),
    streamed('检查完成', 2),
    buildTimelineItems(committed, { working: true }),
    buildTimelineItems(committed),
  ].map((items) => {
    const t = items.find((i) => i.kind === 'assistant')
    assert.ok(t?.kind === 'assistant')
    return t
  })
  assert.equal(new Set(turns.map((t) => t.key)).size, 1)
  assert.equal(new Set(turns.map((t) => t.segments[0]!.key)).size, 1)
  assert.deepEqual(
    turns.map((t) => (t.segments[0]!.kind === 'text' ? t.segments[0]!.text : '')),
    ['检查', '检查完成', '检查完成', '检查完成'],
  )
})

test('lastHumanTextOf 与格式化工具', () => {
  const items = buildTimelineItems([
    entry('1', 'helmx.input', { data: { text: '第一条', origin: 'human' } }),
    entry('2', 'helmx.input', { data: { text: '第二条', origin: 'human' } }),
  ])
  assert.equal(lastHumanTextOf(items), '第二条')
  assert.equal(lastHumanTextOf([]), undefined)

  assert.deepEqual([512, 2048, 5 * 1024 * 1024].map((b) => formatBytes(b)), ['512 B', '2.0 KiB', '5.0 MiB'])
  const durCases: Array<[number | undefined, string]> = [
    [50, '50ms'], [1500, '1.5s'], [125_000, '2m5s'], [undefined, ''], [59_600, '59.6s'], [59_949, '59.9s'],
    [59_950, '1m0s'], [60_000, '1m0s'], [119_600, '2m0s'], [3_599_600, '1h0m'], [3_600_000, '1h0m'],
    [7_323_000, '2h2m'], [36_000_000, '10h0m'], [-1, ''], [Number.NaN, ''],
  ]
  for (const [ms, expected] of durCases) assert.equal(formatDurationMs(ms), expected)
})

test('fork 将字符串 entryId 转换为正整数请求体，不再发送数字字符串', async (t) => {
  const captured = stubFetchOnce(
    t,
    () => makeConversation(42, { title: '分叉', model: 'zhipu/glm-4.6', completionSeq: 1 }),
  )
  await conversationsApi.fork(7, '3')
  assert.equal(captured[0]!.path, '/api/conversations/7/fork')
  assert.deepEqual(captured[0]!.body, { entryId: 3 })
  assert.equal(typeof (captured[0]!.body as { entryId: number }).entryId, 'number')

  await conversationsApi.fork(7, 5, '自定义标题')
  assert.deepEqual(captured[1]!.body, { entryId: 5, title: '自定义标题' })
  await conversationsApi.fork(7, 5, '  ')
  assert.deepEqual(captured[2]!.body, { entryId: 5 })
  await conversationsApi.fork(7)
  assert.equal(captured[3]!.body, undefined)
  await conversationsApi.fork(7, undefined, '无锚点分叉')
  assert.deepEqual(captured[4]!.body, { title: '无锚点分叉' })
})

test('fork 对非法 entryId 显式抛错，不发出请求', async (t) => {
  const captured = stubFetchOnce(t, () => ({ ok: true }))
  for (const bad of [
    'abc',
    '0',
    '-3',
    '',
    Number.NaN,
    '3oops',
    '1.5',
    '1e2',
    ' 3',
    '3 ',
    String(Number.MAX_SAFE_INTEGER + 1),
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    await assert.rejects(async () => conversationsApi.fork(7, bad as string), (err: unknown) => {
      assert.ok(err instanceof ApiClientError && err.code === 'validation_error' && err.status === 400)
      return true
    })
  }
  assert.equal(captured.length, 0)
})

test('filterRewoundEntries：闭区间 [from, through] 内条目被移除，同批先落的新 input（through < id < marker）保留', () => {
  const entries: ConversationEntry[] = [
    entry('1', 'helmx.input', { data: { text: '最早的问题', origin: 'human' } }),
    entry('2', 'helmx.input', { data: { text: '被覆盖的问题', origin: 'human' } }),
    assistantEntry('3', [{ type: 'text', text: '被覆盖的回答' }]),
    toolResultEntry('4', 'c1', 'bash', { text: '被覆盖的工具结果' }),
    entry('5', 'helmx.input', { data: { text: '改写后的新问题', origin: 'human' } }),
    entry(
      '6',
      'helmx.rewind',
      { data: {
        fromEntryId: 2,
        throughEntryId: 4,
        omittedEntryIds: [2, 3, 4],
        omittedInputIds: ['in-2'],
        createdAt: 123,
      } },
    ),
    assistantEntry('7', [{ type: 'text', text: '新回答' }]),
  ]
  assert.deepEqual(filterRewoundEntries(entries).map((e) => e.id), ['1', '5', '7'])
})

test('filterRewoundEntries：无效区间不误伤，多次连续 rewind 叠加生效', () => {
  const entries: ConversationEntry[] = [
    entry('1', 'helmx.input', { data: { text: 'A', origin: 'human' } }),
    entry('2', 'helmx.input', { data: { text: 'B', origin: 'human' } }),
    assistantEntry('3', [{ type: 'text', text: '答B' }]),
    entry(
      '4',
      'helmx.rewind',
      { data: { fromEntryId: 2, throughEntryId: 3, omittedEntryIds: [2, 3], omittedInputIds: [], createdAt: 1 } },
    ),
    entry('5', 'helmx.input', { data: { text: 'C', origin: 'human' } }),
    assistantEntry('6', [{ type: 'text', text: '答C' }]),
    entry('7', 'helmx.rewind', {}),
    entry('8', 'helmx.rewind', { data: { fromEntryId: 2, throughEntryId: 99 } }),
    entry(
      '9',
      'helmx.rewind',
      { data: { fromEntryId: 5, throughEntryId: 8, omittedEntryIds: [5, 6, 7, 8], omittedInputIds: [], createdAt: 2 } },
    ),
    entry('10', 'helmx.input', { data: { text: '最终问题', origin: 'human' } }),
  ]
  assert.deepEqual(filterRewoundEntries(entries).map((e) => e.id), ['1', '10'])
})

test('buildTimelineItems：rewind 后被覆盖的提问/工具/回答不再渲染，同批新 input 保留', () => {
  const items = buildTimelineItems([
    entry('1', 'helmx.input', { data: { text: '最早的问题', origin: 'human' } }),
    entry('2', 'helmx.input', { data: { text: '被覆盖的问题', origin: 'human' } }),
    assistantEntry('3', [{ type: 'text', text: '被覆盖的回答' }]),
    toolResultEntry('4', 'c1', 'bash', { text: '被覆盖的工具结果' }),
    entry('5', 'helmx.input', { data: { text: '改写后的新问题', origin: 'human' } }),
    entry(
      '6',
      'helmx.rewind',
      { data: { fromEntryId: 2, throughEntryId: 4, omittedEntryIds: [2, 3, 4], omittedInputIds: [], createdAt: 1 } },
    ),
    assistantEntry('7', [{ type: 'text', text: '新回答' }]),
  ])
  assert.deepEqual(items.filter((i) => i.kind === 'human').map((h) => h.text), ['最早的问题', '改写后的新问题'])
  assert.equal(items.filter((i) => i.kind === 'assistant').length, 1)
  assert.equal(collectToolTraces(items).length, 0)
})

test('lastEditableHumanInput：仅返回 origin=human 的可编辑输入，跳过 agent/trigger；含附件与 reset 边界', () => {
  const entries: ConversationEntry[] = [
    entry('1', 'helmx.input', { data: { text: '第一条', origin: 'human' } }),
    entry(
      '2',
      'helmx.input',
      { data: {
        text: '第二条',
        origin: 'human',
        attachments: [{ id: 'a1', name: '图.png', mimeType: 'image/png', size: 10 }],
      } },
    ),
    assistantEntry('3', [{ type: 'text', text: '回答' }]),
    entry(
      '4',
      'helmx.rewind',
      { data: { fromEntryId: 2, throughEntryId: 3, omittedEntryIds: [2, 3], omittedInputIds: [], createdAt: 1 } },
    ),
    entry('5', 'helmx.input', { data: { text: '第三条', origin: 'human' } }),
  ]
  const target = lastEditableHumanInput(entries)!
  assert.deepEqual([target.text, target.entryId, target.attachments], ['第三条', 5, undefined])
  assert.equal(lastEditableHumanInput(entries.filter((e) => e.kind !== 'helmx.rewind'))?.text, '第三条')
  const withAtt = lastEditableHumanInput(entries.slice(0, 3))!
  assert.equal(withAtt.entryId, 2)
  assert.deepEqual(withAtt.attachments?.map((a) => a.name), ['图.png'])

  const agentLast = lastEditableHumanInput([
    entry('1', 'helmx.input', { data: { text: '人类提问', origin: 'human' } }),
    assistantEntry('2', [{ type: 'text', text: '回答' }]),
    entry('3', 'helmx.input', { data: { text: 'Worker 已完成', origin: 'agent' } }),
    entry('4', 'helmx.input', { data: { text: 'cron 触发', origin: 'trigger' } }),
  ])!
  assert.deepEqual([agentLast.text, agentLast.entryId], ['人类提问', 1])
  assert.equal(
    lastEditableHumanInput([entry('3', 'helmx.input', { data: { text: '汇报', origin: 'agent' } })]),
    undefined,
  )
  assert.equal(
    lastEditableHumanInput([
      entry('1', 'helmx.input', { data: { text: '旧输入', origin: 'human' } }),
      entry('2', 'pi.reset', {}),
    ]),
    undefined,
  )
  assert.deepEqual(
    lastEditableHumanInput([entry('3', 'pi.user', { model: [{ role: 'user', content: '裸消息' }] })]),
    { text: '裸消息', entryId: 3 },
  )
  assert.equal(lastEditableHumanInput([]), undefined)
})

test('withdraw 与 submitInput(replaceFromEntryId)：请求体构造与非法 submissionId 校验', async (t) => {
  const captured = stubFetchOnce(t, () => ({ status: 'withdrawn' }))
  await conversationsApi.withdraw(7, '3')
  assert.equal(captured[0]!.path, '/api/conversations/7/withdraw')
  assert.deepEqual(captured[0]!.body, { submissionId: 3 })
  assert.equal(typeof (captured[0]!.body as { submissionId: number }).submissionId, 'number')
  await conversationsApi.withdraw(7, 12)
  assert.deepEqual(captured[1]!.body, { submissionId: 12 })
  await conversationsApi.promote(7, '15')
  assert.equal(captured[2]!.path, '/api/conversations/7/promote')
  assert.deepEqual(captured[2]!.body, { submissionId: 15 })

  for (const bad of ['abc', '0', '-3', '', '1.5', '1e2', ' 3', Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    for (const fn of [
      async () => conversationsApi.withdraw(7, bad as string),
      async () => conversationsApi.promote(7, bad as string),
    ]) {
      await assert.rejects(fn, (err: unknown) => {
        assert.ok(err instanceof ApiClientError && err.code === 'validation_error' && err.status === 400)
        return true
      })
    }
  }
  assert.equal(captured.length, 3)

  await conversationsApi.submitInput(7, { text: '改写后', origin: 'human', replaceFromEntryId: 2 })
  assert.equal(captured[3]!.path, '/api/conversations/7/input')
  assert.deepEqual(captured[3]!.body, { text: '改写后', origin: 'human', replaceFromEntryId: 2 })
  await conversationsApi.submitInput(7, { text: '普通', origin: 'human' })
  assert.deepEqual(captured[4]!.body, { text: '普通', origin: 'human' })
})

test('Web API 契约平权：coreRpc conversations.list(ownedBy/all/parent) / assetsApi.refreshModels(force)', async (t) => {
  const captured = stubFetchOnce(t, () => [])
  await coreRpc.call('conversations.list', { profileId: 'assistant', status: 'working', ownedBy: 'helmx', all: true })
  await coreRpc.call('conversations.list', { parentConversationId: 7, tag: 'review', ownedBy: 'human' })
  await coreRpc.call('conversations.list', { all: false })
  await coreRpc.call('conversations.list')
  await coreRpc.call('conversations.list', { topLevelOnly: true })
  await coreRpc.call('conversations.list', { topLevelOnly: false })
  assert.deepEqual(captured.slice(0, 6).map((c) => c.path), [
    '/api/conversations?profileId=assistant&status=working&ownedBy=helmx&all=true',
    '/api/conversations?tag=review&ownedBy=human&parent=7',
    '/api/conversations?all=false',
    '/api/conversations',
    '/api/conversations?topLevelOnly=true',
    '/api/conversations?topLevelOnly=false',
  ])

  await conversationsApi.submitInput(7, { text: '询问策略', whenPendingAsk: 'reject' })
  assert.deepEqual(
    captured[6],
    { path: '/api/conversations/7/input', body: { text: '询问策略', whenPendingAsk: 'reject' } },
  )

  await assetsApi.refreshModels()
  await assetsApi.refreshModels(['magpie'])
  await assetsApi.refreshModels(undefined, { force: true })
  await assetsApi.refreshModels(['magpie', 'openrouter'], { force: true })
  await assetsApi.refreshModels(['magpie'], { force: false })
  assert.equal(captured[7]!.path, '/api/models/refresh')
  assert.deepEqual(captured.slice(7).map((c) => c.body), [
    undefined,
    { providers: ['magpie'] },
    { force: true },
    { providers: ['magpie', 'openrouter'], force: true },
    { providers: ['magpie'], force: false },
  ])
})

test('collectToolCallsByName：单遍按 toolName 分片聚合轻量摘要（全局 index / 状态归一 / presentationMeta / 不复制 result）', () => {
  const byName = collectToolCallsByName(
    buildTimelineItems([
      entry('1', 'helmx.input', { data: { text: '开始', origin: 'human' } }),
      assistantEntry(
        '2',
        [toolCallBlock('call_1', 'subagent', { prompt: '首次派生' }), toolCallBlock('bash_1', 'bash', { command: 'ls' })],
      ),
      toolResultEntry('3', 'call_1', 'subagent', { text: '首战告捷大正文', details: { execution: { conversationId: 42 } } }),
      toolResultEntry('4', 'bash_1', 'bash', { text: 'file-list', details: { exitCode: 0 } }),
      assistantEntry('5', [{ type: 'text', text: '继续深挖' }]),
      entry('6', 'helmx.input', { data: { text: '续接 42', origin: 'human' } }),
      assistantEntry('7', [toolCallBlock('call_2', 'subagent', { prompt: '继续', resume: 42 })]),
      toolResultEntry('8', 'call_2', 'subagent', { text: '第二轮完成', details: { execution: { conversationId: 42 } } }),
      entry('9', 'helmx.input', { data: { text: '再续接 42 并派生 43', origin: 'human' } }),
      assistantEntry(
        '10',
        [
          toolCallBlock('call_3', 'subagent', { prompt: '再继续', resume: '42' }),
          toolCallBlock('call_4', 'subagent', { prompt: '新任务' }),
        ],
      ),
      toolResultEntry('11', 'call_3', 'subagent', { text: '第三轮完成', details: { execution: { conversationId: 42 } } }),
      toolResultEntry('12', 'call_4', 'subagent', { text: '新会话完成', details: { execution: { conversationId: 43 } } }),
    ]),
  )
  const sub = byName.get('subagent') ?? []
  const bash = byName.get('bash') ?? []
  assert.deepEqual(sub.map((c) => c.callId), ['call_1', 'call_2', 'call_3', 'call_4'])
  assert.deepEqual(sub.map((c) => c.index), [0, 2, 3, 4])
  assert.ok(sub.every((c) => c.toolName === 'subagent' && c.status === 'done'))
  assert.deepEqual(sub[0]!.presentationMeta, { execution: { conversationId: 42 } })
  assert.deepEqual(sub[2]!.presentationMeta, { execution: { conversationId: 42 } })
  assert.deepEqual(sub[3]!.presentationMeta, { execution: { conversationId: 43 } })
  assert.deepEqual(sub[1]!.input, { prompt: '继续', resume: 42 })
  assert.deepEqual(sub[2]!.input, { prompt: '再继续', resume: '42' })
  for (const call of [...sub, ...bash]) assert.ok(!('result' in call) && !('resultTruncation' in call))
  assert.deepEqual(bash.map((c) => ({ callId: c.callId, index: c.index })), [{ callId: 'bash_1', index: 1 }])
})

test('collectToolCallsByName：无 callId 或空 callId 跳过，step-group 内工具同样按名聚合', () => {
  const byName = collectToolCallsByName(
    buildTimelineItems([
      assistantEntry('1', [
        { type: 'toolCall', name: 'bash', arguments: { command: 'no-id' } },
        { type: 'toolCall', id: '', name: 'bash', arguments: { command: 'empty-id' } },
        toolCallBlock('c-fold-1', 'bash', { command: 'ls' }),
        toolCallBlock('c-fold-2', 'read', { file_path: '/x' }),
      ]),
      toolResultEntry('2', 'c-fold-1', 'bash', { text: 'ok' }),
      toolResultEntry('3', 'c-fold-2', 'read', { text: '内容' }),
    ]),
  )
  assert.deepEqual(byName.get('bash')?.map((c) => c.callId), ['c-fold-1'])
  assert.deepEqual(byName.get('read')?.map((c) => c.callId), ['c-fold-2'])
  assert.equal(byName.get('read')?.[0]?.index, 1)
})

test('createTimelineToolCallsStore：无关 toolName 与流式文本更新保引用且零通知；目标变更与清空精确通知', () => {
  const baseEntries: ConversationEntry[] = [
    entry('1', 'helmx.input', { data: { text: '开始', origin: 'human' } }),
    assistantEntry('2', [toolCallBlock('sub_1', 'subagent', { prompt: '派生' })]),
    toolResultEntry('3', 'sub_1', 'subagent', { text: '完成', details: { execution: { conversationId: 42 } } }),
  ]
  const store = createTimelineToolCallsStore(collectToolCallsByName(buildTimelineItems(baseEntries)))
  const initialSub = store.getSnapshot('subagent')
  const emptySnap = store.getSnapshot('bash')
  assert.ok(initialSub.length === 1 && Object.isFrozen(initialSub))
  assert.ok(emptySnap.length === 0 && Object.isFrozen(emptySnap) && store.getSnapshot('read') === emptySnap)

  let subNotifies = 0
  let bashNotifies = 0
  const unsubSub = store.subscribe('subagent', () => { subNotifies += 1 })
  const unsubBash = store.subscribe('bash', () => { bashNotifies += 1 })

  assert.equal(
    store.update(collectToolCallsByName(buildTimelineItems(baseEntries, {
      working: true,
      live: {
        conversationId: 1,
        updatedAt: 100,
        text: '正在执行命令…',
        tools: [{ callId: 'bash_1', toolName: 'bash', status: 'running', input: { command: 'ls' } }],
      },
    }))),
    true,
  )
  assert.equal(store.getSnapshot('subagent'), initialSub)
  assert.deepEqual([subNotifies, bashNotifies, store.getSnapshot('bash').length], [0, 1, 1])

  const bashBefore = store.getSnapshot('bash')
  const withPersistedBash = [...baseEntries, assistantEntry('4', [toolCallBlock('bash_1', 'bash', { command: 'ls' })])]
  const liveBash = (updatedAt: number, text: string) => ({
    working: true,
    live: {
      conversationId: 1,
      updatedAt,
      text,
      tools: [{ callId: 'bash_1', toolName: 'bash', status: 'running' as const }],
    },
  })
  assert.equal(store.update(collectToolCallsByName(buildTimelineItems(withPersistedBash, liveBash(101, '增量 1')))), true)
  const bashAfter = store.getSnapshot('bash')
  assert.notEqual(bashAfter, bashBefore)
  assert.deepEqual([subNotifies, bashNotifies], [0, 2])

  assert.equal(
    store.update(collectToolCallsByName(buildTimelineItems(withPersistedBash, liveBash(102, '增量 2')))),
    false,
  )
  assert.equal(store.getSnapshot('bash'), bashAfter)
  assert.deepEqual([subNotifies, bashNotifies], [0, 2])

  const withSecondSub = [
    ...withPersistedBash,
    assistantEntry('5', [toolCallBlock('sub_2', 'subagent', { prompt: '第二轮', resume: 42 })]),
  ]
  assert.equal(store.update(collectToolCallsByName(buildTimelineItems(withSecondSub, liveBash(103, '增量 2')))), true)
  assert.deepEqual([subNotifies, bashNotifies], [1, 2])
  const updatedSub = store.getSnapshot('subagent')
  assert.deepEqual(updatedSub.map((c) => c.callId), ['sub_1', 'sub_2'])
  assert.equal(updatedSub[0], initialSub[0])

  assert.equal(store.update(new Map()), true)
  assert.ok(store.getSnapshot('subagent') === emptySnap && store.getSnapshot('bash') === emptySnap)
  assert.deepEqual([subNotifies, bashNotifies], [2, 3])

  unsubSub()
  unsubBash()
  assert.equal(store.update(collectToolCallsByName(buildTimelineItems(baseEntries))), true)
  assert.deepEqual([subNotifies, bashNotifies], [2, 3])
})

test('buildTimelineItems：单回合大量乱序 toolResult 经 Map 配对保持调用顺序、元数据与孤儿结果语义', () => {
  const count = 80
  const calls =
    Array.from({ length: count }, (_, i) => toolCallBlock(`call_${i}`, i % 2 === 0 ? 'read' : 'bash', { idx: i }))
  const results: ConversationEntry[] = []
  for (let i = count - 1; i >= 0; i--) {
    results.push(toolResultEntry(`res_${i}`, `call_${i}`, i % 2 === 0 ? 'read' : 'bash', { text: `out-${i}`, isError: i === 5, durationMs: i * 10, details: { idx: i } }))
  }
  results.push(toolResultEntry('res_orphan', 'orphan_call', 'bash', { text: 'orphan-out', details: { orphan: true } }))

  const traces = collectToolTraces(buildTimelineItems([assistantEntry('a1', calls), ...results]))
  assert.equal(traces.length, count + 1)
  for (let i = 0; i < count; i++) {
    const t = traces[i]!
    assert.deepEqual([
      t.callId,
      t.resultText,
      t.status,
      t.isError,
      t.durationMs,
    ], [`call_${i}`, `out-${i}`, i === 5 ? 'error' : 'done', i === 5, i * 10])
    assert.deepEqual(t.presentationMeta, { idx: i })
  }
  assert.deepEqual(
    [traces[count]!.callId, traces[count]!.resultText, traces[count]!.presentationMeta],
    ['orphan_call', 'orphan-out', { orphan: true }],
  )
})

test('buildTimelineItems：单回合重复 callId 保持倒序结果配对与 live 正向合并语义', () => {
  const traces = collectToolTraces(
    buildTimelineItems(
      [
        assistantEntry('a1', [
          toolCallBlock('dup', 'bash', { seq: 1 }),
          toolCallBlock('dup', 'bash', { seq: 2 }),
          toolCallBlock('live_done', 'bash', { seq: 3 }),
          toolCallBlock('live_pending', 'bash', { seq: 4 }),
        ]),
        toolResultEntry('r1', 'dup', 'bash', { text: 'res-for-second', details: { matched: 2 } }),
        toolResultEntry('r2', 'dup', 'bash', { text: 'res-for-first', details: { matched: 1 } }),
        toolResultEntry('r3', 'live_done', 'bash', { text: 'already-done' }),
      ],
      {
        working: true,
        live: {
          conversationId: 1,
          text: '',
          updatedAt: 200,
          tools: [
            { callId: 'live_done', toolName: 'bash', status: 'running', result: 'stale-live' },
            {
              callId: 'live_pending',
              toolName: 'bash',
              status: 'running',
              input: { seq: 999 },
              result: 'streaming-out',
            },
            { callId: 'live_only', toolName: 'read', status: 'running', input: { path: '/a.ts' } },
            { callId: 'live_only', toolName: 'read', status: 'error', result: 'boom' },
          ],
        },
      },
    ),
  )
  assert.deepEqual(traces.map((t) => t.callId), ['dup', 'dup', 'live_done', 'live_pending', 'live_only'])
  assert.deepEqual([traces[0]!.resultText, traces[0]!.presentationMeta], ['res-for-first', { matched: 1 }])
  assert.deepEqual([traces[1]!.resultText, traces[1]!.presentationMeta], ['res-for-second', { matched: 2 }])
  assert.deepEqual([traces[2]!.status, traces[2]!.resultText], ['done', 'already-done'])
  assert.deepEqual(
    [traces[3]!.status, traces[3]!.input, traces[3]!.resultText],
    ['running', { seq: 4 }, 'streaming-out'],
  )
  assert.deepEqual([traces[4]!.status, traces[4]!.isError, traces[4]!.resultText], ['error', true, 'boom'])
})

test('buildTimelineItems：compacting=true 时在回合之后、queuedInputs 之前插入 pending compaction 分割线', () => {
  const items = buildTimelineItems(
    [
      entry('1', 'helmx.input', { data: { text: '历史提问', origin: 'human' } }),
      assistantEntry('2', [{ type: 'text', text: '历史回答' }]),
    ],
    {
      compacting: true,
      working: false,
      live: {
        conversationId: 1,
        text: '',
        tools: [],
        updatedAt: 100,
        queuedInputs: [{
          submissionId: '9',
          id: 'q-after-compact',
          text: '精简后继续分析',
          mode: 'followUp',
          origin: 'human',
          createdAt: 200,
        }],
      },
    },
  )
  assert.deepEqual(items.map((item) => item.kind), ['human', 'assistant', 'divider', 'human'])
  const divider = items[2]!
  assert.ok(divider.kind === 'divider' && divider.key === 'divider:compacting' &&
    divider.entryId === 'compacting:live' && divider.divider === 'compaction' && divider.pending === true)
  const queued = items[3]!
  assert.ok(queued.kind === 'human' && queued.queuedMode === 'followUp' && queued.text === '精简后继续分析')
})

test('buildTimelineItems：compacting 未开启时不插入 pending compaction 分割线', () => {
  const entries = [
    entry('1', 'helmx.input', { data: { text: '提问', origin: 'human' } }),
    assistantEntry('2', [{ type: 'text', text: '回答' }]),
  ]
  assert.equal(buildTimelineItems(entries).some((i) => i.kind === 'divider' && i.pending === true), false)
  assert.equal(
    buildTimelineItems(entries, { compacting: false }).some((i) => i.kind === 'divider' && i.pending === true),
    false,
  )
})

test('collectSubtreeIds 收集含自身的全部后代且防环', () => {
  const mk = (id: number, parentConversationId?: number) =>
    makeConversation(id, parentConversationId !== undefined ? { parentConversationId } : {})
  const conversations = [mk(1), mk(11, 1), mk(12, 1), mk(111, 11), mk(9)]
  assert.deepEqual([...collectSubtreeIds(conversations, 1)].sort((a, b) => a - b), [1, 11, 12, 111])
  assert.deepEqual([...collectSubtreeIds(conversations, 11)], [11, 111])
  assert.deepEqual([...collectSubtreeIds(conversations, 9)], [9])
  const cyclic = [mk(1, 11), mk(11, 1), mk(111, 11)]
  assert.deepEqual([...collectSubtreeIds(cyclic, 1)].sort((a, b) => a - b), [1, 11, 111])
})

const archiveConv = (id: number, tags: string[] = []): Pick<ConversationSummary, 'id' | 'tags' | 'stateChangeSeq'> => ({
  id,
  tags,
  stateChangeSeq: 1,
})

test('patchConversationArchived 保留其他 tags 并发送归档/恢复 PATCH', async () => {
  const requests: Array<{ url: string; method: string; body: unknown }> = []
  await withFetchStub(async (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    })
    return jsonOk({ id: 7, tags: ['keep', ARCHIVED_TAG] })
  }, async () => {
    await patchConversationArchived(archiveConv(7, ['keep']), true)
    await patchConversationArchived(archiveConv(7, ['keep', ARCHIVED_TAG]), false)
    assert.deepEqual(requests, [
      { url: '/api/conversations/7', method: 'PATCH', body: { tags: ['keep', ARCHIVED_TAG] } },
      { url: '/api/conversations/7', method: 'PATCH', body: { tags: ['keep'] } },
    ])
  })
})

test('patchConversationsArchivedDetailed 汇总批量部分失败与成功列表，archiveBatchNotice 如实报告', async () => {
  await withFetchStub(
    async (input) =>
      String(input).endsWith('/2')
        ? jsonOk({ error: { code: 'conflict', message: '会话正在更新' } }, 409)
        : jsonOk({ id: 1, tags: [ARCHIVED_TAG], stateChangeSeq: 2 }),
    async () => {
      const { outcome, succeeded } = await patchConversationsArchivedDetailed([archiveConv(1), archiveConv(2)], true)
      assert.deepEqual(outcome, { attempted: 2, fulfilled: 1, rejected: 1, firstError: '会话正在更新' })
      assert.equal(succeeded.length, 1)
      assert.equal(succeeded[0]?.id, 1)
      assert.deepEqual(archiveBatchNotice(true, outcome, enT), {
        type: 'notification',
        level: 'warning',
        title: 'Bulk Archive partially failed',
        body: '1 succeeded, 1 failed: 会话正在更新',
      })
    },
  )
})

test('bulkDeleteConversations 单次 bulk-delete 请求并如实聚合逐项结果', async () => {
  const requests: Array<{ url: string; method: string; body: unknown }> = []
  await withFetchStub(async (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    })
    return jsonOk({
      deleted: [7, 9],
      failures: [{ id: 1, code: 'conversation_managed_by_plugin', message: 'managed by builtin:swarm' }],
    })
  }, async () => {
    const outcome = await bulkDeleteConversations([7, 9, 1])
    assert.deepEqual(
      outcome,
      { attempted: 3, deleted: 2, failed: 1, firstError: 'conversation_managed_by_plugin: managed by builtin:swarm' },
    )
    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.method, 'POST')
    assert.ok(requests[0]?.url.endsWith('/api/conversations/bulk-delete'))
    assert.deepEqual(requests[0]?.body, { ids: [7, 9, 1] })
    assert.deepEqual(bulkDeleteNotice(outcome, enT), {
      type: 'notification',
      level: 'warning',
      title: 'Bulk delete partially failed',
      body: 'Deleted 2, failed 1 (conversation_managed_by_plugin: managed by builtin:swarm)',
    })
    assert.deepEqual(bulkDeleteNotice({ attempted: 2, deleted: 2, failed: 0 }, enT), {
      type: 'notification',
      level: 'info',
      title: 'Bulk delete completed',
      body: 'Deleted 2 conversations',
    })
    assert.equal(
      bulkDeleteNotice({ attempted: 1, deleted: 0, failed: 1, firstError: 'not_found: gone' }, enT).level,
      'error',
    )
  })
})
