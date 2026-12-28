/**
 * 会话大纲回合导航纯函数测试：助手摘要/标题智能合并、业务卡（tool.view/plugin-card）、
 * 状态摘要、搜索过滤、durationMs、激活锚点映射与跨段代码围栏扫描。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry } from '@helmx/protocol'
import type { QualifiedRenderer, QualifiedToolView } from '../src/conversation/timeline-plugins.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  buildConversationOutline,
  filterOutlineNodes,
  indexOutlineTurns,
  outlineNodeAnchor,
  outlineBranch,
  outlinePageNode,
  resolveOutlineNodeKey,
  sameOutlineAnchor,
  summarizePluginCardEntry,
  type OutlineAssistantNode,
  type OutlineCardNode,
  type OutlineHeadingNode,
} from '../src/conversation/outline-model.js'
import { publishedReplyEntries } from './helpers/timeline-entries.js'
import { makeAssistantEntry, makeUserEntry } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
const TOOL_VIEWS: QualifiedToolView[] = [{ pluginId: 'demo', spec: { id: 'example-card', toolNames: ['example'], placement: 'record' as const, line: [{ source: 'input' as const, summary: 'prompt' }] } }]
const ANSWER_VIEWS: QualifiedToolView[] = [{ pluginId: 'demo', spec: { id: 'chart', toolNames: ['chart'], placement: 'answer', client: { module: 'index.tsx', export: 'Chart' } } }]
const RENDERERS: QualifiedRenderer[] = [{ pluginId: 'builtin:workflow', spec: { id: 'background-report', kinds: ['helmx.input'], matchMeta: { renderer: 'workflow:background-report' } } }]

const hEntry = (id: number, text: string): ConversationEntry => makeUserEntry(text, { id, createdAt: 1000, data: { id: `in-${id}`, text, origin: 'human' } })
const aText = (id: number, text: string): ConversationEntry => makeAssistantEntry(text, { id })
const tCall = (id: number, callId: string, name: string, input: unknown): ConversationEntry => ({
  id, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: callId, name, arguments: input }] }],
})
const tRes = (id: number, callId: string, toolName: string, isError = false): ConversationEntry => ({
  id, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: callId, toolName, isError, content: [{ type: 'text', text: '结果文本' }] }],
})
const bgReport: ConversationEntry = {
  id: 9, kind: 'helmx.input', createdAt: 3000,
  data: {
    id: 'in-9', text: '后台子代理任务已结算。以下为运行 abc123 的结果数据（仅代表本次任务）：\n{"ok":true}',
    origin: 'agent', whenBusy: 'followUp', meta: { renderer: 'workflow:background-report', backgroundRunId: 'abc123', kind: 'subagent_report' },
  },
}
const kindsOf = (nodes: ReadonlyArray<ReturnType<typeof buildConversationOutline>[number]>) => nodes.map((n) => n.kind)

test('一级大纲按 readingTurnId 归组，回答首句与锚点均取最近的正式回复', () => {
  const entries = [
    hEntry(1, '分析'), aText(2, '第一份结果。'), hEntry(3, '追加条件'),
    aText(4, '新结果。后一句。\n## 校验'), hEntry(5, '下一轮'),
  ].map(entry => ({ ...entry, readingTurnId: entry.id < 5 ? 1 : 5 }))
  const { roots, owner, turns } = indexOutlineTurns(buildTimelineItems(entries), entries, {}, enT)
  assert.deepEqual(roots.map(node => node.entryId), ['1', '5'])
  const root = roots[0]!
  assert.ok(root.kind === 'human' && root.hasChildren)
  assert.deepEqual([root.answer?.label, root.answer?.entryId, owner.get('4')], ['新结果。', '4', '1'])
  assert.equal(turns.get('1')?.length, 4)
})

test('助手摘要与 B 智能合并：无标题生成摘要、有标题由标题代表、正文与业务卡按真实顺序输出、代码围栏按渲染块隔离', () => {
  // 无标题正文
  const n1 = buildConversationOutline(buildTimelineItems([hEntry(1, '帮我总结现状'), aText(2, '现状分三块：\n内核、插件与 Web。')]), undefined, enT)
  assert.deepEqual(kindsOf(n1), ['human', 'assistant'])
  const a1 = n1[1] as OutlineAssistantNode
  assert.deepEqual([a1.entryId, a1.label, a1.fullText, a1.live, a1.status, a1.parentHumanKey], ['2', '现状分三块：', '现状分三块：\n内核、插件与 Web。', false, undefined, n1[0]!.key])

  // 有 Markdown 标题：不重复 assistant 摘要
  const n2 = buildConversationOutline(buildTimelineItems([hEntry(1, '分析架构'), aText(2, '# 架构总览\n正文。\n## 内核模块\n正文。')]), undefined, enT)
  assert.deepEqual(kindsOf(n2), ['human', 'heading', 'heading'])
  assert.deepEqual((n2.slice(1) as OutlineHeadingNode[]).map((h) => [h.headingIndex, h.entryId]), [[0, '2'], [1, '2']])

  // 正文在前/卡片在前真实顺序
  const textFirst = buildTimelineItems([
    hEntry(1, '调研'), aText(2, '计划。'), tCall(3, 'call-1', 'chart', {}), tRes(4, 'call-1', 'chart'),
  ], { toolViews: ANSWER_VIEWS })
  assert.deepEqual(kindsOf(buildConversationOutline(textFirst, undefined, enT)), ['human', 'assistant', 'card'])

  const cardFirst = buildTimelineItems([hEntry(1, '先执行'), tCall(2, 'call-1', 'example', { prompt: '构建' }), tRes(3, 'call-1', 'example'), aText(4, '构建已完成。')], { toolViews: TOOL_VIEWS })
  assert.deepEqual(kindsOf(buildConversationOutline(cardFirst, undefined, enT)), ['human', 'card', 'assistant'])

  // 标题 + 卡片交错 & 各段独立解析未闭合代码围栏
  const interleaved = buildConversationOutline(buildTimelineItems([
    hEntry(1, '执行'), aText(2, '# 执行前说明'), tCall(3, 'call-1', 'chart', { prompt: '检查' }), tRes(4, 'call-1', 'chart'), aText(5, '## 执行后总结'),
  ], { toolViews: ANSWER_VIEWS }), undefined, enT)
  assert.deepEqual(kindsOf(interleaved), ['human', 'heading', 'card', 'heading'])
  assert.equal((interleaved[2] as OutlineCardNode).parentHeadingKey, interleaved[1]!.key)
  assert.deepEqual(interleaved.filter((n): n is OutlineHeadingNode => n.kind === 'heading').map((h) => [h.headingIndex, h.text]), [[0, '执行前说明'], [1, '执行后总结']])

  const crossFence = buildConversationOutline(buildTimelineItems([
    hEntry(1, '多段'), aText(2, '# 第一节\n```md\n# 围栏内伪标题一'), tCall(3, 'call-1', 'chart', { prompt: '子任务' }), tRes(4, 'call-1', 'chart'), aText(5, '# 第二节\n```\n## 围栏内伪标题二\n正文。'),
  ], { toolViews: ANSWER_VIEWS }), undefined, enT)
  assert.deepEqual(crossFence.filter((n): n is OutlineHeadingNode => n.kind === 'heading').map((h) => [h.headingIndex, h.level, h.text]), [[0, 1, '第一节'], [1, 1, '第二节']])
})

test('对话大纲只用常显回答，过程说明可单独检索，标题层级和代码围栏互不影响', () => {
  const process = (text: string): ConversationEntry => ({
    id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'thinking', thinking: '# 内部思考' }, { type: 'text', text },
      { type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'a.ts' } },
    ] }],
  })
  const outline = (text: string, ...answer: ConversationEntry[]) => buildConversationOutline(buildTimelineItems([
    hEntry(1, '分析'), process(text), tRes(3, 'read', 'read'), ...answer,
  ], { toolViews: ANSWER_VIEWS }), undefined, enT)
  const dialogue = (nodes: ReturnType<typeof outline>) => filterOutlineNodes(nodes, { mode: 'dialogue' })
  const plain = outline('正在读文件', aText(4, '结果如下。'), tCall(5, 'fig', 'chart', {}), tRes(6, 'fig', 'chart'), aText(7, '第二行。'))
  const summary = dialogue(plain)[1]!
  assert.ok(summary.kind === 'assistant')
  assert.deepEqual([summary.label, summary.fullText], ['结果如下。', '结果如下。\n\n第二行。'])
  assert.equal(resolveOutlineNodeKey(plain, { entryId: '2' }), summary.key)
  assert.deepEqual(kindsOf(filterOutlineNodes(plain, { query: '正在读文件' })), ['human', 'assistant'])
  assert.deepEqual(filterOutlineNodes(plain, { query: '内部思考' }), [])

  const onlyProcessHeadings = outline('# 进度\n## 读取\n配置文件已打开', aText(4, '最终结论。'))
  const answer = dialogue(onlyProcessHeadings)[1]!
  assert.ok(answer.kind === 'assistant' && answer.fullText === '最终结论。')
  assert.equal(resolveOutlineNodeKey(onlyProcessHeadings, { entryId: '2' }), answer.key)
  const match = filterOutlineNodes(onlyProcessHeadings, { query: '配置文件已打开' }).at(-1)!
  assert.ok(match.kind === 'heading' && match.text === '读取')
  assert.equal(resolveOutlineNodeKey(onlyProcessHeadings, outlineNodeAnchor(match)), match.key)

  const titled = outline('# 读取进度\n检查配置\n```md\n# 代码', aText(4, '## 结论'),
    tCall(5, 'a', 'chart', {}), tRes(6, 'a', 'chart'), tCall(7, 'b', 'chart', {}), tRes(8, 'b', 'chart'), aText(9, '### 详情'))
  assert.deepEqual(kindsOf(titled), ['human', 'heading', 'heading', 'card', 'card', 'heading'])
  const headings = dialogue(titled).filter(n => n.kind === 'heading')
  assert.deepEqual(headings.map(h => [h.text, h.headingIndex, h.parentHeadingKey]), [['结论', 0, undefined], ['详情', 1, headings[0]!.key]])
  assert.equal(resolveOutlineNodeKey(titled, { entryId: '2', headingIndex: 0 }), headings[0]!.key)
  assert.deepEqual(titled.filter(n => n.kind === 'card').map(c => [c.cardId, c.parentHeadingKey]), [['tool:a', headings[0]!.key], ['tool:b', headings[0]!.key]])
  assert.deepEqual(filterOutlineNodes(titled, { mode: 'dialogue', query: '检查配置' }).map(n => n.key), [titled[0]!.key, titled[1]!.key])
  assert.deepEqual(filterOutlineNodes(titled, { mode: 'questions', query: '读取进度' }), [])

  const processOnly = outline('# 读取进度')
  const unfinished = dialogue(processOnly)
  assert.deepEqual(kindsOf(unfinished), ['human', 'assistant'])
  assert.equal(resolveOutlineNodeKey(processOnly, { entryId: '2' }), unfinished[1]!.key)
  assert.ok(unfinished[1]?.kind === 'assistant' && unfinished[1].status === 'no-content' && unfinished[1].fullText === '')
})

test('大纲按回答位置排列标题、图文和后续操作，相邻卡片各有独立锚点', () => {
  const toolViews: QualifiedToolView[] = [
    ...TOOL_VIEWS,
    ...ANSWER_VIEWS,
    { pluginId: 'demo', spec: { id: 'offer', toolNames: ['offer'], placement: 'after-answer', client: { module: 'index.tsx', export: 'Offer' } } },
  ]
  const items = buildTimelineItems([
    hEntry(1, '分析'), tCall(2, 'a', 'example', {}), tCall(3, 'b', 'example', {}),
    tRes(4, 'a', 'example'), tRes(5, 'b', 'example'), tCall(6, 'action', 'offer', {}), tRes(7, 'action', 'offer'),
    aText(8, '# 第一节'), tCall(9, 'fig', 'chart', {}), tRes(10, 'fig', 'chart'), aText(11, '## 第二节'),
  ], { toolViews })
  const nodes = buildConversationOutline(items, undefined, enT)
  assert.deepEqual(nodes.map(n => n.kind === 'card' ? n.cardId : n.kind === 'heading' ? n.text : n.kind),
    ['human', 'tool:a', 'tool:b', '第一节', 'tool:fig', '第二节', 'tool:action'])
  for (const i of [4, 6]) {
    const node = nodes[i]!
    assert.ok(node.kind === 'card' && node.parentHeadingKey === nodes[i - 1]!.key)
    assert.equal(resolveOutlineNodeKey(nodes, { entryId: '2', cardId: node.cardId }), node.key)
  }
})

test('业务卡（tool.view / step / running / plugin-card）、状态摘要与单轮 durationMs', () => {
  // 无正文 tool.view 业务卡
  const cNodes = buildConversationOutline(buildTimelineItems([hEntry(1, '派子代理'), tCall(2, 'call-1', 'example', { prompt: '调研 outline 模块现状', description: '调研' }), tRes(3, 'call-1', 'example')], { toolViews: TOOL_VIEWS }), undefined, enT)
  assert.deepEqual(kindsOf(cNodes), ['human', 'card'])
  const card = cNodes[1] as OutlineCardNode
  assert.deepEqual([card.entryId, card.cardId, card.label, card.status, card.parentHumanKey], ['2', 'tool:call-1', 'example：调研 outline 模块现状', 'done', cNodes[0]!.key])

  for (const answer of ['password=' + 'example-value', 'password={{HX_API_KEY_1234abcd}}', 'password=[REDACTED]']) {
    const details = { title: 'Configure', questionCount: 1, outcome: 'answered', items: [{ id: 'a', question: 'Value?', answer }] }
    const ask = buildConversationOutline(buildTimelineItems([
      hEntry(1, 'Configure'), tCall(2, 'ask', 'ask_user', {}),
      { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'ask', toolName: 'ask_user', content: [], details }] },
    ]), undefined, enT).find(node => node.kind === 'card')
    assert.ok(ask?.kind === 'card')
    assert.ok(ask.label.includes(answer))
    assert.ok(ask.searchText.includes(answer))
  }

  // 普通工具、thinking、step tool.view 不进大纲
  const stepViews: QualifiedToolView[] = [...TOOL_VIEWS, { pluginId: 'builtin:steps', spec: { id: 'steps', toolNames: ['update_steps'], placement: 'log' as const } }]
  const foldNodes = buildConversationOutline(buildTimelineItems([
    hEntry(1, '改再验'),
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [
      { type: 'thinking', thinking: '先看文件' }, { type: 'toolCall', id: 'c-r', name: 'read', arguments: { path: 'a.ts' } },
      { type: 'toolCall', id: 'c-s', name: 'update_steps', arguments: { steps: [] } }, { type: 'toolCall', id: 'c-e', name: 'edit', arguments: { path: 'a.ts' } },
      { type: 'toolCall', id: 'c-sub', name: 'example', arguments: { prompt: '复查改动' } },
    ] }] },
    tRes(3, 'c-r', 'read'), tRes(31, 'c-s', 'update_steps'), tRes(4, 'c-e', 'edit'), tRes(5, 'c-sub', 'example'),
  ], { toolViews: stepViews }), undefined, enT)
  assert.deepEqual(kindsOf(foldNodes), ['human', 'card'])
  assert.equal((foldNodes[1] as OutlineCardNode).cardId, 'tool:c-sub')

  // running 业务卡 & plugin-card & summarizePluginCardEntry 兜底
  const runningCard = buildConversationOutline(buildTimelineItems([hEntry(1, '跑'), tCall(2, 'call-1', 'example', { prompt: '长任务' })], { toolViews: TOOL_VIEWS, working: true }), undefined, enT).find((n) => n.kind === 'card') as OutlineCardNode
  assert.equal(runningCard.status, 'running')

  const pNodes = buildConversationOutline(buildTimelineItems([hEntry(1, '开始'), bgReport], { timelineRenderers: RENDERERS }), undefined, enT)
  const pCard = pNodes[1] as OutlineCardNode
  assert.deepEqual([pCard.entryId, pCard.cardId, pCard.status, pCard.parentHumanKey], ['9', undefined, undefined, pNodes[0]!.key])
  assert.equal(pCard.label, '后台子代理任务已结算。以下为运行 abc123 的结果数据（仅代表本次任务）：')
  assert.equal(summarizePluginCardEntry({ id: 1, kind: 'helmx.report' }, enT).label, 'helmx.report')
  assert.equal(summarizePluginCardEntry({ id: 2, kind: 'helmx.input', data: { text: '   ', origin: 'human' } }, enT).label, 'helmx.input')

  // 无正文无卡片诚实状态摘要（live / settled / failed）
  const liveA = buildConversationOutline(buildTimelineItems([hEntry(1, '等等')], { working: true, live: { conversationId: 10, text: '', thinking: '思考中…', tools: [], updatedAt: 1 } }), undefined, enT).find((n) => n.kind === 'assistant') as OutlineAssistantNode
  assert.deepEqual([liveA.status, liveA.label, liveA.live], ['generating', 'Generating', true])

  const failedAs = buildConversationOutline(
    buildTimelineItems([hEntry(1, '一'), tCall(2, 'c1', 'bash', { command: 'ls' }), tRes(3, 'c1', 'bash'), hEntry(4, '二'), tCall(5, 'c2', 'bash', { command: 'pwd' }), tRes(6, 'c2', 'bash')]),
    { latestAssistantTurnFailed: true }, enT,
  ).filter((n): n is OutlineAssistantNode => n.kind === 'assistant')
  assert.deepEqual(failedAs.map((a) => [a.status, a.label]), [['no-content', 'No content'], ['failed', 'This turn failed']])

  // durationMs：已结算保留，live 省略
  const t0 = 1_731_234_510_000
  const durAs = buildConversationOutline(buildTimelineItems([
    hEntry(1, '查'), { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', timestamp: t0, durationMs: 2500, content: [{ type: 'text', text: '已结算' }] }] },
    hEntry(3, '跑'), { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', timestamp: t0 + 10_000, durationMs: 1000, content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }] }] },
    { id: 5, kind: 'pi.tool-result', createdAt: t0 + 14_500, model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], durationMs: 3500 }] },
  ]), undefined, enT).filter((n): n is OutlineAssistantNode => n.kind === 'assistant')
  assert.deepEqual(durAs.map((a) => a.durationMs), [2500, 4500])

  const liveDur = buildConversationOutline(buildTimelineItems([
    hEntry(1, '流式'), { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', timestamp: t0, durationMs: 1200, content: [{ type: 'text', text: '半截' }] }] },
  ], { working: true }), undefined, enT).find((n): n is OutlineAssistantNode => n.kind === 'assistant')!
  assert.equal(liveDur.durationMs, undefined)
})

test('搜索、三态过滤模式与普通工具不可搜', () => {
  const nodes = buildConversationOutline(buildTimelineItems([
    hEntry(1, '派子代理调研数据库索引'), tCall(2, 'call-1', 'example', { prompt: '调研数据库索引缺失' }), tRes(3, 'call-1', 'example'),
    { id: 31, kind: 'helmx.input', data: { id: 'in-agent', text: '子代理自动跟进检查', origin: 'agent' }, createdAt: 1500 },
    { id: 32, kind: 'helmx.input', data: { id: 'in-trigger', text: '定时巡检触发消息', origin: 'trigger' }, createdAt: 1600 },
    hEntry(4, '总结一下'), aText(5, '索引缺失是慢查询根因，建议补建复合索引。'), bgReport,
  ], { toolViews: TOOL_VIEWS, timelineRenderers: RENDERERS }), undefined, enT)

  assert.deepEqual(kindsOf(nodes), ['human', 'card', 'human', 'human', 'human', 'assistant', 'card'])
  assert.deepEqual(filterOutlineNodes(nodes, { query: '复合索引' }).map((n) => n.kind), ['human', 'assistant'])
  assert.deepEqual(filterOutlineNodes(nodes, { query: '调研数据库索引缺失' }).map((n) => n.kind), ['human', 'card'])
  assert.deepEqual(filterOutlineNodes(nodes, { query: '结果数据' }).map((n) => n.kind), ['human', 'card'])
  assert.ok(filterOutlineNodes(nodes, { query: 'example' }).some((n) => n.kind === 'card'))

  assert.deepEqual(
    filterOutlineNodes(nodes, { mode: 'dialogue' }).map((n) => (n.kind === 'human' ? `${n.kind}:${n.label}` : n.kind)),
    ['human:派子代理调研数据库索引', 'human:总结一下', 'assistant'],
  )
  assert.deepEqual(
    filterOutlineNodes(nodes, { mode: 'questions' }).map((n) => (n.kind === 'human' ? n.label : n.kind)),
    ['派子代理调研数据库索引', '总结一下'],
  )
  assert.deepEqual(kindsOf(filterOutlineNodes(nodes, { mode: 'all' })), kindsOf(nodes))
  assert.deepEqual(kindsOf(filterOutlineNodes(nodes)), kindsOf(nodes))

  const bashOnly = buildConversationOutline(buildTimelineItems([hEntry(1, '查'), tCall(2, 'c1', 'bash', { command: 'ls /var/log/unique-marker' }), tRes(3, 'c1', 'bash')]), undefined, enT)
  assert.equal(filterOutlineNodes(bashOnly, { query: 'unique-marker' }).length, 0)
})

test('resolveOutlineNodeKey 与 sameOutlineAnchor：标题/卡片/状态/分割线/plugin-card 精确单节点映射', () => {
  const hNodes = buildConversationOutline(buildTimelineItems([hEntry(1, '架构'), aText(2, '# 架构总览\n## 内核模块\n### 状态机')]), undefined, enT)
  const [h1, h2, h3] = hNodes.filter((n): n is OutlineHeadingNode => n.kind === 'heading').map((h) => h.key) as [string, string, string]
  assert.equal(new Set([h1, h2, h3]).size, 3)
  assert.equal(resolveOutlineNodeKey(hNodes, { entryId: '2', headingIndex: 1 }), h2)
  assert.equal(resolveOutlineNodeKey(hNodes, { entryId: '2', headingIndex: 2 }), h3)
  assert.equal(resolveOutlineNodeKey(hNodes, { entryId: '2', headingIndex: 0 }), h1)
  assert.equal(resolveOutlineNodeKey(hNodes, { entryId: '2' }), h1)
  assert.equal(resolveOutlineNodeKey(hNodes, { entryId: '2', headingIndex: 9 }), h1)
  assert.equal(resolveOutlineNodeKey(hNodes, { entryId: '1' }), 'outline:human:human:id:in-1')
  assert.equal(resolveOutlineNodeKey(hNodes, { entryId: 'nope' }), undefined)

  const mixed = buildConversationOutline(buildTimelineItems([
    hEntry(1, '先说明'),
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: '计划。' }, { type: 'toolCall', id: 'c1', name: 'example', arguments: { prompt: '甲' } }, { type: 'toolCall', id: 'c2', name: 'example', arguments: { prompt: '乙' } }] }] },
    tRes(3, 'c1', 'example'), tRes(4, 'c2', 'example'),
  ], { toolViews: TOOL_VIEWS }), undefined, enT)
  const tNodes = mixed.filter((n) => n.entryId === '2')
  assert.deepEqual(kindsOf(tNodes), ['assistant', 'card', 'card'])
  assert.equal(resolveOutlineNodeKey(mixed, outlineNodeAnchor(tNodes[0]!)), tNodes[0]!.key)
  assert.equal(resolveOutlineNodeKey(mixed, { entryId: '2' }), tNodes[1]!.key)
  assert.equal(resolveOutlineNodeKey(mixed, { entryId: '2', cardId: 'tool:c1' }), tNodes[1]!.key)
  assert.equal(resolveOutlineNodeKey(mixed, { entryId: '2', cardId: 'tool:c2' }), tNodes[2]!.key)

  const cardsOnly = buildConversationOutline(buildTimelineItems([hEntry(1, '派'), tCall(2, 'c1', 'example', { prompt: '执行' })], { toolViews: TOOL_VIEWS }), undefined, enT)
  assert.equal(resolveOutlineNodeKey(cardsOnly, { entryId: '2' }), cardsOnly[1]!.key)

  const statusOnly = buildConversationOutline(buildTimelineItems([hEntry(1, '查'), tCall(2, 'c1', 'bash', { command: 'ls' }), tRes(3, 'c1', 'bash')]), undefined, enT)
  assert.equal(resolveOutlineNodeKey(statusOnly, { entryId: '2' }), statusOnly[1]!.key)

  const withDiv = buildConversationOutline(buildTimelineItems([hEntry(1, '旧'), { id: 2, kind: 'pi.reset', data: {} }, bgReport], { timelineRenderers: RENDERERS }), undefined, enT)
  assert.equal(resolveOutlineNodeKey(withDiv, { entryId: '2' }), withDiv[1]!.key)
  assert.equal(resolveOutlineNodeKey(withDiv, { entryId: '9' }), withDiv[2]!.key)

  assert.ok(sameOutlineAnchor(undefined, undefined) && sameOutlineAnchor({ entryId: '2' }, { entryId: '2' }) && sameOutlineAnchor({ entryId: '2', headingIndex: 1 }, { entryId: '2', headingIndex: 1 }))
  assert.ok(!sameOutlineAnchor({ entryId: '2' }, undefined) && !sameOutlineAnchor({ entryId: '2', headingIndex: 1 }, { entryId: '2' }) && !sameOutlineAnchor({ entryId: '2', headingIndex: 1 }, { entryId: '2', headingIndex: 0 }) && !sameOutlineAnchor({ entryId: '2', cardId: 'tool:c1' }, { entryId: '2', cardId: 'tool:c2' }))
})

test('公开结果的来源与回答共用条目，摘要、搜索、标题与同条过程锚点独立于前一轮', () => {
  const entries = publishedReplyEntries()
  const report = entries.at(-1)!
  report.process = { throughEntryId: report.id, thinkingCount: 1, toolCount: 0 }
  const items = buildTimelineItems(entries)
  const { roots, turns, owner } = indexOutlineTurns(items, entries, {}, enT)
  const [first, root] = roots
  assert.ok(roots.length === 2 && first?.kind === 'human' && root?.kind === 'human')
  assert.deepEqual([first.answer?.entryId, first.answer?.label, first.answer?.durationMs, owner.get('305741')], ['305741', '已检查。', 39874, '305706'])
  assert.deepEqual([root.entryId, root.turnIndex, root.origin, root.label, root.hasChildren, owner.get('306023')],
    ['306023', 2, 'agent', '工作完成 · #297141', true, '306023'])
  assert.deepEqual([root.answer?.entryId, root.answer?.label, root.answer?.durationMs], ['306023', '验收通过。', 13631])
  assert.deepEqual(turns.get('306023'), [items.at(-1)])
  const full = buildConversationOutline(items, {}, enT)
  const search = (query: string) => filterOutlineNodes(full, { mode: 'dialogue', query })
  assert.deepEqual(search('#297141').map(n => n.key), [root.key])
  assert.deepEqual(search('构建成功').map(n => [n.kind, n.entryId]), [['human', '306023'], ['heading', '306023']])
  assert.deepEqual(filterOutlineNodes(full, { mode: 'questions' }).map(n => n.entryId), ['305706'])
  const remote = outlinePageNode({ turnIndex: 2, origin: 'agent', entryId: report.id, answerEntryId: report.id,
    replySource: report.replySource, question: report.replySource!.label, answer: '验收通过。', hasChildren: true, matchEntryId: report.id }, enT)
  assert.deepEqual([remote.key, remote.label, remote.answer?.entryId, remote.matchEntryId], [root.key, root.label, '306023', '306023'])
  const children = outlineBranch(buildConversationOutline(turns.get('306023')!, {}, enT), remote)
  assert.deepEqual(children.map(n => n.kind), ['assistant', 'heading'])
  const branch = [remote, ...children]
  for (const node of branch) assert.equal(resolveOutlineNodeKey(branch, outlineNodeAnchor(node)), node.key)
})

test('跨任务的普通工具和正文保持原轮，后台卡片和插话沿用阅读分组', () => {
  const entries = [hEntry(1, '检查'), tCall(2, 'read', 'read', {}), tRes(3, 'read', 'read'), aText(4, '阶段结论。'),
    { ...bgReport, id: 5 }, hEntry(6, '补充条件'), aText(7, '完整结论。'), aText(8, '附注。')]
    .map(entry => ({ ...entry, taskId: entry.id, readingTurnId: 1 }))
  const items = buildTimelineItems(entries, { timelineRenderers: RENDERERS })
  assert.deepEqual(items.map(item => item.kind === 'assistant' ? item.entryIds : item.kind), ['human', [2, 3, 4], 'plugin-card', 'human', [7, 8]])
  const { roots } = indexOutlineTurns(items, entries, {}, enT)
  assert.ok(roots.length === 1 && roots[0]?.kind === 'human')
  assert.deepEqual([roots[0].entryId, roots[0].answer?.entryId, roots[0].answer?.fullText], ['1', '8', '完整结论。\n\n附注。'])
})
