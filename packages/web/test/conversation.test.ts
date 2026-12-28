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
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { collectToolCallsByName, findToolView, matchTimelineRenderer } from '../src/conversation/timeline-plugins.js'
import { detectArtifactRef } from '../src/conversation/timeline-tools.js'
import { filterRewoundEntries } from '../src/conversation/timeline-entries.js'
import { lastEditableHumanInput, lastHumanTextOf, parseHelmxInputData } from '../src/conversation/timeline-input.js'
import { nativeToolSummary } from '../src/conversation/tool-line.js'
import { toolPlacement } from '../src/conversation/tool-placement.js'
import { isProcessStep, presentAssistantTurn } from '../src/conversation/turn-presentation.js'
import { formatBytes, formatDurationMs } from '../src/lib/format.js'
import { jsonOk, stubFetch, stubFetchJson, withFetchStub } from './helpers/fetch-stub.js'
import { assistantEntry, collectToolTraces, entry, humanEntry, toolCall, toolRes } from './helpers/timeline-entries.js'
import { makeConversation } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
const rewindEntry = (id: number, fromEntryId: number, throughEntryId: number, omittedEntryIds: number[], omittedInputIds: string[] = [], createdAt = 1) =>
  entry(id, 'helmx.rewind', { data: { fromEntryId, throughEntryId, omittedEntryIds, omittedInputIds, createdAt } })

const firstTurn = (items: ReturnType<typeof buildTimelineItems>) => {
  const turn = items[0]!
  assert.ok(turn.kind === 'assistant')
  return turn
}

test('helmx.input 归一化、裸 pi.user 兜底、agent/trigger origin 与 parseHelmxInputData 校验', () => {
  const items1 = buildTimelineItems([
    humanEntry(1, '帮我修复构建', { id: 'sub-1', attachments: [{ id: 'a1', name: 'err.png', mimeType: 'image/png', size: 120 }] }),
    entry(2, 'pi.user', { model: [{ role: 'user', content: '帮我修复构建' }] }),
    assistantEntry(3, [{ type: 'text', text: '好的' }]),
  ])
  const h1 = items1.filter((i) => i.kind === 'human')
  assert.equal(h1.length, 1)
  assert.deepEqual([h1[0]!.entryId, h1[0]!.text, h1[0]!.origin, h1[0]!.fallback], [1, '帮我修复构建', 'human', false])
  assert.deepEqual(h1[0]!.attachments?.map((a) => a.name), ['err.png'])

  const h2 = buildTimelineItems([
    entry(1, 'pi.user', { model: [{ role: 'user', content: '历史遗留输入' }] }),
    entry(2, 'helmx.input', { data: { text: '来自 Worker 的汇报', origin: 'agent', meta: { renderer: 'noop' } } }),
  ]).filter((i) => i.kind === 'human')
  assert.equal(h2.length, 2)
  assert.deepEqual([h2[0]!.fallback, h2[0]!.text, h2[1]!.origin], [true, '历史遗留输入', 'agent'])
  assert.deepEqual(h2[1]!.meta, { renderer: 'noop' })

  for (const bad of [undefined, 'text', { text: 42 }]) assert.equal(parseHelmxInputData(bad), undefined)
  const ok = parseHelmxInputData({ text: 'x', origin: 'trigger', attachments: [null, { id: 'b', name: 'n', mimeType: 'a/b', size: 1 }] })
  assert.deepEqual([ok?.origin, ok?.attachments?.length], ['trigger', 1])
})

test('toolCall + toolResult 配对：状态/耗时/startedAt、presentationMeta 与孤儿 toolResult', () => {
  const items = buildTimelineItems([
    assistantEntry(1, [{ type: 'text', text: '先看文件' }, toolCall('c1', 'read', { file_path: '/a/b.ts' }), toolCall('c2', 'bash', { command: 'pnpm test' })], 1_700_000_000_500),
    toolRes(2, 'c1', 'read', { text: '文件内容', durationMs: 120 }),
    toolRes(3, 'c2', 'bash', { isError: true, text: '退出码 1' }),
  ])
  const traces = collectToolTraces(items)
  assert.equal(traces.length, 2)
  assert.deepEqual([traces[0]!.toolName, traces[0]!.status, traces[0]!.isError, traces[0]!.resultText, traces[0]!.durationMs, traces[0]!.startedAt, traces[0]!.presentationMeta],
    ['read', 'done', false, '文件内容', 120, 1_700_000_000_500, undefined])
  assert.deepEqual([traces[1]!.toolName, traces[1]!.status, traces[1]!.isError], ['bash', 'error', true])
  const turn = items.find((i) => i.kind === 'assistant')!
  assert.ok(turn.kind === 'assistant' && turn.segments.some((s) => s.kind === 'text' && s.text === '先看文件'))

  const editMeta = { path: '/abs/a.ts', nodeId: 'local', replaced: true, diff: { rows: [{ kind: 'add' as const, newLine: 2, text: 'x' }], addedLines: 1, removedLines: 0, firstChangedLine: 2, truncated: false } }
  const metaTraces = collectToolTraces(buildTimelineItems([
    assistantEntry(1, [toolCall('c1', 'edit', { path: 'a.ts' })]),
    assistantEntry(2, [toolCall('c2', 'bash', { command: 'ls' })]),
    assistantEntry(3, [toolCall('c3', 'bash', { command: 'pwd' })]),
    toolRes(4, 'c1', 'edit', { text: 'edit_ok', details: editMeta }),
    toolRes(5, 'c2', 'bash', { text: 'ok', details: 'not-an-object' }),
    toolRes(6, 'c3', 'bash', { text: 'ok', details: [{ array: true }] }),
  ]))
  assert.deepEqual(metaTraces.map((t) => t.presentationMeta), [editMeta, undefined, undefined])

  const orphan = collectToolTraces(buildTimelineItems([toolRes(1, 'orphan', 'bash', { text: '孤儿结果' })]))
  assert.deepEqual([orphan.length, orphan[0]!.callId, orphan[0]!.resultText], [1, 'orphan', '孤儿结果'])
})

test('按调用顺序归类步骤、toolPlacement、findToolView / matchTimelineRenderer 与 plugin-card / divider', () => {
  const errTurn = buildTimelineItems([
    assistantEntry(1, [{ type: 'thinking', thinking: '先想一下' }, toolCall('c1', 'read', { file_path: '/a' }), toolCall('c2', 'bash', { command: 'ls' }), toolCall('c3', 'bash', { command: 'boom' }), { type: 'text', text: '结论' }]),
    toolRes(2, 'c1', 'read', { text: 'ok' }), toolRes(3, 'c2', 'bash', { text: 'ok' }), toolRes(4, 'c3', 'bash', { isError: true, text: '失败' }),
  ]).find((i) => i.kind === 'assistant')!
  assert.ok(errTurn.kind === 'assistant')
  const steps = presentAssistantTurn(errTurn).process.filter(isProcessStep)
  assert.deepEqual(steps.map(s => s.kind), ['thinking', 'tool', 'tool', 'tool'])
  assert.ok(steps[3]!.kind === 'tool' && steps[3]!.tool.callId === 'c3' && steps[3]!.tool.isError)
  assert.deepEqual(errTurn.segments.map(s => s.kind), ['thinking', 'tool', 'tool', 'tool', 'text'])
  assert.ok(errTurn.segments.some((s) => s.kind === 'text' && s.text === '结论'))

  const toolViews = [
    { pluginId: 'builtin:superagent', spec: { id: 'v', toolNames: ['dispatch_worker'], placement: 'record' as const } },
    { pluginId: 'builtin:workflow', spec: { id: 'subagent', toolNames: ['subagent', 'SubagentWorkflow'], detailClient: { module: 'index.tsx', export: 'Detail' } } },
    { pluginId: 'builtin:steps', spec: { id: 'steps-row', toolNames: ['update_steps'], placement: 'log' as const } },
  ]
  const foldItems = buildTimelineItems([
    assistantEntry(1, [
      toolCall('c1', 'dispatch_worker', { prompt: '去干活' }), toolCall('c2', 'subagent', { prompt: '子代理' }),
      toolCall('c3', 'SubagentWorkflow', { script: 'wf' }), toolCall('c4', 'read', { file_path: '/x' }),
      toolCall('c4b', 'update_steps', { steps: [{ title: 'Step 1', status: 'in_progress' }] }),
      toolCall('c5', 'ask_user', { questions: [{ id: 'q1', question: 'Deploy?' }] }),
    ]),
    toolRes(2, 'c1', 'dispatch_worker', { text: '{"workerConversationId":9}' }), toolRes(3, 'c2', 'subagent', { text: 'ok' }),
    toolRes(4, 'c3', 'SubagentWorkflow', { text: 'ok' }), toolRes(5, 'c4', 'read', { text: 'ok' }),
    toolRes(51, 'c4b', 'update_steps', { text: 'Updated' }), toolRes(6, 'c5', 'ask_user', { text: 'User answers:\n- q1 (Deploy?): yes' }),
  ], { toolViews })
  const traces = collectToolTraces(foldItems)
  assert.deepEqual([traces.length, traces[0]!.toolView?.pluginId, traces[1]!.toolView?.pluginId, traces[4]!.toolView?.pluginId],
    [6, 'builtin:superagent', 'builtin:workflow', 'builtin:steps'])
  assert.deepEqual(traces.map(toolPlacement), ['record', 'step', 'step', 'step', 'log', 'decision'])
  const plainTraces = collectToolTraces(buildTimelineItems([assistantEntry(1, [toolCall('cx', 'subagent', { prompt: 'p' })])], {}))
  assert.deepEqual([plainTraces[0]!.toolView, toolPlacement(plainTraces[0]!)], [undefined, 'step'])
  const foldTurn = foldItems.find((i) => i.kind === 'assistant')!
  assert.ok(foldTurn.kind === 'assistant')
  const projection = presentAssistantTurn(foldTurn)
  assert.deepEqual(projection.answer.map(s => s.kind === 'tool' && s.tool.callId), ['c1', 'c5'])
  assert.deepEqual(projection.process.filter(isProcessStep).map(s => s.kind === 'tool' && s.tool.callId), ['c2', 'c3', 'c4', 'c4b'])

  // findToolView / matchTimelineRenderer / plugin-card / reset & compaction dividers
  const views = [{ pluginId: 'p1', spec: { id: 'tv', toolNames: ['dispatch_worker'], placement: 'record' as const } }]
  assert.deepEqual([findToolView('dispatch_worker', views)?.pluginId, findToolView('read', views)], ['p1', undefined])
  const renderers = [{ pluginId: 'p2', spec: { id: 'r', matchMeta: { renderer: 'superagent:worker-report' } } }]
  assert.equal(matchTimelineRenderer(entry(1, 'helmx.input', { data: { meta: { renderer: 'superagent:worker-report' } } }), renderers)?.pluginId, 'p2')
  assert.equal(matchTimelineRenderer(entry(2, 'helmx.input', { data: { renderer: 'superagent:worker-report' } }), renderers)?.pluginId, 'p2')
  assert.equal(matchTimelineRenderer(entry(3, 'helmx.input', { data: { text: '普通' } }), renderers), undefined)
  const kindRenderers = [{ pluginId: 'p3', spec: { id: 'k', kinds: ['helmx.input'], matchMeta: { renderer: 'x' } } }]
  assert.equal(matchTimelineRenderer(entry(4, 'helmx.input', { data: { meta: { renderer: 'x' } } }), kindRenderers)?.pluginId, 'p3')
  assert.equal(matchTimelineRenderer(entry(5, 'pi.user', { data: { meta: { renderer: 'x' } } }), kindRenderers), undefined)

  const cardItems = buildTimelineItems([entry(1, 'helmx.input', { data: { text: 'Worker 12 已完成', origin: 'agent', meta: { renderer: 'superagent:worker-report', workerId: 12 } } })], { timelineRenderers: renderers })
  assert.ok(cardItems.length === 1 && cardItems[0]!.kind === 'plugin-card' && cardItems[0]!.renderer.pluginId === 'p2' && cardItems[0]!.entryId === 1)

  const divItems = buildTimelineItems([
    assistantEntry(1, [{ type: 'text', text: '旧上下文' }]),
    entry(2, 'pi.reset', { data: { handoff: 'Handoff summary文本' } }),
    entry(3, 'pi.compaction', { model: [{ role: 'user', content: 'Compaction summary' }] }),
  ])
  const dividers = divItems.filter((i) => i.kind === 'divider')
  assert.deepEqual([divItems[0]!.kind, dividers.length, dividers[0]!.divider, dividers[0]!.handoff, dividers[1]!.divider, dividers[1]!.summary],
    ['assistant', 2, 'reset', 'Handoff summary文本', 'compaction', 'Compaction summary'])
})

test('live 合并、去重、文本合并、时序与工具摘要/产物引用/格式化工具', () => {
  const liveItems = buildTimelineItems([
    assistantEntry(1, [toolCall('c0', 'read', { file_path: '/a' }), { type: 'text', text: '第一段' }]),
    toolRes(2, 'c0', 'read', { text: 'ok' }),
  ], { live: { conversationId: 1, text: '正在分析', tools: [{ callId: 'c1', toolName: 'bash', input: { command: 'pnpm build' }, status: 'running' }, { callId: 'c0', toolName: 'read', status: 'done' }], updatedAt: 123 } })
  const liveTurn = liveItems.find((i) => i.kind === 'assistant')
  assert.ok(liveTurn?.kind === 'assistant' && liveTurn.live && liveTurn.segments.some((s) => s.kind === 'text' && s.text.includes('正在分析')))
  assert.deepEqual(collectToolTraces(liveItems).map((t) => [t.toolName, t.status]), [['read', 'done'], ['bash', 'running']])

  const merged = buildTimelineItems([
    assistantEntry(1, [{ type: 'thinking', thinking: '' }, { type: 'text', text: '第一' }]),
    assistantEntry(2, [{ type: 'text', text: '第二' }, { type: 'thinking', thinking: '继续' }]),
  ]).filter((i) => i.kind === 'assistant')
  assert.equal(merged.length, 1)
  assert.deepEqual(merged[0]!.segments.filter((s) => s.kind === 'text').map((s) => (s.kind === 'text' ? s.text : '')), ['第一', '第二'])

  const ordered = buildTimelineItems([assistantEntry(1, [toolCall('call-1', 'bash', { command: 'pwd' })]), toolRes(2, 'call-1', 'bash', { text: '/tmp' }), assistantEntry(3, [{ type: 'text', text: '完成' }])])[0]
  assert.ok(ordered?.kind === 'assistant')
  assert.deepEqual(ordered.segments.map((s) => s.kind), ['tool', 'text'])
  assert.ok(ordered.segments[0]!.kind === 'tool' && ordered.segments[0]!.tool.callId === 'call-1')

  const deduped = buildTimelineItems([assistantEntry(1, [{ type: 'text', text: '这是一条完整回复' }])], { live: { conversationId: 1, text: '这是一条完整回复', tools: [], updatedAt: 5 } })[0]
  assert.ok(deduped?.kind === 'assistant')
  assert.deepEqual(deduped.segments.filter((s) => s.kind === 'text').map((s) => (s.kind === 'text' ? s.text : '')), ['这是一条完整回复'])

  const toolSummaryText = (toolName: string, input: unknown) => nativeToolSummary({ key: 'tool', toolName, input, status: 'done', isError: false })
  const long = 'x'.repeat(80)
  assert.equal(toolSummaryText('bash', { command: 'pnpm test --filter @helmx/web' }), 'pnpm test --filter @helmx/web')
  assert.equal(toolSummaryText('bash', { command: long }), long)
  assert.equal(toolSummaryText('bash', { command: 'a\nb' }), 'a')
  assert.equal(toolSummaryText('read', { file_path: '/root/code/helm/x.ts' }), '/root/code/helm/x.ts')
  assert.equal(detectArtifactRef('[Artifact] id=2f8c1a4b-1111 path=artifacts/1/x.txt（调用工具 read_artifact 获取全文）'), '2f8c1a4b-1111')
  assert.equal(detectArtifactRef('输出含 art_abc123 引用'), 'art_abc123')
  assert.deepEqual([detectArtifactRef('普通输出'), detectArtifactRef(undefined)], [undefined, undefined])

  assert.equal(lastHumanTextOf(buildTimelineItems([humanEntry(1, '第一条'), humanEntry(2, '第二条')])), '第二条')
  assert.equal(lastHumanTextOf([]), undefined)
  assert.deepEqual([512, 2048, 5 * 1024 * 1024].map((b) => formatBytes(b)), ['512 B', '2.0 KiB', '5.0 MiB'])
  for (const [ms, expected] of [
    [50, '50ms'], [1500, '1.5s'], [125_000, '2m5s'], [undefined, ''], [59_600, '59.6s'], [59_949, '59.9s'],
    [59_950, '1m0s'], [60_000, '1m0s'], [119_600, '2m0s'], [3_599_600, '1h0m'], [3_600_000, '1h0m'],
    [7_323_000, '2h2m'], [36_000_000, '10h0m'], [-1, ''], [Number.NaN, ''],
  ] as Array<[number | undefined, string]>) {
    assert.equal(formatDurationMs(ms), expected)
  }
})

test('同名并发与嵌套调用重复使用调用 ID 时，输出、计时和详情键保持独立', () => {
  const entries = [assistantEntry(1, [toolCall('parent/1', 'shell', { command: 'first' })])]
  const tools = collectToolTraces(buildTimelineItems(entries, { live: {
    conversationId: 1, text: '', updatedAt: 1000, tools: [
      { callId: 'parent/1', toolName: 'shell', status: 'running', startedAt: 100, result: '10%' },
      { callId: 'parent/1', toolName: 'shell', status: 'running', input: { command: 'second' }, startedAt: 200, result: '30%' },
    ],
  } }))
  assert.deepEqual(tools.map(tool => [tool.input, tool.resultText, tool.startedAt]), [
    [{ command: 'first' }, '10%', 100], [{ command: 'second' }, '30%', 200],
  ])
  assert.notEqual(tools[0]!.key, tools[1]!.key)
})

test('执行过程与思考活动不变量：活跃边、tool.view 分段、live generation 尾块、标识稳定与 pending compaction', () => {
  const th = firstTurn(buildTimelineItems([], { live: { conversationId: 1, text: '', thinking: '正在推理目录结构…', tools: [], updatedAt: 1 } }))
  assert.deepEqual([th.live, th.segments[0]?.kind === 'thinking' && th.segments[0].thinking.active, th.segments.length], [true, true, 1])

  const baseEntries = [assistantEntry(1, [{ type: 'thinking', thinking: '先列出目录' }, toolCall('c1', 'bash', { command: 'ls -la' })]), toolRes(2, 'c1', 'bash', { text: 'total 0' })]
  assert.equal(firstTurn(buildTimelineItems(baseEntries, { working: true })).live, true)
  assert.equal(firstTurn(buildTimelineItems(baseEntries, { live: { conversationId: 1, text: '当前目录如下：', tools: [], updatedAt: 2 }, working: true })).segments.at(-1)?.kind, 'text')
  assert.equal(firstTurn(buildTimelineItems([assistantEntry(1, [{ type: 'thinking', thinking: '仅思考' }])])).live, false)

  // tool.view 分段折叠
  const toolViews = [{ pluginId: 'builtin:swarm', spec: { id: 'swarm-dispatch', toolNames: ['swarm_dispatch_worker'] } }]
  const swarmTurn = buildTimelineItems([assistantEntry(1, [{ type: 'thinking', thinking: '规划分派三个 worker' }, toolCall('c1', 'swarm_dispatch_worker', { name: 'impl', prompt: 'p' })])], { toolViews, working: true })[0]!
  assert.ok(swarmTurn.kind === 'assistant')
  assert.deepEqual(swarmTurn.segments.map(s => s.kind), ['thinking', 'tool'])
  const [thoughtStep, dispatch] = presentAssistantTurn(swarmTurn).process.filter(isProcessStep)
  assert.ok(thoughtStep?.kind === 'thinking' && !thoughtStep.thinking.active)
  assert.ok(dispatch?.kind === 'tool' && dispatch.tool.status === 'running' && dispatch.tool.toolView?.pluginId === 'builtin:swarm')

  const plainTurn = buildTimelineItems([assistantEntry(1, [{ type: 'thinking', thinking: '先看目录' }, toolCall('c1', 'bash', { command: 'ls' })])], { working: true })[0]!
  assert.ok(plainTurn.kind === 'assistant' && plainTurn.live && plainTurn.segments[0]?.kind === 'thinking')
  assert.equal(plainTurn.segments[0].thinking.active, false)

  const nextTurn = buildTimelineItems([
    assistantEntry(1, [{ type: 'thinking', thinking: '规划分派' }, toolCall('c1', 'swarm_dispatch_worker', { name: 'impl', prompt: 'p' })]),
    toolRes(2, 'c1', 'swarm_dispatch_worker', { text: '{"ok":true}' }),
  ], { toolViews, live: { conversationId: 1, text: '', thinking: '汇总 worker 结果…', tools: [], updatedAt: 3 } })[0]!
  assert.ok(nextTurn.kind === 'assistant')
  assert.deepEqual(presentAssistantTurn(nextTurn).process.filter(isProcessStep).map(step => step.kind === 'thinking' ? step.thinking.active : step.tool.status), [false, 'done', true])

  // live generation 思考活动不变量
  type GenBlock = { type: 'thinking'; thinking: string } | { type: 'text'; text: string } | { type: 'toolCall'; name: string; arguments?: unknown }
  const genLive = (content: GenBlock[], extra: Partial<ConversationLive> = {}): ConversationLive => ({
    conversationId: 1, text: '', tools: [], updatedAt: 1, generation: { taskId: 7, attempt: 1, message: { content } }, ...extra,
  })
  const thought = (thinking: string): GenBlock => ({ type: 'thinking', thinking })
  const same = thought('完全一致的思考')
  for (const [entries, options, flags, kinds] of [
    [[], { live: genLive([thought('第一段推理已经结束'), thought('第二段推理正在增长')]) }, [false, true], ['thinking', 'thinking']],
    [[], { live: genLive([thought('规划完毕，开始写参数'), { type: 'toolCall', name: 'write', arguments: { file_path: '/x' } }]) }, [false], ['thinking']],
    [[assistantEntry(1, [thought('第一段落库'), thought('第二段落库'), toolCall('c1', 'bash', { command: 'ls' })])], { working: true }, [false, false, null], ['thinking', 'thinking', 'tool']],
    [[assistantEntry(1, [same])], { live: genLive([{ ...same }]) }, [false], ['thinking']],
    [[], { live: genLive([thought('想完了'), { type: 'text', text: '正在输出' }], { text: '正在输出' }) }, [false], ['thinking', 'text']],
    [[], { working: false, live: genLive([thought('残留快照')]) }, [false], ['thinking']],
  ] as const) {
    const turn = firstTurn(buildTimelineItems(entries, options))
    const steps = presentAssistantTurn(turn).process.filter(isProcessStep)
    assert.deepEqual(steps.map(step => step.kind === 'thinking' ? step.thinking.active : null), flags)
    assert.deepEqual(turn.segments.map(segment => segment.kind), kinds)
    if (kinds.at(-1) === 'text') assert.ok(turn.segments.some(s => s.kind === 'text' && s.text === '正在输出'))
  }

  // 多轮工具/流式正文期间 key 稳定性
  const userMsg = humanEntry(10, '检查目录与配置')
  const t1 = buildTimelineItems([userMsg], { working: true, live: { conversationId: 1, text: '', thinking: '先看目录', tools: [{ callId: 'c1', toolName: 'bash', input: { command: 'ls' }, status: 'running' }], updatedAt: 1 } }).find((i) => i.kind === 'assistant')!
  const t2 = buildTimelineItems([userMsg, assistantEntry(11, [{ type: 'thinking', thinking: '先看目录' }, toolCall('c1', 'bash', { command: 'ls' })]), toolRes(12, 'c1', 'bash', { text: 'package.json' }), assistantEntry(13, [{ type: 'thinking', thinking: '再读配置' }, toolCall('c2', 'read', { path: 'package.json' })])], { working: true }).find((i) => i.kind === 'assistant')!
  assert.ok(t1.kind === 'assistant' && t2.kind === 'assistant' && t2.key === t1.key && t2.live && t2.segments.length === 4)
  assert.deepEqual(t1.segments.map(s => s.key), t2.segments.slice(0, 2).map(s => s.key))

  const u1 = humanEntry(1, '检查目录')
  const call1 = assistantEntry(2, [toolCall('c1', 'bash', { command: 'ls' })])
  const res1 = toolRes(3, 'c1', 'bash', { text: 'package.json' })
  const toolGroups = [
    buildTimelineItems([u1, call1], { working: true }),
    buildTimelineItems([u1, call1, res1], { working: true }),
    buildTimelineItems([u1, call1, res1, assistantEntry(4, [toolCall('c2', 'read', { path: 'package.json' })])], { working: true }),
  ].map((its) => {
    const t = its.find((i) => i.kind === 'assistant')
    assert.ok(t?.kind === 'assistant' && t.live)
    return t
  })
  assert.equal(new Set(toolGroups.map(g => g.key)).size, 1)
  assert.equal(toolGroups[2]!.segments.length, 2)
  const firstTools = toolGroups.map(g => { assert.ok(g.segments[0]?.kind === 'tool'); return g.segments[0].tool })
  assert.equal(new Set(firstTools.map((t) => t.key)).size, 1)
  assert.deepEqual(firstTools.map((t) => t.status), ['running', 'done', 'done'])

  const u2 = humanEntry(1, '给我结果')
  const committed = [u2, assistantEntry(2, [{ type: 'text', text: '检查完成' }])]
  const textTurns = [
    buildTimelineItems([u2], { working: true, live: { conversationId: 1, text: '检查', tools: [], updatedAt: 1 } }),
    buildTimelineItems([u2], { working: true, live: { conversationId: 1, text: '检查完成', tools: [], updatedAt: 2 } }),
    buildTimelineItems(committed, { working: true }),
    buildTimelineItems(committed),
  ].map((its) => { const t = its.find((i) => i.kind === 'assistant'); assert.ok(t?.kind === 'assistant'); return t })
  assert.equal(new Set(textTurns.map((t) => t.key)).size, 1)
  assert.equal(new Set(textTurns.map((t) => t.segments[0]!.key)).size, 1)
  assert.deepEqual(textTurns.map((t) => (t.segments[0]!.kind === 'text' ? t.segments[0]!.text : '')), ['检查', '检查完成', '检查完成', '检查完成'])

  // pending compaction divider
  const compEntries = [humanEntry(1, '历史提问'), assistantEntry(2, [{ type: 'text', text: '历史回答' }])]
  const compItems = buildTimelineItems(compEntries, {
    compacting: true, working: false,
    live: { conversationId: 1, text: '', tools: [], updatedAt: 100, queuedInputs: [{ submissionId: 9, id: 'q-after-compact', text: '精简后继续分析', mode: 'followUp', origin: 'human', createdAt: 200 }] },
  })
  assert.deepEqual(compItems.map((i) => i.kind), ['human', 'assistant', 'divider', 'human'])
  assert.ok(compItems[2]!.kind === 'divider' && compItems[2]!.key === 'divider:compacting' && compItems[2]!.entryId === undefined && compItems[2]!.divider === 'compaction' && compItems[2]!.pending)
  assert.ok(compItems[3]!.kind === 'human' && compItems[3]!.queuedMode === 'followUp' && compItems[3]!.text === '精简后继续分析')
  assert.equal(buildTimelineItems(compEntries).some((i) => i.kind === 'divider' && i.pending), false)
  assert.equal(buildTimelineItems(compEntries, { compacting: false }).some((i) => i.kind === 'divider' && i.pending), false)
})

test('filterRewoundEntries、buildTimelineItems rewind 过滤与 lastEditableHumanInput 边界', () => {
  const rewindBatch: ConversationEntry[] = [
    humanEntry(1, '最早的问题'), humanEntry(2, '被覆盖的问题'), assistantEntry(3, [{ type: 'text', text: '被覆盖的回答' }]),
    toolRes(4, 'c1', 'bash', { text: '被覆盖的工具结果' }), humanEntry(5, '改写后的新问题'),
    rewindEntry(6, 2, 4, [2, 3, 4], ['in-2'], 123), assistantEntry(7, [{ type: 'text', text: '新回答' }]),
  ]
  assert.deepEqual(filterRewoundEntries(rewindBatch).map((e) => e.id), [1, 5, 7])
  const tlRewind = buildTimelineItems(rewindBatch)
  assert.deepEqual(tlRewind.filter((i) => i.kind === 'human').map((h) => h.text), ['最早的问题', '改写后的新问题'])
  assert.deepEqual([tlRewind.filter((i) => i.kind === 'assistant').length, collectToolTraces(tlRewind).length], [1, 0])

  const multiRewind: ConversationEntry[] = [
    humanEntry(1, 'A'), humanEntry(2, 'B'), assistantEntry(3, [{ type: 'text', text: '答B' }]),
    rewindEntry(4, 2, 3, [2, 3]), humanEntry(5, 'C'), assistantEntry(6, [{ type: 'text', text: '答C' }]),
    entry(7, 'helmx.rewind', {}), entry(8, 'helmx.rewind', { data: { fromEntryId: 2, throughEntryId: 99 } }),
    rewindEntry(9, 5, 8, [5, 6, 7, 8], [], 2), humanEntry(10, '最终问题'),
  ]
  assert.deepEqual(filterRewoundEntries(multiRewind).map((e) => e.id), [1, 10])

  const editEntries: ConversationEntry[] = [
    humanEntry(1, '第一条'),
    humanEntry(2, '第二条', { attachments: [{ id: 'a1', name: '图.png', mimeType: 'image/png', size: 10 }] }),
    assistantEntry(3, [{ type: 'text', text: '回答' }]),
    rewindEntry(4, 2, 3, [2, 3]),
    humanEntry(5, '第三条'),
  ]
  const tLast = lastEditableHumanInput(editEntries)!
  assert.deepEqual([tLast.text, tLast.entryId, tLast.attachments], ['第三条', 5, undefined])
  assert.equal(lastEditableHumanInput(editEntries.filter((e) => e.kind !== 'helmx.rewind'))?.text, '第三条')
  const withAtt = lastEditableHumanInput(editEntries.slice(0, 3))!
  assert.deepEqual([withAtt.entryId, withAtt.attachments?.map((a) => a.name)], [2, ['图.png']])

  for (const origin of ['agent', 'trigger', 'human'] as const) {
    const input = humanEntry(3, '来自其他来源', { origin, ...(origin === 'human' ? { channel: { pluginId: 'ext:channel' } } : {}) })
    const history = [humanEntry(1, '人类提问'), assistantEntry(2, [{ type: 'text', text: '回答' }]), input]
    assert.equal(lastEditableHumanInput(history), undefined)
  }
  const currentQuestion = { ...humanEntry(4, '本轮问题'), readingTurnId: 4 }
  const response = { ...assistantEntry(5, [{ type: 'text', text: '本轮回复' }]), readingTurnId: 4 }
  assert.equal(lastEditableHumanInput([currentQuestion, response], { responseEntryId: 5 })?.entryId, 4)
  assert.equal(lastEditableHumanInput([currentQuestion, { ...response, readingTurnId: 1 }], { responseEntryId: 5 }), undefined)
  assert.equal(lastEditableHumanInput([currentQuestion, response, humanEntry(6, '随后发出的消息')], { responseEntryId: 5 }), undefined)
  assert.equal(lastEditableHumanInput([entry(3, 'helmx.input', { data: { text: '汇报', origin: 'agent' } })]), undefined)
  assert.equal(lastEditableHumanInput([humanEntry(1, '旧输入'), entry(2, 'pi.reset', {})]), undefined)
  assert.deepEqual(lastEditableHumanInput([entry(3, 'pi.user', { model: [{ role: 'user', content: '裸消息' }] })]), { text: '裸消息', entryId: 3 })
  assert.equal(lastEditableHumanInput([]), undefined)
})

test('timeline reads request dialogue view and numeric entry backfill', async (t) => {
  const entry = { id: 42, kind: 'pi.assistant', model: [{ role: 'assistant', content: 'reply' }] }
  let path: string | undefined
  t.onTestFinished(stubFetch(async (input) => {
    path = String(input)
    return jsonOk(path.includes('/entries/') ? entry : { ...makeConversation(7), entries: [entry] })
  }))
  assert.deepEqual((await conversationsApi.getDetail(7, { turns: 5, cursor: 'older' })).entries, [entry])
  assert.equal(path, '/api/conversations/7?turns=5&cursor=older&view=dialogue')
  assert.deepEqual(await conversationsApi.getEntry(7, 42), entry)
  assert.equal(path, '/api/conversations/7/entries/42')
})

test('fork / withdraw / promote / submitInput / coreRpc / refreshModels 契约与非法 ID 校验', async (t) => {
  const { calls, restore } = stubFetchJson({ '/api/*': () => jsonOk(makeConversation(42, { title: '分叉', model: 'zhipu/glm-4.6', completionSeq: 1 }), 201) })
  t.onTestFinished(restore)
  const takeRequests = () => calls.splice(0).map(({ url, bodyText }) => [url, bodyText === undefined ? undefined : JSON.parse(bodyText)])
  for (const [entryId, title] of [[3], [5, '自定义标题'], [5, '  '], [], [undefined, '无锚点分叉']] as const) {
    await conversationsApi.fork(7, entryId, title)
  }
  assert.deepEqual(takeRequests(), [
    { entryId: 3 }, { entryId: 5, title: '自定义标题' }, { entryId: 5 }, undefined, { title: '无锚点分叉' },
  ].map(body => ['/api/conversations/7/fork', body]))

  await conversationsApi.withdraw(7, 3)
  await conversationsApi.withdraw(7, 12)
  await conversationsApi.promote(7, 15)
  assert.deepEqual(takeRequests(), [
    ['/api/conversations/7/withdraw', { submissionId: 3, requireDirectHuman: true }],
    ['/api/conversations/7/withdraw', { submissionId: 12, requireDirectHuman: true }],
    ['/api/conversations/7/promote', { submissionId: 15, requireDirectHuman: true }],
  ])

  const badIds = ['abc', '0', '-3', '', Number.NaN, '3oops', '1.5', '1e2', ' 3', '3 ', String(Number.MAX_SAFE_INTEGER + 1), Number.MAX_SAFE_INTEGER + 1]
  for (const bad of badIds) {
    await assert.rejects(async () => conversationsApi.fork(7, bad as number),
      (err: unknown) => err instanceof ApiClientError && err.code === 'validation_error' && err.status === 400)
  }
  assert.equal(calls.length, 0)

  await conversationsApi.rewrite(7, { text: '改写后', entryId: 2, expectedStateSeq: 1 })
  await conversationsApi.submitInput(7, { text: '普通' })
  await conversationsApi.submitInput(7, { text: '询问策略', whenPendingAsk: 'reject' })
  assert.deepEqual(takeRequests(), [
    ['/api/conversations/7/rewrite', { text: '改写后', entryId: 2, expectedStateSeq: 1 }],
    ['/api/conversations/7/input', { text: '普通' }],
    ['/api/conversations/7/input', { text: '询问策略', whenPendingAsk: 'reject' }],
  ])

  for (const [query, suffix] of [
    [{ profileId: 'assistant', status: 'working', ownedBy: 'helmx', level: 'all' }, '?profileId=assistant&status=working&ownedBy=helmx&level=all'],
    [{ parentConversationId: 7, tag: 'review', ownedBy: 'human' }, '?tag=review&ownedBy=human&parentConversationId=7'],
    [{ ownedBy: 'all' }, '?ownedBy=all'], [undefined, ''], [{ level: 'top' }, '?level=top'],
    [{ level: 'all', cursor: 'page2' }, '?level=all&cursor=page2'],
  ] as const) {
    await coreRpc.call('conversations.list', query)
    assert.deepEqual(takeRequests(), [[`/api/conversations${suffix}`, undefined]])
  }

  await assetsApi.refreshModels()
  await assetsApi.refreshModels(['magpie'])
  await assetsApi.refreshModels(undefined, { force: true })
  await assetsApi.refreshModels(['magpie', 'openrouter'], { force: true })
  await assetsApi.refreshModels(['magpie'], { force: false })
  assert.deepEqual(takeRequests(), [
    undefined, { providers: ['magpie'] }, { force: true }, { providers: ['magpie', 'openrouter'], force: true }, { providers: ['magpie'], force: false },
  ].map(body => ['/api/models/refresh', body]))
})

test('collectToolCallsByName、createTimelineToolCallsStore 与大批量/重复 callId 配对', () => {
  const byName = collectToolCallsByName(buildTimelineItems([
    humanEntry(1, '开始'),
    assistantEntry(2, [toolCall('call_1', 'subagent', { prompt: '首次派生' }), toolCall('bash_1', 'bash', { command: 'ls' })]),
    toolRes(3, 'call_1', 'subagent', { text: '首战告捷大正文', details: { execution: { conversationId: 42 } } }),
    toolRes(4, 'bash_1', 'bash', { text: 'file-list', details: { exitCode: 0 } }),
    assistantEntry(5, [{ type: 'text', text: '继续深挖' }]),
    humanEntry(6, '续接 42'),
    assistantEntry(7, [toolCall('call_2', 'subagent', { prompt: '继续', resume: 42 })]),
    toolRes(8, 'call_2', 'subagent', { text: '第二轮完成', details: { execution: { conversationId: 42 } } }),
    humanEntry(9, '再续接 42 并派生 43'),
    assistantEntry(10, [toolCall('call_3', 'subagent', { prompt: '再继续', resume: '42' }), toolCall('call_4', 'subagent', { prompt: '新任务' })]),
    toolRes(11, 'call_3', 'subagent', { text: '第三轮完成', details: { execution: { conversationId: 42 } } }),
    toolRes(12, 'call_4', 'subagent', { text: '新会话完成', details: { execution: { conversationId: 43 } } }),
  ]))
  const sub = byName.get('subagent') ?? []
  const bash = byName.get('bash') ?? []
  assert.deepEqual(sub.map((c) => c.callId), ['call_1', 'call_2', 'call_3', 'call_4'])
  assert.deepEqual(sub.map((c) => c.index), [0, 2, 3, 4])
  assert.ok(sub.every((c) => c.toolName === 'subagent' && c.status === 'done'))
  assert.deepEqual([sub[0]!.presentationMeta, sub[2]!.presentationMeta, sub[3]!.presentationMeta],
    [{ execution: { conversationId: 42 } }, { execution: { conversationId: 42 } }, { execution: { conversationId: 43 } }])
  assert.deepEqual([sub[1]!.input, sub[2]!.input], [{ prompt: '继续', resume: 42 }, { prompt: '再继续', resume: '42' }])
  for (const c of [...sub, ...bash]) assert.ok(!('result' in c) && !('resultTruncation' in c))
  assert.deepEqual(bash.map((c) => ({ callId: c.callId, index: c.index })), [{ callId: 'bash_1', index: 1 }])

  const skipped = collectToolCallsByName(buildTimelineItems([
    assistantEntry(1, [{ type: 'toolCall', name: 'bash', arguments: { command: 'no-id' } }, { type: 'toolCall', id: '', name: 'bash', arguments: { command: 'empty-id' } }, toolCall('c-fold-1', 'bash', { command: 'ls' }), toolCall('c-fold-2', 'read', { file_path: '/x' })]),
    toolRes(2, 'c-fold-1', 'bash', { text: 'ok' }), toolRes(3, 'c-fold-2', 'read', { text: '内容' }),
  ]))
  assert.deepEqual([skipped.get('bash')?.map((c) => c.callId), skipped.get('read')?.map((c) => c.callId), skipped.get('read')?.[0]?.index], [['c-fold-1'], ['c-fold-2'], 1])

  // createTimelineToolCallsStore 精细订阅
  const baseEntries: ConversationEntry[] = [humanEntry(1, '开始'), assistantEntry(2, [toolCall('sub_1', 'subagent', { prompt: '派生' })]), toolRes(3, 'sub_1', 'subagent', { text: '完成', details: { execution: { conversationId: 42 } } })]
  const store = createTimelineToolCallsStore(collectToolCallsByName(buildTimelineItems(baseEntries)))
  const initialSub = store.getSnapshot('subagent')
  const emptySnap = store.getSnapshot('bash')
  assert.ok(initialSub.length === 1 && Object.isFrozen(initialSub) && emptySnap.length === 0 && Object.isFrozen(emptySnap) && store.getSnapshot('read') === emptySnap)
  let subNotifies = 0
  let bashNotifies = 0
  const unsubSub = store.subscribe('subagent', () => { subNotifies += 1 })
  const unsubBash = store.subscribe('bash', () => { bashNotifies += 1 })

  assert.equal(store.update(collectToolCallsByName(buildTimelineItems(baseEntries, { working: true, live: { conversationId: 1, updatedAt: 100, text: '正在执行命令…', tools: [{ callId: 'bash_1', toolName: 'bash', status: 'running', input: { command: 'ls' } }] } }))), true)
  assert.ok(store.getSnapshot('subagent') === initialSub)
  assert.deepEqual([subNotifies, bashNotifies, store.getSnapshot('bash').length], [0, 1, 1])

  const bashBefore = store.getSnapshot('bash')
  const withPersistedBash = [...baseEntries, assistantEntry(4, [toolCall('bash_1', 'bash', { command: 'ls' })])]
  const liveBash = (updatedAt: number, text: string) => ({ working: true, live: { conversationId: 1, updatedAt, text, tools: [{ callId: 'bash_1', toolName: 'bash', status: 'running' as const }] } })
  assert.equal(store.update(collectToolCallsByName(buildTimelineItems(withPersistedBash, liveBash(101, '增量 1')))), true)
  const bashAfter = store.getSnapshot('bash')
  assert.notEqual(bashAfter, bashBefore)
  assert.equal(store.update(collectToolCallsByName(buildTimelineItems(withPersistedBash, liveBash(102, '增量 2')))), false)
  assert.ok(store.getSnapshot('bash') === bashAfter)
  assert.deepEqual([subNotifies, bashNotifies], [0, 2])

  const withSecondSub = [...withPersistedBash, assistantEntry(5, [toolCall('sub_2', 'subagent', { prompt: '第二轮', resume: 42 })])]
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

  // 80 条乱序 toolResult + 孤儿
  const count = 80
  const calls = Array.from({ length: count }, (_, i) => toolCall(`call_${i}`, i % 2 === 0 ? 'read' : 'bash', { idx: i }))
  const results = Array.from({ length: count }, (_, k) => {
    const i = count - 1 - k
    return toolRes(100 + i, `call_${i}`, i % 2 === 0 ? 'read' : 'bash', { text: `out-${i}`, isError: i === 5, durationMs: i * 10, details: { idx: i } })
  })
  results.push(toolRes(999, 'orphan_call', 'bash', { text: 'orphan-out', details: { orphan: true } }))
  const bulkTraces = collectToolTraces(buildTimelineItems([assistantEntry(1, calls), ...results]))
  assert.equal(bulkTraces.length, count + 1)
  for (let i = 0; i < count; i++) {
    const tr = bulkTraces[i]!
    assert.deepEqual([tr.callId, tr.resultText, tr.status, tr.isError, tr.durationMs, tr.presentationMeta],
      [`call_${i}`, `out-${i}`, i === 5 ? 'error' : 'done', i === 5, i * 10, { idx: i }])
  }
  assert.deepEqual([bulkTraces[count]!.callId, bulkTraces[count]!.resultText, bulkTraces[count]!.presentationMeta], ['orphan_call', 'orphan-out', { orphan: true }])

  // 重复 callId 倒序配对 + live 正向合并
  const dupTraces = collectToolTraces(buildTimelineItems([
    assistantEntry(1, [toolCall('dup', 'bash', { seq: 1 }), toolCall('dup', 'bash', { seq: 2 }), toolCall('live_done', 'bash', { seq: 3 }), toolCall('live_pending', 'bash', { seq: 4 })]),
    toolRes(3, 'dup', 'bash', { text: 'res-for-second', details: { matched: 2 } }),
    toolRes(4, 'dup', 'bash', { text: 'res-for-first', details: { matched: 1 } }),
    toolRes(5, 'live_done', 'bash', { text: 'already-done' }),
  ], {
    working: true,
    live: {
      conversationId: 1, text: '', updatedAt: 200,
      tools: [
        { callId: 'live_done', toolName: 'bash', status: 'running', result: 'stale-live' },
        { callId: 'live_pending', toolName: 'bash', status: 'running', input: { seq: 999 }, result: 'streaming-out' },
        { callId: 'live_only', toolName: 'read', status: 'running', input: { path: '/a.ts' } },
        { callId: 'live_only', toolName: 'read', status: 'error', result: 'boom' },
      ],
    },
  }))
  assert.deepEqual(dupTraces.map((t) => t.callId), ['dup', 'dup', 'live_done', 'live_pending', 'live_only'])
  assert.deepEqual([dupTraces[0]!.resultText, dupTraces[0]!.presentationMeta], ['res-for-first', { matched: 1 }])
  assert.deepEqual([dupTraces[1]!.resultText, dupTraces[1]!.presentationMeta], ['res-for-second', { matched: 2 }])
  assert.deepEqual([dupTraces[2]!.status, dupTraces[2]!.resultText], ['done', 'already-done'])
  assert.deepEqual([dupTraces[3]!.status, dupTraces[3]!.input, dupTraces[3]!.resultText], ['running', { seq: 4 }, 'streaming-out'])
  assert.deepEqual([dupTraces[4]!.status, dupTraces[4]!.isError, dupTraces[4]!.resultText], ['error', true, 'boom'])
})

test('collectSubtreeIds、archive-ops 与 bulk-delete-ops 契约', async () => {
  const mk = (id: number, parentConversationId?: number) => makeConversation(id, parentConversationId !== undefined ? { parentConversationId } : {})
  const convs = [mk(1), mk(11, 1), mk(12, 1), mk(111, 11), mk(9)]
  assert.deepEqual([...collectSubtreeIds(convs, 1)].sort((a, b) => a - b), [1, 11, 12, 111])
  assert.deepEqual([...collectSubtreeIds(convs, 11)], [11, 111])
  assert.deepEqual([...collectSubtreeIds(convs, 9)], [9])
  assert.deepEqual([...collectSubtreeIds([mk(1, 11), mk(11, 1), mk(111, 11)], 1)].sort((a, b) => a - b), [1, 11, 111])

  const archiveConv = (id: number, tags: string[] = []): Pick<ConversationSummary, 'id' | 'tags' | 'stateChangeSeq'> => ({ id, tags, stateChangeSeq: 1 })
  const reqs: Array<{ url: string; method: string; body: unknown }> = []
  await withFetchStub(async (input, init) => {
    const url = String(input)
    reqs.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (url.endsWith('/bulk-delete')) return jsonOk({ deleted: [7, 9], failures: [{ id: 1, code: 'conversation_managed_by_plugin', message: 'managed by builtin:swarm' }] })
    if (url.endsWith('/2')) return jsonOk({ error: { code: 'conflict', message: '会话正在更新' } }, 409)
    return jsonOk({ id: url.endsWith('/1') ? 1 : 7, tags: [ARCHIVED_TAG], stateChangeSeq: 2 })
  }, async () => {
    await patchConversationArchived(archiveConv(7, ['keep']), true)
    await patchConversationArchived(archiveConv(7, ['keep', ARCHIVED_TAG]), false)
    assert.deepEqual(reqs.slice(0, 2), [
      { url: '/api/conversations/7', method: 'PATCH', body: { tags: ['keep', ARCHIVED_TAG] } },
      { url: '/api/conversations/7', method: 'PATCH', body: { tags: ['keep'] } },
    ])

    const { outcome, succeeded } = await patchConversationsArchivedDetailed([archiveConv(1), archiveConv(2)], true)
    assert.deepEqual(outcome, { attempted: 2, fulfilled: 1, rejected: 1, firstError: '会话正在更新' })
    assert.deepEqual(succeeded.map((c) => c.id), [1])
    assert.deepEqual(archiveBatchNotice(true, outcome, enT), {
      type: 'notification', level: 'warning', title: 'Bulk Archive partially failed', body: '1 succeeded, 1 failed\n会话正在更新',
    })

    const delOutcome = await bulkDeleteConversations([7, 9, 1])
    assert.deepEqual(delOutcome, { attempted: 3, deleted: 2, failed: 1, firstError: 'conversation_managed_by_plugin: managed by builtin:swarm' })
    const delReq = reqs.at(-1)!
    assert.ok(delReq.method === 'POST' && delReq.url.endsWith('/api/conversations/bulk-delete'))
    assert.deepEqual(delReq.body, { ids: [7, 9, 1] })
    assert.deepEqual(bulkDeleteNotice(delOutcome, enT), {
      type: 'notification', level: 'warning', title: 'Bulk delete partially failed', body: '2 succeeded, 1 failed\nconversation_managed_by_plugin: managed by builtin:swarm',
    })
    assert.deepEqual(bulkDeleteNotice({ attempted: 2, deleted: 2, failed: 0 }, enT), {
      type: 'notification', level: 'success', title: 'Deleted 2 conversations',
    })
    assert.equal(bulkDeleteNotice({ attempted: 1, deleted: 0, failed: 1, firstError: 'not_found: gone' }, enT).level, 'error')
  })
})

test('bulk-delete 汇总各批失败，中断批结果未知，后续批不发送也不计入失败', async () => {
  const ids = Array.from({ length: 2001 }, (_, i) => i + 1)
  const requests: Array<{ ids: number[]; expectedArchived?: boolean }> = []
  await withFetchStub(async (_, init) => {
    const batch = JSON.parse(String(init?.body))
    requests.push(batch)
    if (requests.length === 2) throw new Error('connection lost')
    return jsonOk({ deleted: batch.ids.slice(1), failures: [{ id: batch.ids[0], code: 'archive_state_conflict', message: 'restored' }] })
  }, async () => {
    const interrupted = await bulkDeleteConversations(ids, true)
    assert.deepEqual(requests, [{ ids: ids.slice(0, 1000), expectedArchived: true }, { ids: ids.slice(1000, 2000), expectedArchived: true }])
    assert.deepEqual(interrupted, {
      attempted: 2000, deleted: 999, failed: 1, firstError: 'archive_state_conflict: restored',
      interruption: { unknown: 1000, skipped: 1, error: 'connection lost' },
    })
    const notice = bulkDeleteNotice(interrupted, enT)
    assert.equal(notice.level, 'warning')
    assert.equal(notice.body, '999 succeeded, 1 failed\nResult unknown (1000)\nNot sent (1)\narchive_state_conflict: restored\nconnection lost')
    const partial = await bulkDeleteConversations([...ids, 1], false)
    assert.deepEqual(partial, { attempted: 2001, deleted: 1998, failed: 3, firstError: 'archive_state_conflict: restored' })
    assert.ok(requests.slice(2).every(batch => batch.expectedArchived === false))
    assert.deepEqual(requests.slice(2).flatMap(batch => batch.ids), ids)
  })

  await withFetchStub(async () => jsonOk({ deleted: [1, 1], failures: [] }), async () => {
    const incomplete = await bulkDeleteConversations([1, 2])
    assert.equal(incomplete.interruption?.unknown, 2)
    assert.equal(incomplete.deleted, 0)
    assert.equal(bulkDeleteNotice(incomplete, enT).level, 'error')
  })
})

test('排队插话和插件卡片沿用同一输入身份，落库后移除预览标记和重复队列项', () => {
  const data = {
    id: 'q', text: 'note', origin: 'human' as const, createdAt: 123, meta: { renderer: 'note' },
    channel: { pluginId: 'demo', senderName: 'X' }, references: [{ provider: 'demo', id: 'doc', label: 'Doc' }],
    attachments: [{ id: 'file', name: 'note.txt', mimeType: 'text/plain', size: 12 }],
  }
  const preview = { ...data, mode: 'steer' as const, submissionId: 7, truncated: true as const }
  const live = { conversationId: 1, updatedAt: 456, text: '', tools: [], queuedInputs: [preview, preview] }
  const committed = [entry(8, 'helmx.input', { createdAt: 400, data: { ...data, whenBusy: 'steer' } })]
  const note = { pluginId: 'demo', spec: { id: 'note', matchMeta: { renderer: 'note' } } }
  for (const timelineRenderers of [[], [note]]) {
    const [before] = buildTimelineItems([], { live, timelineRenderers })
    const [after] = buildTimelineItems(committed, { timelineRenderers })
    assert.deepEqual(buildTimelineItems([], { live, timelineRenderers }), [before])
    assert.deepEqual(buildTimelineItems(committed, { live, timelineRenderers }), [after])
    assert.ok(before?.kind === 'human' || before?.kind === 'plugin-card')
    assert.ok(after?.kind === 'human' || after?.kind === 'plugin-card')
    assert.deepEqual([before.key, before.queuedTruncated, before.queuedSubmissionId, before.entryId], [after.key, true, 7, undefined])
    assert.deepEqual([after.queuedMode, after.queuedTruncated, after.entryId], [undefined, undefined, 8])
    if (before.kind === 'plugin-card') {
      assert.ok(after.kind === 'plugin-card')
      assert.deepEqual(before.entry.data, after.entry.data)
    } else {
      assert.ok(after.kind === 'human')
      for (const field of ['origin', 'channel', 'meta', 'createdAt', 'attachments', 'references'] as const) assert.deepEqual(before[field], after[field])
    }
  }
})
