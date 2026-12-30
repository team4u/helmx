import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry, ConversationLive, ExternalTurnTrace } from '@helmx/protocol'
import { activityExcerpt, commandProgress, recentProcessRows, selectConversationActivity } from '../src/conversation/conversation-activity-model.js'
import { toolPlacement } from '../src/conversation/tool-placement.js'
import { buildTimelineItems, type AssistantResponse, type AssistantSegment, type AssistantTurn, type ToolTrace } from '../src/conversation/timeline-model.js'
import type { QualifiedToolView } from '../src/conversation/timeline-plugins.js'
import { nativeToolSummary, toolLinePresentation } from '../src/conversation/tool-line.js'
import { presentAssistantTurn, resolveTurnDetail, summarizeProcess } from '../src/conversation/turn-presentation.js'
import { appliedDiffTotals, collectTurnChanges, computeCompactFileLabels, splitFilePathParts, summarizeTurnTouchedFiles, type TurnTouchedFile } from '../src/conversation/turn-touched-files.js'

const trace = (overrides: Partial<ToolTrace> = {}): ToolTrace => ({ key: 't', toolName: 'read', status: 'done', isError: false, ...overrides })
const validEditMeta = (added: number, removed: number) => ({
  path: '/repo/src/a.ts', nodeId: 'local', replaced: true,
  diff: {
    rows: [
      ...Array.from({ length: added }, (_, i) => ({ kind: 'add', newLine: i + 1, text: `+${i}` })),
      ...Array.from({ length: removed }, (_, i) => ({ kind: 'remove', oldLine: i + 1, text: `-${i}` })),
    ],
    addedLines: added, removedLines: removed, firstChangedLine: 1, truncated: false,
  },
})

test('插件声明行的来源和优先级，宿主只读取公开字段，模型与强度始终取自同一来源', () => {
  const view: QualifiedToolView = { pluginId: 'demo', spec: { id: 'job', toolNames: ['job'], actionId: 'start',
    title: { en: 'Dispatch', 'zh-CN': '派工' }, line: [
      { source: 'meta', summary: 'result', model: 'engine', thinkingLevel: 'mode' },
      { source: 'input', summary: 'caption', model: 'requested', thinkingLevel: 'level' },
      { source: 'input', summary: 'recipient' },
    ] } }
  const args = { caption: 'Review', requested: 'provider/agent', level: 'high', input: { caption: 'nested' }, prompt: 'private' }
  for (const toolName of ['job', 'mcp__helmx__job', 'run_action', 'helmx_action', 'mcp__helmx__helmx_action']) {
    const input = toolName.endsWith('job') ? args : { actionId: 'demo.start', input: args }
    const tool = trace({ toolName, toolView: view, input })
    assert.deepEqual(toolLinePresentation(tool, 'zh-CN'), {
      title: '派工', summary: 'Review', icon: 'check', error: false, spinning: false,
      badge: { model: 'provider/agent', thinkingLevel: 'high' },
    })
    const result = toolLinePresentation({ ...tool, presentationMeta: { engine: 'provider/other', result: { en: 'Complete', 'zh-CN': '完成' } } }, 'en')
    assert.deepEqual(result.badge, { model: 'provider/other', thinkingLevel: undefined })
    assert.equal(result.summary, 'Complete')
  }
  for (const toolName of ['run_action', 'helmx_action', 'mcp__helmx__helmx_action']) {
    const input = { actionId: 'demo.inspect', input: args }
    assert.equal(toolLinePresentation(trace({ toolName, input }), 'en').summary, input.actionId)
  }
  for (const envelope of [{ actionId: 'other.start' }, { actionId: 'demo.start', discover: true }, { actionId: 'demo.start', describe: true }]) {
    const call = trace({ toolName: 'run_action', toolView: view, input: { ...envelope, input: args } })
    const line = toolLinePresentation(call, 'en')
    assert.equal(line.badge, undefined)
    assert.notEqual(line.summary, 'Review')
  }
  const render = (input: unknown) => toolLinePresentation(trace({ toolName: 'job', toolView: view, input }), 'en')
  assert.deepEqual(render({ requested: '{{HX_MODEL_1234abcd}}' }).badge, { model: '{{HX_MODEL_1234abcd}}', thinkingLevel: undefined })
  assert.equal(render({ recipient: 7 }).summary, '#7')
  assert.equal(render({ prompt: 'private', script: 'secret' }).summary, '')
  assert.equal(render(Object.create(args)).summary, '')
})

test('工具行标题按声明顺序严格匹配，只有已结算的决定能覆盖标题并提升位置', () => {
  const view: QualifiedToolView = { pluginId: 'demo', spec: { id: 'job', toolNames: ['job'], title: 'Job', line: [
    { source: 'meta', titleBy: [{ field: 'mode', equals: 'review', title: 'Review' }], outcome: 'choice' },
    { source: 'input', titleBy: [{ field: 'publish', equals: false, title: 'Draft' }] },
  ] } }
  const render = (input: unknown, presentationMeta?: Record<string, unknown>, isError = false) => {
    const tool = trace({ toolName: 'job', toolView: view, input, presentationMeta, isError })
    return [toolLinePresentation(tool, 'en').title, toolPlacement(tool)]
  }
  const draft = { publish: false }
  assert.deepEqual(render(draft), ['Draft', 'step'])
  assert.deepEqual(render({ publish: 'false' }), ['Job', 'step'])
  assert.deepEqual(render(Object.create(draft)), ['Job', 'step'])
  assert.deepEqual(render(draft, { mode: 'review' }), ['Review', 'step'])
  assert.deepEqual(render(draft, { choice: 'Accepted' }), ['Accepted', 'decision'])
  assert.deepEqual(render(draft, { choice: 'Accepted' }, true), ['Draft', 'step'])
})

test('第三方工具字段与原生调用重名也不能触发命令输出、路径、派工摘要或模型徽标', () => {
  const input = { command: 'echo test', path: 'private.txt', file_path: 'private', agentType: 'demo', label: 'hidden',
    title: 'private', targetConversationId: 8, model: 'provider/agent', effort: 'high', query: 'private' }
  const tool = trace({ toolName: 'arbitrary', input, presentationMeta: input, status: 'running', resultText: 'Tests 42 passed' })
  for (const toolView of [undefined, { pluginId: 'demo', spec: { id: 'job', title: 'Job', toolNames: ['arbitrary'] } }]) {
    const call = { ...tool, toolView }
    const line = toolLinePresentation(call, 'en')
    assert.deepEqual([line.summary, line.badge, commandProgress(call, 2)], ['', undefined, []])
  }
})

test('Step summaries prefer a settled choice and never expose input prose or inherited metadata', () => {
  const spec = { id: 'approval', toolNames: ['approve'], line: [{ source: 'meta' as const, summary: 'summary', outcome: 'choice' }] }
  const tool = trace({ toolName: 'approve', toolView: { pluginId: 'demo', spec }, input: { prompt: 'private' },
    presentationMeta: { choice: { en: 'Accepted', 'zh-CN': '已批准' }, summary: 'Review' } })
  const fold = (value: ToolTrace) => toolPlacement(value) === 'step'
  assert.equal(fold(tool), false)
  assert.equal(toolLinePresentation(tool, 'zh-CN').title, '已批准')
  for (const summary of ['Token refresh', 'token=private', 'token={{HX_API_KEY_1234abcd}}', 'token=[REDACTED]']) {
    const line = toolLinePresentation({ ...tool, presentationMeta: { ...tool.presentationMeta, summary } }, 'en')
    assert.deepEqual([line.title, line.summary], ['Accepted', summary])
  }
  for (const partial of [{ status: 'running' }, { isError: true }, { status: 'unknown' }] as const) {
    assert.equal(fold({ ...tool, ...partial }), true)
    assert.equal(toolLinePresentation({ ...tool, ...partial }, 'en').summary, 'Review')
  }
  for (const presentationMeta of [Object.create(tool.presentationMeta!), { choice: '  ', summary: {} }, { choice: { en: 'ok', unknown: true } }]) {
    assert.equal(fold({ ...tool, presentationMeta }), true)
    assert.equal(toolLinePresentation({ ...tool, presentationMeta }, 'en').summary, '')
  }
})

test('本轮变更和按轮检视共享成功回执，跨库同名文档与工作区文件保持独立', () => {
  const pluginId = 'example:docs'
  const views: QualifiedToolView[] = (['edit', 'create'] as const).map(change => ({ pluginId,
    spec: { id: change, actionId: change, toolNames: [`doc_${change}`], change } }))
  const path = 'src/a.ts'
  const reference = { provider: pluginId, kind: 'document', id: 'one', label: 'a.ts', hint: 'alpha' }
  const edit = { path, reference, replaced: true, diff: validEditMeta(3, 1).diff }
  const commands = [
    ['run_action', { actionId: `${pluginId}.create` }, { reference, path, openInWorkbench: false }],
    ['run_action', { actionId: `${pluginId}.edit` }, edit],
    ['mcp__helmx__doc_edit', {}, edit],
    ['doc_edit', {}, { ...edit, reference: { ...reference, hint: 'beta', id: 'two' } }],
    ['doc_edit', {}, { ...edit, replaced: false }],
    ['doc_edit', {}, { ...edit, reference: { ...reference, provider: 'different' } }],
    ['edit', { path }, validEditMeta(1, 2)],
  ] as const
  const entries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: 'Change documents', origin: 'human' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: commands.map(([name, args], i) =>
      ({ type: 'toolCall', name, id: `c${i}`, arguments: args })) }] },
    ...commands.map(([toolName, , details], i) => ({ id: 3 + i, kind: 'pi.tool-result', model: [
      { role: 'toolResult', toolName, toolCallId: `c${i}`, details, content: [] },
    ] })),
    { id: 11, kind: 'helmx.input', data: { text: 'Discard', origin: 'human' } },
    { id: 12, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'edit', details: validEditMeta(9, 8) }] },
    { id: 13, kind: 'helmx.rewind', data: { fromEntryId: 11, throughEntryId: 12 } },
  ]
  const project = (toolViews?: QualifiedToolView[]) => collectTurnChanges(buildTimelineItems(entries, { toolViews }), { conversationId: 8, conversationCwd: '/repo' })
  const groups = project(views)
  assert.equal(groups.length, 1)
  const group = groups[0]!
  assert.deepEqual([group.turnEntryId, group.promptPreview, group.additions, group.deletions], [2, 'Change documents', 10, 5])
  assert.deepEqual(group.files.map(file => [file.displayPath, file.kind, file.edits?.length]), [
    ['alpha · src/a.ts', 'create', 2], ['beta · src/a.ts', 'edit', 1], ['src/a.ts', 'edit', 1],
  ])
  assert.equal(new Set(group.files.map(file => file.key)).size, 3)
  assert.deepEqual(project()[0]!.files.map(file => file.key), [path])
})

test('applied diffs count successful edits only', () => {
  const editStats = appliedDiffTotals([
    trace({ key: 'e1', toolName: 'edit', presentationMeta: validEditMeta(4, 1) }),
    trace({ key: 'e2', toolName: 'edit', status: 'error', isError: true, presentationMeta: validEditMeta(99, 99) }),
  ])
  assert.ok(editStats?.diffAddedLines === 4 && editStats.diffRemovedLines === 1)
})

const text = (key: string, value: string, state: AssistantResponse['state'] = 'settled'): AssistantSegment =>
  ({ kind: 'text', key, text: value, response: { state } })

test('presentAssistantTurn separates process text and final answer while preserving failure and live guards', () => {
  const steps = (key: string, status: ToolTrace['status'] = 'done'): AssistantSegment => ({
    kind: 'tool', key, tool: trace({ key, status }),
  })
  const failure: AssistantSegment = { kind: 'failure', key: 'failure:3', attempts: [{ key: 'attempt:3', message: 'Provider finish_reason: error' }] }
  const work = [text('intro', '先检查', 'tool'), steps('work')]
  const answer = text('answer', '完成结果')
  const mixed = { ...reply, key: 'turn:mixed', segments: [...work, answer] }
  const recovered = { ...mixed, segments: [failure, ...mixed.segments] }
  const plain = text('answer', '答案')
  const partial = text('partial', '半截输出', 'failed')
  for (const [turn, process, visible, state] of [
    [{ ...reply, key: 'turn:plain', entryIds: [1], segments: [plain] }, [], [plain], 'complete'],
    [mixed, work, [answer], 'complete'],
    [{ ...reply, key: 'turn:failed', entryIds: [3], segments: [partial, failure] }, [partial, failure], [], 'empty'],
    [recovered, [failure, ...work], [answer], 'complete'],
    [{ ...recovered, live: true }, [failure, ...work], [answer], 'complete'],
  ] satisfies [AssistantTurn, AssistantSegment[], AssistantSegment[], string][]) {
    const view = presentAssistantTurn(turn)
    assert.deepEqual([view.process, view.answer, view.answerState], [process.map(b => b.kind === 'tool' ? { ...b, placement: 'step' } : b), visible, state], turn.key)
  }

  const live = presentAssistantTurn({ ...mixed, live: true })
  assert.equal(live.processState, 'running')
  assert.equal(live.copyText, '完成结果')
  assert.equal(presentAssistantTurn(mixed, { blocked: true }).processState, 'blocked')
  assert.equal(presentAssistantTurn(mixed).processState, 'settled')
  assert.equal(presentAssistantTurn({ ...mixed, interrupted: true }).answerState, 'interrupted')
  assert.deepEqual(presentAssistantTurn({ ...mixed, isFinalChunk: false }).answer, [])
  assert.deepEqual(presentAssistantTurn({ ...mixed, live: true, segments: [text('intro', '阶段', 'tool'), steps('running', 'running'), text('live', '暂定', 'streaming')] }).answer, [])
  assert.deepEqual(presentAssistantTurn(mixed, { blocked: true }).answer, [])
})

const cardView = (name: string, placement: 'answer' | 'after-answer'): QualifiedToolView => ({
  pluginId: 'demo', spec: { id: name, toolNames: [name], placement, client: { module: 'index.tsx', export: 'Card' } },
})
const chart = cardView('chart', 'answer')
const offer = cardView('offer', 'after-answer')
const card = (key: string, view = chart, overrides: Partial<ToolTrace> = {}): AssistantSegment => ({
  kind: 'tool', key, tool: trace({ key, toolName: view.spec.toolNames[0]!, toolView: view, ...overrides }),
})
const reply: AssistantTurn = { kind: 'assistant', key: 'reply', entryIds: [2], live: false, segments: [] }

const textBlock = (text: string) => ({ type: 'text' as const, text })
const thought = { type: 'thinking' as const, thinking: '思'.repeat(68) }
const assistant = (id: number, content: unknown[], stopReason = 'stop'): ConversationEntry => ({
  id, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason, content }],
})
const present = (entries: ConversationEntry[], options?: Parameters<typeof buildTimelineItems>[1]) =>
  presentAssistantTurn(buildTimelineItems(entries, options).findLast(item => item.kind === 'assistant')!)

test('#258140 最终回复以 68 字思考收尾，13734 字正文不被折叠，卡片与普通工具不影响归属', () => {
  const body = '# 结论\n'.padEnd(13_734, '文')
  const final = assistant(259354, [textBlock(body), thought])
  const tools = ['present_visual', 'bash'].flatMap((name, i) => [
    assistant(10 + i * 2, [textBlock('正在核对'), { type: 'toolCall', name, id: name }], 'toolUse'),
    { id: 11 + i * 2, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: name, toolName: name, content: 'ok' }] },
  ])
  for (const prefix of [[], tools]) {
    const view = present([...prefix, final], { toolViews: [cardView('present_visual', 'answer')] })
    assert.deepEqual(view.answer.map(b => b.kind), prefix.length ? ['tool', 'text'] : ['text'])
    assert.equal(view.copyText.length, 13_734)
    assert.equal(view.copyText, body)
    assert.equal(view.answerState, 'complete')
    assert.equal(view.process.at(-1)?.kind, 'thinking')
    assert.ok(!view.process.some(b => b.kind === 'text' && b.text === body))
  }
})

test('同一回复任意插入思考不改变 Markdown、复制或文本顺序，实时帧与历史重叠也只出现一次', () => {
  const parts = ['## 最', '终回答\n', '```ts\n', 'ok\n```']
  const text = parts.join('')
  for (let mask = 0; mask < (1 << (parts.length + 1)); mask++) {
    const content = parts.flatMap((part, index) => mask & (1 << index) ? [thought, textBlock(part)] : [textBlock(part)])
    if (mask & (1 << parts.length)) content.push(thought)
    const live: ConversationLive = { conversationId: 1, text, tools: [], updatedAt: 1, generation: { taskId: 1, attempt: 1, message: { content } } }
    const history = [assistant(1, content)]
    for (const view of [present([], { live }), present(history, { live }), present(history)]) {
      assert.deepEqual(view.answer.map(b => b.kind === 'text' && b.text), [text], `mask=${mask}`)
      assert.equal(view.copyText, text)
      assert.equal(view.process.length, content.length - parts.length)
      assert.ok(view.process.every(b => b.kind === 'thinking'))
    }
  }
})

test('实时回复允许重复工具阶段的文字，重连时整条消息去重，不受分块和并行回执顺序影响', () => {
  const calls = ['a', 'b'].map(id => ({ type: 'toolCall', id, name: 'read' }))
  const start = assistant(1, [textBlock('相同文字'), ...calls], 'toolUse')
  const results = calls.map(({ id }, i) => ({ id: 2 + i, kind: 'pi.tool-result', model: [
    { role: 'toolResult', toolCallId: id, toolName: 'read', content: 'ok' },
  ] }))
  const text = '相同文字的结论'
  const end = assistant(4, [textBlock(text), thought])
  const live: ConversationLive = { conversationId: 1, text, tools: [], updatedAt: 1,
    generation: { taskId: 1, attempt: 1, message: { content: [textBlock('相同文字'), textBlock('的结论'), thought] } } }
  for (const order of [results, results.toReversed()]) {
    const history = [start, ...order]
    for (const frame of [live, { ...live, generation: undefined }]) {
      const streaming = present(history, { live: frame })
      assert.deepEqual([streaming.copyText, streaming.answerState], [text, 'provisional'])
      for (const entries of [[...history, end], [start, end, ...order], [start, end]]) {
        const settled = present(entries, { live: frame })
        assert.deepEqual([settled.copyText, settled.answerState], [text, 'complete'])
        assert.deepEqual(settled.answer, present(entries).answer)
      }
    }
  }
})

test('回答落库后忽略同任务的旧生成帧，实时工具回执仍可补全卡片', () => {
  const start = assistant(1, [{ type: 'toolCall', id: 'c', name: 'chart' }], 'toolUse')
  const end = { ...assistant(2, [textBlock('结论'), thought]), taskId: 42 }
  const live = { conversationId: 1, text: '进度结论', updatedAt: 2,
    tools: [{ toolName: 'chart', callId: 'c', status: 'done' as const }],
    generation: { taskId: 42, attempt: 1, message: { content: [textBlock('进度'), textBlock('结论')] } } }
  const view = present([start, end], { live, toolViews: [chart] })
  assert.equal(view.copyText, '结论')
  assert.deepEqual(view.answer.map(block => block.kind), ['tool', 'text'])
})

test('同一条目中分开的模型消息各自判定，后续纯思考与缺失的工具回执不能吞掉已完成回答', () => {
  const models = [
    { role: 'assistant', stopReason: 'toolUse', content: [textBlock('准备中')] },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'read' }, textBlock('仍在执行'), thought] },
    { role: 'assistant', stopReason: 'stop', content: [textBlock('结论')] },
    { role: 'assistant', stopReason: 'stop', content: [thought] },
  ]
  for (const entries of [[{ id: 1, kind: 'pi.assistant', model: models }], models.map((m, i) => ({ id: i + 1, kind: 'pi.assistant', model: [m] }))]) {
    const view = present(entries)
    assert.equal(view.copyText, '结论')
    assert.deepEqual(view.process.flatMap(b => b.kind === 'text' ? [b.text] : []), ['准备中', '仍在执行'])
    assert.equal(view.answerState, 'complete')
  }
})

test('后续工具、卡片和中止只影响各自消息，纯工具消息隔开新一轮的前缀去重', () => {
  const first = assistant(1, [textBlock('结论：已有结果')])
  const review = assistant(2, [thought])
  const live = { conversationId: 1, text: '结论：已有结果', tools: [], updatedAt: 2 }
  assert.equal(present([first, review], { live }).copyText, live.text)
  for (const name of ['chart', 'read']) {
    const entries = [first, assistant(2, [{ type: 'toolCall', id: 'c', name }], 'toolUse'),
      { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c', toolName: name, content: 'ok' }] }]
    const next = present(entries, { live: { ...live, text: '结论' }, toolViews: [chart] })
    assert.deepEqual([next.copyText, next.answerState], ['结论：已有结果\n\n结论', 'provisional'])
    for (const reason of ['aborted', 'error', 'deferred']) {
      const failed = present([...entries, assistant(4, [thought, textBlock('中断的尝试')], reason)], { toolViews: [chart] })
      assert.equal(failed.copyText, live.text)
      assert.deepEqual(failed.answer.filter(b => b.kind !== 'failure').map(b => b.kind), name === 'chart' ? ['text', 'tool'] : ['text'])
      assert.ok(failed.process.some(b => b.kind === 'text' && b.text === '中断的尝试'))
    }
  }
})

test('只保留助手角色的正文，缺少终止原因或使用未知原因时仍保留无工具的回复', () => {
  const view = present([{ id: 1, kind: 'pi.assistant', model: [
    { role: 'user', content: '用户输入' }, { role: 'toolResult', content: [textBlock('工具内容')] },
    { role: 'assistant', content: '开头' }, { role: 'assistant', stopReason: 'other', content: [textBlock('结论'), thought] },
  ] }])
  assert.equal(view.copyText, '开头\n\n结论')
  assert.equal(view.answerState, 'complete')
})

function previewProcess(segments: AssistantSegment[], limit: number) {
  const { process } = presentAssistantTurn({ ...reply, live: true, segments })
  return { rows: recentProcessRows(process, limit), count: summarizeProcess(process).toolCount }
}

test('收起时按调用顺序保留在途操作，单独的后台活动仍可展示实时输出', () => {
  const tool = (key: string, status: ToolTrace['status'], resultText?: string): AssistantSegment => ({
    kind: 'tool', key, tool: trace({ key, status, toolName: 'bash', input: { command: key }, resultText }),
  })
  const segments: AssistantSegment[] = [tool('build', 'running', 'Building 20%'), tool('read', 'done'),
    text('note', '检查进度', 'tool'), tool('test', 'error')]
  const preview = (limit: number) => previewProcess(segments, limit).rows.map(row => row.kind === 'output' ? row.toolKey + ':output' : row.key)
  assert.deepEqual(preview(1), ['build'])
  assert.deepEqual(preview(2), ['build', 'test'])
  assert.deepEqual(preview(4), ['build', 'read', 'note', 'test'])
  segments.push(tool('next', 'running'), tool('last', 'done'))
  assert.deepEqual(preview(4), ['build', 'test', 'next', 'last'])
  assert.deepEqual(preview(2), ['build', 'next'])
  assert.deepEqual(preview(1), ['next'])
  const banner = selectConversationActivity({ ...reply, segments, live: true }, undefined, 4)
  assert.deepEqual(banner.rows.map(row => row.kind), ['tool', 'output', 'tool', 'tool'])
  assert.ok(banner.current.kind === 'tool' && banner.current.tool.key === 'next')
})

test('思考与工具共用四行窗口，结算不换行，超出时优先保留运行中的命令', () => {
  const first = { key: 'a', text: 'first', active: false }
  const second = { key: 'b', text: 'second', active: true }
  const segments: AssistantSegment[] = [
    { kind: 'tool', key: 'build', tool: trace({ key: 'build', status: 'running' }) },
    { kind: 'thinking', key: 'a', thinking: first },
    { kind: 'tool', key: 'read', tool: trace({ key: 'read' }) },
    { kind: 'thinking', key: 'b', thinking: second },
  ]
  const preview = () => previewProcess(segments, 4).rows.map(row => row.key)
  assert.deepEqual(preview(), ['build', 'a', 'read', 'b'])
  second.active = false
  assert.deepEqual(preview(), ['build', 'a', 'read', 'b'])
  segments.push({ kind: 'tool', key: 'next', tool: trace({ key: 'next' }) })
  assert.deepEqual(preview(), ['build', 'read', 'b', 'next'])
  assert.equal(previewProcess(segments, 4).count, 3)
})

test('动态窗口按调用键滚动，并发和命令输出不能遮住当前命令', () => {
  const plugin = { pluginId: 'demo', spec: { id: 'phase', placement: 'log' as const, toolNames: ['sample'] } }
  const steps: AssistantSegment[] = [
    { kind: 'thinking', key: 'why', thinking: { key: 'why', text: 'private reasoning' } },
    { kind: 'tool', key: 'phase', tool: trace({ key: 'phase', toolName: 'sample', toolView: plugin, presentationMeta: { stage: '核对结果', other: 'internal' } }) },
  ]
  const segments: AssistantSegment[] = [
    text('progress', '## 最近进度\n其余内容', 'tool'),
    ...steps,
  ]
  const preview = () => previewProcess(segments, 4)
  assert.deepEqual(preview().rows.map(row => [row.key, row.kind === 'tool' ? '' : row.text]), [['progress', '最近进度'], ['why', '']])
  const run = (key: string, command: string, status: ToolTrace['status']) => {
    const tool = trace({ key, toolName: 'bash', input: { command: `cd /root/code/.helmx-worktrees/repo && ${command}` }, status })
    segments.push({ kind: 'tool', key, tool })
    return tool
  }
  run('1', 'git status', 'done'); run('2', 'git diff', 'done'); run('3', 'pnpm lint', 'done')
  const current = run('4', 'pnpm verify', 'running')
  assert.deepEqual(preview().rows.map(row => row.kind === 'tool' && nativeToolSummary(row.tool, 'compact')), ['git status', 'git diff', 'pnpm lint', 'pnpm verify'])
  assert.equal(preview().count, 5)
  current.resultText = 'initial\r20%\r40%\n\u001b[32mTests 125 passed\u001b[0m\n'
  assert.deepEqual(preview().rows.map(row => row.kind === 'tool' ? row.key : row.text), ['1', '2', '3', '4'])
  const parallel = run('5', 'pnpm build', 'running')
  run('6', 'git status', 'done')
  const live = selectConversationActivity({ ...reply, segments, live: true }, undefined, 3)
  assert.ok(live.current.kind === 'tool' && live.current.tool === parallel)
  assert.deepEqual(live.rows.map(row => row.kind === 'tool' ? row.key : row.text), ['4', 'Tests 125 passed', '5'])
  parallel.resultText = 'Building 10%'
  const background = () => selectConversationActivity({ ...reply, segments, live: true }, undefined, 4)
  const rows = () => background().rows.map(row => row.kind === 'tool' ? row.key : row.text)
  assert.deepEqual(rows(), ['4', 'Tests 125 passed', '5', 'Building 10%'])
  current.resultText = 'Tests 134 passed\n'
  assert.deepEqual(rows(), ['4', 'Tests 134 passed', '5', 'Building 10%'])
  parallel.resultText = '\n'
  const survivingKey = background().rows.find(row => row.kind === 'output')?.key
  current.resultText = 'Tests 134 passed\nTests 160 passed\n'
  assert.equal(background().rows.find(row => row.kind === 'output')?.key, survivingKey)
  assert.deepEqual(rows(), ['4', 'Tests 134 passed', 'Tests 160 passed', '5'])
  current.resultText = `SESSION_ID=${'x'.repeat(4096)} 100%\nconst done = true\nexport function checking() {}\n`
  parallel.input = { path: 'config.ts' }
  parallel.resultText = '100% private file content'
  assert.ok(!background().rows.some(row => row.kind === 'output'))
  segments.push({ kind: 'tool', key: 'failed', tool: trace({ key: 'failed', toolName: 'sample', toolView: plugin, status: 'error' }) })
  assert.equal(preview().rows.at(-1)?.key, 'failed')
  assert.equal(nativeToolSummary(trace({ input: { code: 'hidden', token: 'sensitive' } }), 'compact'), '')
  assert.equal(nativeToolSummary(trace({ toolName: 'bash', input: { command: 'wc -c header.ts' } }), 'compact'), 'wc -c header.ts')
  assert.equal(nativeToolSummary(trace({ toolName: 'bash', input: { command: 'python -c "print(123)"' } }), 'compact'), 'python -c …')
})

test('命令、活动摘要和短进度行保留服务端文本', () => {
  const resultText = 'Tests 42 passed\nChecking {{HX_API_KEY_1234abcd}}\nLoading [REDACTED]'
  for (const command of [
    "rg -n 'cookie|TOKEN|authToken' src", 'echo ${TOKEN}', "request -H 'Authorization: Bearer $TOKEN'",
    'check --token "${TOKEN:-example}"', 'run --token {{HX_API_KEY_1234abcd}}', 'run --token [REDACTED]',
  ]) {
    const tool = trace({ toolName: 'bash', input: { command }, status: 'running', resultText })
    assert.equal(nativeToolSummary(tool, 'compact'), command)
    assert.equal(toolLinePresentation(tool, 'en').summary, command)
    assert.equal(activityExcerpt(`Heading\n${command}`), command)
    assert.deepEqual(commandProgress(tool, 2).map(row => row.text), ['Checking {{HX_API_KEY_1234abcd}}', 'Loading [REDACTED]'])
  }
  const view = { pluginId: 'demo', spec: { id: 'inspect', toolNames: ['inspect'], line: [{ source: 'input' as const, summary: 'token' }] } }
  const tool = trace({ toolName: 'inspect', toolView: view, input: { token: '{{HX_API_KEY_1234abcd}}' } })
  assert.equal(toolLinePresentation(tool, 'en').summary, '{{HX_API_KEY_1234abcd}}')
})

test('连续读取同一路径的四次调用保留各自的行、顺序和结果', () => {
  const reads = Array.from({ length: 4 }, (_, i) => {
    const key = `read:${i}`
    return { kind: 'tool' as const, key, tool: trace({ key, input: { path: 'src/a.ts' }, resultText: `v${i}` }) }
  })
  const { rows } = previewProcess(reads, 4)
  assert.deepEqual(rows, reads.map(record => ({ ...record, placement: 'step' })))
})

test('图文按生成顺序混排，后续操作稳定置尾，复制所有回答文字', () => {
  const segments: AssistantSegment[] = [
    text('progress', '准备中', 'tool'), card('suggest1', offer),
    text('first', '第一段'), card('one'), card('suggest2', offer),
    text('last', '第二段'), card('two'),
  ]
  const result = presentAssistantTurn({ ...reply, segments })
  assert.deepEqual(result.process.map(b => b.key), ['progress'])
  assert.deepEqual(result.answer.map(b => b.key), ['first', 'one', 'last', 'two', 'suggest1', 'suggest2'])
  assert.equal(result.copyText, '第一段\n\n第二段')
  assert.equal(result.answerState, 'complete')
  for (const view of [chart, offer]) {
    const only = presentAssistantTurn({ ...reply, segments: [card('only', view)] })
    assert.equal(only.answerState, 'complete')
    assert.equal(only.copyText, '')
    assert.deepEqual(only.answer.map(b => b.key), ['only'])
    assert.ok(!only.process.length)
  }
})

test('成功图文后继续思考、步骤或失败重试不丢正文，后续建议不能把普通进度变成回答', () => {
  const segments: AssistantSegment[] = [
    text('intro', '开始检查', 'tool'), card('suggest', offer),
    { kind: 'tool', key: 'work', tool: trace({ key: 'work' }) },
    text('first', '第一段'), card('one'),
    text('caption', '图注'),
    { kind: 'thinking', key: 'think', thinking: { key: 'think', text: '继续' } },
    card('failed', chart, { status: 'error' }), card('invalid', offer, { isError: true }),
    { kind: 'failure', key: 'failure', attempts: [{ key: 'attempt', message: 'retry' }] },
    text('last', '第二段'),
  ]
  const result = presentAssistantTurn({ ...reply, segments })
  assert.deepEqual(result.process.map(b => b.key), ['intro', 'work', 'think', 'failed', 'invalid', 'failure'])
  assert.deepEqual(result.answer.map(b => b.key), ['first', 'one', 'caption', 'last', 'suggest'])
  assert.equal(result.copyText, '第一段\n\n图注\n\n第二段')
  assert.equal(result.answerState, 'complete')
})

test('后续工具开始执行时保留此前图文，未确认的尾部文字仍留在过程', () => {
  const segments: AssistantSegment[] = [
    text('first', '前言'), card('figure'), text('caption', '图注'),
    { kind: 'tool', key: 'work', tool: trace({ key: 'work', status: 'running' }) },
    text('last', '等待', 'streaming'),
  ]
  const result = presentAssistantTurn({ ...reply, live: true, segments })
  assert.deepEqual(result.answer.map(b => b.key), ['first', 'figure', 'caption'])
  assert.deepEqual(result.process.map(b => b.key), ['work', 'last'])
  assert.equal(result.copyText, '前言\n\n图注')
})

test('未成功卡片留在过程，等待和中止不把文字当作最终回答，成功卡片仍可访问', () => {
  for (const view of [chart, offer]) {
    for (const status of ['running', 'unknown', 'error'] as const) {
      const segments = [card('pending', view, { status })]
      const pending = presentAssistantTurn({ ...reply, segments })
      assert.equal(pending.busy, status !== 'error')
      assert.deepEqual(pending.process, [{ ...segments[0], placement: 'process' }])
      assert.deepEqual(pending.answer, [])
      assert.equal(pending.answerState, 'empty')
    }
  }
  const turn: AssistantTurn = { ...reply, segments: [card('one'), text('progress', '等待', 'streaming')] }
  for (const result of [
    presentAssistantTurn(turn, { blocked: true }), presentAssistantTurn({ ...turn, endedWithFailure: true }),
  ]) {
    assert.deepEqual(result.answer.map(b => b.key), ['one'])
    assert.deepEqual(result.process.map(b => b.key), ['progress'])
    assert.equal(result.copyText, '')
    assert.equal(result.answerState, 'empty')
  }
  const interrupted = presentAssistantTurn({ ...turn, interrupted: true })
  assert.equal(interrupted.answerState, 'interrupted')
  assert.deepEqual(interrupted.answer.map(b => b.key), ['one'])
  assert.equal(interrupted.copyText, '')
})

test('原生调用从执行中到结果落库只展示一次，阶段文字保持在过程，成功卡片不被并入任务批次', () => {
  const toolViews = [cardView('subagent', 'answer')]
  const entry: ConversationEntry = { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
    { type: 'text', text: '检查中' },
    ...['one', 'two'].map(id => ({ type: 'toolCall', id, name: 'subagent', arguments: {} })),
  ] }] }
  const tools = ['one', 'two'].map(callId => ({ callId, toolName: 'subagent', status: 'done' as const }))
  const live = { conversationId: 1, text: '', tools, updatedAt: 1 }
  const results: ConversationEntry[] = tools.map(({ callId, toolName }, i) => ({
    id: i + 2, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName, toolCallId: callId, content: 'ok' }],
  }))
  const running = buildTimelineItems([entry], { toolViews, working: true }).find(item => item.kind === 'assistant')!
  assert.equal(presentAssistantTurn(running).answerState, 'empty')
  for (const items of [
    buildTimelineItems([entry], { toolViews, live }),
    buildTimelineItems([entry, ...results], { toolViews, live }),
    buildTimelineItems([entry, ...results], { toolViews }),
  ]) {
    const result = presentAssistantTurn(items.find(item => item.kind === 'assistant')!)
    assert.deepEqual(result.process.map(b => b.key), ['text:0'])
    assert.deepEqual(result.answer.map(b => b.key), ['tool:one', 'tool:two'])
    assert.equal(result.copyText, '')
  }
})

test('实时轨迹与落库图文按同一位置拼接，停用插件后仍保留全部工具和文本', () => {
  const content = [
    { type: 'text' as const, text: '开头' }, { type: 'thinking' as const, thinking: '继续核实' },
    { type: 'text' as const, text: '结论' },
  ]
  const trace: ExternalTurnTrace = { turnId: 'ext', taskId: 1, toolSteps: [
    { toolName: 'offer', callId: 'a', status: 'done', afterContentIndex: 0 },
    { toolName: 'chart', callId: 'b', status: 'done', afterContentIndex: 1 },
    { toolName: 'read', callId: 'c', status: 'done', afterContentIndex: 2 },
    { toolName: 'chart', callId: 'd', status: 'done', afterContentIndex: 3 },
  ] }
  const live: ConversationLive = { conversationId: 1, text: '开头结论', updatedAt: 1, tools: [], generation: { taskId: 1, attempt: 1, message: { content } } }
  const entries: ConversationEntry[] = [{ id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', responseId: 'ext', content }] }]
  const toolViews = [chart, offer]
  const externalTraces = { settled: [trace] }
  for (const items of [
    buildTimelineItems([], { live, toolViews, externalTraces: { live: trace } }),
    buildTimelineItems(entries, { toolViews, externalTraces }),
  ]) {
    const turn = items.find(item => item.kind === 'assistant')!
    const result = presentAssistantTurn(turn)
    assert.deepEqual(result.answer.map(b => b.kind === 'text' ? b.text : b.kind === 'tool' ? b.tool.callId : b.key), ['开头', 'b', '结论', 'd', 'a'])
    assert.deepEqual(result.process.map(b => b.kind), ['thinking', 'tool'])
    assert.equal(result.copyText, '开头\n\n结论')
    assert.equal(result.answerState, turn.live ? 'provisional' : 'complete')
  }
  const disabled = presentAssistantTurn(buildTimelineItems(entries, { externalTraces }).find(item => item.kind === 'assistant')!)
  assert.deepEqual(disabled.process.map(b => b.kind === 'tool' ? b.tool.callId : b.kind === 'thinking' ? b.thinking.text : b.key),
    ['a', 'b', '继续核实', 'c', 'd'])
  assert.deepEqual(disabled.answer.map(b => b.key), ['text:0', 'text:1'])
  assert.equal(disabled.copyText, '开头\n\n结论')
})

test('插话和后续输入保持独立条目，卡片只在所属分片内排列', () => {
  const content = [{ type: 'text' as const, text: '插话前' }, { type: 'text' as const, text: '插话后' }]
  const entries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: '开始', origin: 'human' } },
    { id: 2, kind: 'helmx.input', data: { text: '汇报', origin: 'agent', meta: { renderer: 'report' } } },
  ]
  const trace: ExternalTurnTrace = { turnId: 'split', taskId: 2, steeredInputs: [{ entryId: 2, afterContentIndex: 1 }], toolSteps: [
    { toolName: 'offer', callId: 'before', status: 'done', afterContentIndex: 0 },
    { toolName: 'chart', callId: 'after', status: 'done', afterContentIndex: 2 },
  ] }
  const options = {
    toolViews: [chart, offer],
    timelineRenderers: [{ pluginId: 'demo', spec: { id: 'report', matchMeta: { renderer: 'report' } } }],
  }
  const live: ConversationLive = {
    conversationId: 1, text: '插话前插话后', tools: [], updatedAt: 1, generation: { taskId: 2, attempt: 1, message: { content } },
    queuedInputs: [{ id: 'next', submissionId: 3, text: '下个任务', mode: 'followUp', origin: 'human', createdAt: 1 }],
  }
  const streaming = buildTimelineItems(entries, { ...options, live, externalTraces: { live: trace } })
  const settled = buildTimelineItems([...entries,
    { id: 3, kind: 'pi.assistant', model: [{ role: 'assistant', responseId: 'split', content }] },
    { id: 4, kind: 'helmx.input', data: { id: 'next', text: '下个任务', origin: 'human' } },
  ], { ...options, externalTraces: { settled: [trace] } })
  for (const items of [streaming, settled]) {
    assert.deepEqual(items.map(item => item.kind), ['human', 'assistant', 'plugin-card', 'assistant', 'human'])
    const [before, after] = items.filter(item => item.kind === 'assistant').map(turn => presentAssistantTurn(turn))
    assert.deepEqual(before!.process.map(b => b.key), ['text:0'])
    assert.deepEqual(before!.answer.map(b => b.key), ['tool:before'])
    assert.equal(before!.answerState, 'empty')
    assert.deepEqual(after!.answer.map(b => b.key), ['text:0', 'tool:after'])
    assert.equal(after!.copyText, '插话后')
  }
})

test('工具调用后的同条进度和下一条最终回答各自保留，复制只取结论', () => {
  const entries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: '检查项目', origin: 'human' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'c', name: 'bash', arguments: {} }, { type: 'text', text: '正在检查' },
    ] }] },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c', toolName: 'bash', content: 'ok' }] },
  ]
  const view = () => presentAssistantTurn(buildTimelineItems(entries).find((item) => item.kind === 'assistant')!)
  assert.equal(view().answerState, 'empty')
  const live = buildTimelineItems(entries.slice(0, 1), { live: {
    conversationId: 1, text: '正在检查', updatedAt: 1, tools: [],
    generation: { taskId: 1, attempt: 1, message: { content: [
      { type: 'toolCall', name: 'bash' }, { type: 'text', text: '正在检查' },
    ] } },
  } }).find((item) => item.kind === 'assistant')!
  assert.equal(presentAssistantTurn(live).answerState, 'empty')
  entries.push({ id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '通过' }] }] })
  assert.equal(view().copyText, '通过')
  assert.deepEqual(view().process.map((block) => block.kind === 'text' ? block.text : block.kind), ['tool', '正在检查'])
})

test('presentAssistantTurn keeps tool-stage text in the process when retry is aborted before any new content', () => {
  const turns = buildTimelineItems([
    { id: 1, kind: 'helmx.input', data: { text: '检查文件', origin: 'human' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'error', errorMessage: 'Provider finish_reason: error', content: [] }] },
    { id: 3, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } },
      { type: 'text', text: '正在检查文件' },
    ] }] },
    { id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: 'ok' }] },
    { id: 5, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'aborted', content: [] }] },
  ]).filter((item) => item.kind === 'assistant')
  assert.equal(turns.length, 1)
  const turn = turns[0]!
  const view = presentAssistantTurn(turn)
  assert.deepEqual(view.answer, [])
  assert.deepEqual(view.process.map((b) => b.kind), ['failure', 'tool', 'text'])
  assert.equal(turn.interrupted, undefined)
})

test('touched files & turn execution summary', () => {
  const steps: AssistantSegment[] = [
    { kind: 'thinking', key: 'th1', thinking: { key: 'th1', text: 'Inspect files' } },
    { kind: 'tool', key: 'r1', tool: trace({ key: 'r1', input: { path: 'src/a.ts' } }) },
    { kind: 'tool', key: 'r2', tool: trace({ key: 'r2', input: { path: 'src/b.ts' } }) },
    { kind: 'tool', key: 'r3', tool: trace({ key: 'r3', input: { path: 'src/c.ts' } }) },
    { kind: 'tool', key: 'b1', tool: trace({ key: 'b1', toolName: 'bash', input: { command: 'pnpm test' } }) },
  ]
  const activity = previewProcess(steps, 4)
  assert.equal(activity.count, 4)
  assert.deepEqual(activity.rows.map(row => row.key), ['r1', 'r2', 'r3', 'b1'])

  // summarizeTurnTouchedFiles
  const files: TurnTouchedFile[] = [
    { key: 'a.ts', conversationId: 1, path: 'a.ts', displayPath: 'a.ts', outsideCwd: false, kind: 'edit', addedLines: 5, removedLines: 2 },
    { key: 'b.ts', conversationId: 1, path: 'b.ts', displayPath: 'b.ts', outsideCwd: false, kind: 'write', lineCount: 20 },
  ]
  assert.deepEqual(summarizeTurnTouchedFiles(files), { fileCount: 2, editCount: 1, writeCount: 1, totalAddedLines: 5, totalRemovedLines: 2, hasDiffStats: true })

  // computeCompactFileLabels & splitFilePathParts
  assert.deepEqual(computeCompactFileLabels([
    'packages/ui/src/primitives/roving-nav.ts',
    'packages/ui/src/index.ts',
    'packages/web/src/index.ts',
    'README.md',
  ]), [
    'roving-nav.ts',
    'ui/src/index.ts',
    'web/src/index.ts',
    'README.md',
  ])
  assert.deepEqual(computeCompactFileLabels([
    'src\\ui\\button.tsx',
    'src\\web\\button.tsx',
  ]), [
    'ui/button.tsx',
    'web/button.tsx',
  ])
  assert.deepEqual(computeCompactFileLabels(['a/same.ts', 'a/same.ts']), ['a/same.ts', 'a/same.ts'])
  assert.deepEqual(splitFilePathParts('packages/ui/src/index.ts'), { fileName: 'index.ts', dirPath: 'packages/ui/src' })
  assert.deepEqual(splitFilePathParts('/root.conf'), { fileName: 'root.conf', dirPath: '/' })
  assert.deepEqual(splitFilePathParts('README.md'), { fileName: 'README.md', dirPath: '' })
})


test('同一组记录驱动预览、完整过程、翻页和后台，卡片结算后仍按原键定位', () => {
  const log: QualifiedToolView = { pluginId: 'example', spec: { id: 'log', placement: 'log', toolNames: ['log'] } }
  const step = (key: string, toolView?: QualifiedToolView): AssistantSegment => ({ kind: 'tool', key, tool: trace({ key, toolView }) })
  const segments: AssistantSegment[] = [step('read'), text('note', '检查中', 'tool'), step('update', log),
    { kind: 'thinking', key: 'think', thinking: { key: 'think', text: '想法' } }, card('chart')]
  const chart = segments.at(-1)!
  assert.ok(chart.kind === 'tool')
  chart.tool.status = 'running'
  const turn = { ...reply, segments, live: true }
  const view = presentAssistantTurn(turn)
  const rows = recentProcessRows(view.process, 4)
  assert.deepEqual(rows.map(r => r.key), ['read', 'note', 'think', 'chart'])
  assert.deepEqual(selectConversationActivity(turn, undefined, 4).rows, rows)
  for (const row of rows) assert.ok(resolveTurnDetail(view, row.key)?.record === view.process.find(r => r.key === row.key))
  assert.deepEqual(resolveTurnDetail(view, 'think')?.steps?.map(r => r.key), ['read', 'update', 'think'])
  assert.equal(resolveTurnDetail(view, 'think')?.index, 2)
  assert.equal(resolveTurnDetail(view, 'note')?.steps, undefined)
  assert.equal(resolveTurnDetail(view, 'chart')?.steps, undefined)
  chart.tool.status = 'done'
  const settled = presentAssistantTurn(turn)
  assert.deepEqual(recentProcessRows(settled.process, 4).map(r => r.key), ['read', 'note', 'think'])
  assert.ok(resolveTurnDetail(settled, 'chart')?.record === settled.answer[0])
  assert.ok(!selectConversationActivity(turn, undefined, 4).rows.some(row => row.key === 'chart'))
})

test('过程注记合并为回答后，详情仍按原来的文本键读取各段', () => {
  const response = { state: 'streaming' as const }
  const segments: AssistantSegment[] = [
    { kind: 'text', key: 'text:0', text: 'A', response },
    { kind: 'thinking', key: 'thought', thinking: { key: 'thought', text: '思考' } },
    { kind: 'text', key: 'text:1', text: 'B', response },
    { kind: 'tool', key: 'call', tool: trace({ key: 'call', status: 'running' }) },
  ]
  for (const status of ['running', 'done'] as const) {
    const call = segments[3]!
    assert.ok(call.kind === 'tool')
    call.tool.status = status
    const view = presentAssistantTurn({ ...reply, live: true, segments })
    assert.equal(view.copyText, status === 'done' ? 'AB' : '')
    for (const key of ['text:0', 'text:1']) assert.deepEqual(resolveTurnDetail(view, key)?.record, segments.find(s => s.key === key))
  }
})

test('后台动态保留常显工具的运行和失败，正文卡片不占主会话的四行窗口', () => {
  const toolView: QualifiedToolView = { pluginId: 'demo', spec: { id: 'task', toolNames: ['task'], placement: 'record' } }
  for (const status of ['running', 'error'] as const) {
    const tool = trace({ key: 'job', callId: 'job', toolName: 'task', status, toolView })
    const turn: AssistantTurn = { ...reply, live: true, segments: [{ kind: 'tool', key: tool.key, tool }] }
    const { current } = selectConversationActivity(turn, { conversationId: 1, updatedAt: 1, text: '', tools: [{ callId: 'job', toolName: 'task', status }] })
    assert.ok(current.kind === 'tool' && current.tool === tool)
    assert.deepEqual(presentAssistantTurn(turn).process, [])
  }
})
