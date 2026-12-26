/**
 * 助手实际生成模型边界、标签、流式切换与 SSR 渲染回归测试。
 */
import assert from 'node:assert/strict'
import { timelineModelLabels } from '../src/conversation/timeline-message-meta.js'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry, ConversationLive, ConversationSummary, ExternalTurnTrace } from '@helmx/protocol'
import { normalizeModelCatalogInfo } from '../src/lib/api.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  assistantModelBoundaryLabel,
  assistantModelFullLabel,
  assistantModelShortLabel,
  parseAssistantModelIdentity,
  parseLiveModelIdentity,
  sameAssistantModelIdentity,
  type AssistantModelIdentity,
} from '../src/conversation/timeline-model-identity.js'
import { buildSettledTimelinePrefix, buildTimelineItems, projectTimeline, type AssistantTurn } from '../src/conversation/timeline-model.js'
import { assistantEntry as legEntry, collectToolTraces, toolRes } from './helpers/timeline-entries.js'
import { makeConversation, makeUserEntry } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
;(globalThis as Record<string, unknown>).React = React
const { timelineTree } = await import('./helpers/timeline-tree.js')

const mEntry = (id: number, provider: string, model: string, blocks: unknown[], opts: { thinkingLevel?: string; providerThinkingLevel?: string } = {}): ConversationEntry =>
  ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', provider, model, ...opts, content: blocks, timestamp: 1731234510000, stopReason: 'stop' }] })
const hEntry = (id: number, text: string) => makeUserEntry(text, { id })
const trEntry = (id: number, callId: string, text: string) => toolRes(id, callId, 'bash', { text })
const txt = (text: string) => [{ type: 'text', text }]
const assistantTurns = (items: ReturnType<typeof buildTimelineItems>): AssistantTurn[] => items.filter((i): i is AssistantTurn => i.kind === 'assistant')
const boundaryKeys = (items: ReturnType<typeof buildTimelineItems>) => [...timelineModelLabels(items).boundaries.keys()]
const makeSummary = (id: number, status: 'idle' | 'working') => makeConversation(id, { title: '测试会话', profileId: 'default', cwd: '/root/test', model: 'other/current-config', thinkingLevel: '', status })

const renderTimeline = (entries: ConversationEntry[], conv: ConversationSummary, live?: ConversationLive, timelineItems?: ReturnType<typeof buildTimelineItems>) =>
  renderToString(timelineTree(conv, entries, {}, { live, timelineItems }))

test('身份解析、标签消歧、相等比较与 normalizeModelCatalogInfo', () => {
  const validCases: Array<[ConversationEntry, AssistantModelIdentity]> = [
    [mEntry(1, 'faux', 'glm-4.7', txt('答'), { thinkingLevel: 'high' }), { provider: 'faux', model: 'glm-4.7', thinkingLevel: 'high' }],
    [mEntry(2, 'faux', 'glm-4.7', []), { provider: 'faux', model: 'glm-4.7' }],
    [mEntry(3, 'faux', 'glm-4.7', [], { thinkingLevel: '  ' }), { provider: 'faux', model: 'glm-4.7' }],
    [mEntry(4, 'faux', 'glm-4.7', [], { thinkingLevel: 'off' }), { provider: 'faux', model: 'glm-4.7' }],
    [mEntry(5, 'faux', 'glm-4.7', [], { thinkingLevel: ' OFF ' }), { provider: 'faux', model: 'glm-4.7' }],
    [mEntry(6, 'acp', 'agy/gemini-4-neon-high', [], { providerThinkingLevel: 'high' }), { provider: 'acp', model: 'agy/gemini-4-neon-high', thinkingLevel: 'high' }],
    [mEntry(7, 'acp', 'agy/gemini-4-neon-high', [], { thinkingLevel: 'off', providerThinkingLevel: 'high' }), { provider: 'acp', model: 'agy/gemini-4-neon-high', thinkingLevel: 'high' }],
    [mEntry(8, 'acp', 'agy/gemini-4-neon', [], { thinkingLevel: 'off', providerThinkingLevel: 'OFF' }), { provider: 'acp', model: 'agy/gemini-4-neon' }],
    [mEntry(9, 'acp', 'agy/gemini-4-neon', [], { thinkingLevel: 'low', providerThinkingLevel: 'high' }), { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'low' }],
  ]
  for (const [entry, expected] of validCases) assert.deepEqual(parseAssistantModelIdentity(entry), expected)
  assert.equal(assistantModelFullLabel(parseAssistantModelIdentity(validCases[3]![0])!, enT), 'faux/glm-4.7')

  for (const bad of [
    mEntry(1, '', 'glm-4.7', []), mEntry(2, 'faux', '  ', []),
    { id: 3, kind: 'pi.assistant', model: [{ role: 'user', content: 'x', provider: 'faux', model: 'glm-4.7' }] },
    { id: 4, kind: 'pi.assistant' }, { id: 5, kind: 'pi.assistant', model: [] }, { id: 6, kind: 'pi.assistant', model: ['x'] }, trEntry(7, 'c1', 'ok'),
  ] as ConversationEntry[]) assert.equal(parseAssistantModelIdentity(bad), undefined)

  const liveBase = { conversationId: 1, text: 'hi', tools: [], updatedAt: 1 }
  assert.deepEqual([
    parseLiveModelIdentity(undefined), parseLiveModelIdentity(liveBase),
    parseLiveModelIdentity({ ...liveBase, generation: { taskId: 1, attempt: 1, model: { provider: '  ', model: 'glm-4.7' } } }),
    parseLiveModelIdentity({ ...liveBase, generation: { taskId: 1, attempt: 1, model: { provider: 'faux', model: '' } } }),
    parseLiveModelIdentity({ ...liveBase, generation: { taskId: 1, attempt: 1, model: { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'off' } } }),
    parseLiveModelIdentity({ ...liveBase, generation: { taskId: 1, attempt: 1, model: { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'high' } } }),
  ], [undefined, undefined, undefined, undefined, { provider: 'acp', model: 'agy/gemini-4-neon' }, { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'high' }])

  assert.equal(assistantModelFullLabel({ provider: 'faux', model: 'glm-4.7', thinkingLevel: 'high' }, enT), 'faux/glm-4.7 · thinking high')
  assert.equal(assistantModelFullLabel({ provider: 'faux', model: 'glm-4.7' }, enT), 'faux/glm-4.7')
  for (const [m, exp] of [
    [{ provider: 'faux', model: 'glm-4.7', thinkingLevel: 'high' }, 'glm-4.7'], [{ provider: 'p', model: 'vendor/glm-4.7' }, 'glm-4.7'],
    [{ provider: 'acp', model: 'claude/default' }, 'claude/default'], [{ provider: 'acp', model: 'team/codex/DEFAULT' }, 'codex/DEFAULT'], [{ provider: 'p', model: 'default' }, 'default'],
  ] as Array<[AssistantModelIdentity, string]>) assert.equal(assistantModelShortLabel(m), exp)

  for (const [curr, prev, exp] of [
    [{ provider: 'acp', model: 'agy/gemini-4-neon' }, { provider: 'google', model: 'gemini-4-neon' }, 'acp/agy/gemini-4-neon'],
    [{ provider: 'acp', model: 'agy/gemini-4-neon' }, { provider: 'faux', model: 'glm-4.7' }, 'acp/agy/gemini-4-neon'],
    [{ provider: 'acp', model: 'claude/default' }, { provider: 'faux', model: 'glm-4.7' }, 'acp/claude/default'],
    [{ provider: 'acp', model: 'codex/sonnet' }, { provider: 'acp', model: 'claude/sonnet' }, 'codex/sonnet'],
    [{ provider: 'faux', model: 'glm-4.7' }, { provider: 'faux', model: 'glm-4.6' }, 'glm-4.7'],
    [{ provider: 'acp', model: 'agy/m2' }, { provider: 'acp', model: 'agy/m1' }, 'm2'],
    [{ provider: 'acp', model: 'codex/default' }, { provider: 'acp', model: 'claude/default' }, 'codex/default'],
  ] as Array<[AssistantModelIdentity, AssistantModelIdentity, string]>) assert.equal(assistantModelBoundaryLabel(curr, prev), exp)

  const a: AssistantModelIdentity = { provider: 'faux', model: 'glm-4.7' }
  assert.ok(sameAssistantModelIdentity(a, { provider: 'faux', model: 'glm-4.7' }) && sameAssistantModelIdentity(a, { ...a, thinkingLevel: 'low' }) && sameAssistantModelIdentity({ ...a, thinkingLevel: 'high' }, { ...a, thinkingLevel: 'low' }))
  assert.ok(!sameAssistantModelIdentity(a, { provider: 'faux', model: 'glm-4.6' }) && !sameAssistantModelIdentity(a, { provider: 'other', model: 'glm-4.7' }))

  const trace = { pluginId: 'test:driver', liveDoc: 'turn-live', archiveDoc: 'turn-archive' }
  const cat = normalizeModelCatalogInfo({
    models: [
      { provider: 'ext-driver', modelId: 'worker/m1', available: true, executionMode: 'agent_turn', defaultNodeId: 'gpu-1', defaultCwd: '/srv/repo', turnTrace: trace },
      { provider: 'openai', modelId: 'gpt-4o-mini', available: true, turnTrace: { pluginId: 'test:bad', liveDoc: '', archiveDoc: 'turn-archive' } },
    ],
    thinkingLevels: { 'ext-driver/worker/m1': ['off', 'high'] },
    modelTiers: [{ id: 'coding', model: 'ext-driver/worker/m1', available: true, executionMode: 'agent_turn', defaultNodeId: 'gpu-1', defaultCwd: '/srv/repo', turnTrace: trace }],
  })
  for (const item of [cat.models[0], cat.modelTiers?.[0]]) assert.deepEqual([item?.executionMode, item?.defaultNodeId, item?.defaultCwd, item?.turnTrace], ['agent_turn', 'gpu-1', '/srv/repo', trace])
  assert.deepEqual([cat.models[1]?.executionMode, cat.models[1]?.turnTrace], [undefined, undefined])
})

test('回合拆分、未知污染、A→B→C、工具配对、跨 human / reset / rewind 规则', () => {
  const diffLevel = buildTimelineItems([
    mEntry(1, 'faux', 'glm-4.7', [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pwd' } }], { thinkingLevel: 'high' }),
    trEntry(2, 'call-1', '/tmp'), mEntry(3, 'faux', 'glm-4.7', txt('完成'), { thinkingLevel: 'low' }),
  ])
  assert.deepEqual([assistantTurns(diffLevel).length, assistantTurns(diffLevel)[0]!.entryIds, assistantTurns(diffLevel)[0]!.model, boundaryKeys(diffLevel)], [1, [1, 2, 3], { provider: 'faux', model: 'glm-4.7' }, []])

  const sameLevel = buildTimelineItems([mEntry(1, 'faux', 'glm-4.7', txt('一'), { thinkingLevel: 'high' }), mEntry(2, 'faux', 'glm-4.7', txt('二'), { thinkingLevel: 'high' })])
  assert.deepEqual(assistantTurns(sameLevel)[0]!.model, { provider: 'faux', model: 'glm-4.7', thinkingLevel: 'high' })

  const polluted = buildTimelineItems([mEntry(1, 'faux', 'glm-4.7', txt('A'), { thinkingLevel: 'high' }), legEntry(2, txt('未知')), mEntry(3, 'faux', 'glm-4.7', txt('A2'), { thinkingLevel: 'high' })])
  assert.deepEqual([assistantTurns(polluted).length, assistantTurns(polluted)[0]!.model, boundaryKeys(polluted)], [1, undefined, []])

  const ptb = buildTimelineItems([mEntry(1, 'faux', 'glm-4.6', txt('A')), legEntry(2, txt('未知')), mEntry(3, 'faux', 'glm-4.7', txt('B'))])
  assert.deepEqual([assistantTurns(ptb).map((t) => [t.entryIds, t.model]), boundaryKeys(ptb)], [[[[1, 2], undefined], [[3], { provider: 'faux', model: 'glm-4.7' }]], []])

  const unknownFirst = buildTimelineItems([legEntry(1, txt('未知')), mEntry(2, 'faux', 'glm-4.6', txt('A')), mEntry(3, 'faux', 'glm-4.7', txt('B'))])
  assert.deepEqual([assistantTurns(unknownFirst).length, assistantTurns(unknownFirst)[0]!.model, boundaryKeys(unknownFirst)], [1, undefined, []])

  assert.deepEqual(boundaryKeys(buildTimelineItems([hEntry(1, 'q1'), mEntry(2, 'faux', 'glm-4.6', txt('A')), hEntry(3, 'q2'), legEntry(4, txt('未知'))])), [])
  assert.deepEqual(boundaryKeys(buildTimelineItems([hEntry(1, 'q1'), legEntry(2, txt('一')), hEntry(3, 'q2'), legEntry(4, txt('二'))])), [])

  const ab = buildTimelineItems([mEntry(1, 'faux', 'glm-4.6', txt('A')), mEntry(2, 'faux', 'glm-4.7', txt('B'))])
  assert.deepEqual(timelineModelLabels(ab).boundaries.get(assistantTurns(ab)[1]!.key), { model: { provider: 'faux', model: 'glm-4.7' }, label: 'glm-4.7' })

  const abc = buildTimelineItems([mEntry(1, 'faux', 'm-a', txt('A')), mEntry(2, 'faux', 'm-b', txt('B')), mEntry(3, 'openai', 'm-c', txt('C'))])
  const abcT = assistantTurns(abc)
  assert.deepEqual(abcT.map((t) => assistantModelFullLabel(t.model!, enT)), ['faux/m-a', 'faux/m-b', 'openai/m-c'])
  assert.deepEqual(boundaryKeys(abc), [abcT[1]!.key, abcT[2]!.key])

  const toolAB = buildTimelineItems([
    mEntry(1, 'faux', 'glm-4.6', [{ type: 'text', text: '查' }, { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pwd' } }]),
    trEntry(2, 'call-1', '/root/code/helm'), mEntry(3, 'faux', 'glm-4.7', txt('B')),
  ])
  const tTurns = assistantTurns(toolAB)
  assert.deepEqual([tTurns[0]!.entryIds, collectToolTraces([tTurns[0]!])[0]?.status, collectToolTraces([tTurns[0]!])[0]?.resultText, tTurns[1]!.entryIds, collectToolTraces([tTurns[1]!]).length, boundaryKeys(toolAB)],
    [[1, 2], 'done', '/root/code/helm', [3], 0, [tTurns[1]!.key]])

  const crossDiff = buildTimelineItems([hEntry(1, 'q1'), mEntry(2, 'faux', 'glm-4.6', txt('A')), hEntry(3, 'q2'), mEntry(4, 'faux', 'glm-4.7', txt('B'))])
  assert.deepEqual(timelineModelLabels(crossDiff).boundaries.get(assistantTurns(crossDiff)[1]!.key), { model: { provider: 'faux', model: 'glm-4.7' }, label: 'glm-4.7' })
  assert.deepEqual(boundaryKeys(buildTimelineItems([hEntry(1, 'q1'), mEntry(2, 'faux', 'glm-4.7', txt('A')), hEntry(3, 'q2'), mEntry(4, 'faux', 'glm-4.7', txt('B'))])), [])
  assert.deepEqual(boundaryKeys(buildTimelineItems([hEntry(1, 'q'), mEntry(2, 'faux', 'glm-4.6', txt('旧')), { id: 3, kind: 'pi.reset', data: { handoff: 'h' } }, hEntry(4, '新'), mEntry(5, 'faux', 'glm-4.7', txt('新'))])), [])
  const rewound = buildTimelineItems([mEntry(1, 'faux', 'glm-4.6', txt('保留')), mEntry(2, 'faux', 'glm-4.7', txt('覆盖')), { id: 3, kind: 'helmx.rewind', data: { fromEntryId: 2, throughEntryId: 2 } }])
  assert.deepEqual([assistantTurns(rewound).length, assistantTurns(rewound)[0]!.model, boundaryKeys(rewound)], [1, { provider: 'faux', model: 'glm-4.6' }, []])
})

test('live 流式切换、generation.model 实时边界、结算零跳变与 ConversationTimeline SSR 契约', () => {
  assert.equal(assistantTurns(buildTimelineItems([], { live: { conversationId: 1, text: '流式', tools: [], updatedAt: 5 } }))[0]!.model, undefined)
  const merged = buildTimelineItems([mEntry(1, 'faux', 'glm-4.6', txt('A'))], { live: { conversationId: 1, text: '流式', tools: [], updatedAt: 6 } })
  assert.deepEqual([assistantTurns(merged).length, assistantTurns(merged)[0]!.model, boundaryKeys(merged)], [1, { provider: 'faux', model: 'glm-4.6' }, []])
  const split = buildTimelineItems([mEntry(1, 'faux', 'glm-4.6', txt('A')), mEntry(2, 'faux', 'glm-4.7', txt('B'))], { live: { conversationId: 1, text: 'B 流式', tools: [], updatedAt: 7 } })
  assert.ok(assistantTurns(split)[1]!.live && assistantTurns(split)[1]!.segments.some((s) => s.kind === 'text' && s.text.includes('B 流式')))
  assert.deepEqual(boundaryKeys(split), [assistantTurns(split)[1]!.key])

  // live generation.model + external trace
  const extEntries = [hEntry(1, 'q1'), mEntry(2, 'google', 'gemini-4-neon', txt('普通')), hEntry(3, 'q2')]
  const liveWithM: ConversationLive = { conversationId: 1, text: '', tools: [], updatedAt: 10, generation: { taskId: 42, attempt: 1, model: { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'high' } } }
  const extTrace: ExternalTurnTrace = { turnId: 'ext-live-42', taskId: 42, toolSteps: [{ callId: 'ext-bash-1', toolName: 'bash', input: { command: 'ls' }, status: 'running', afterContentIndex: 0 }] }
  const extItems = buildTimelineItems(extEntries, { working: true, live: liveWithM, externalTraces: { live: extTrace } })
  assert.deepEqual(timelineModelLabels(extItems).boundaries.get(assistantTurns(extItems)[1]!.key), { model: { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'high' }, label: 'acp/agy/gemini-4-neon' })
  const extHtml = renderTimeline(extEntries, makeSummary(1, 'working'), liveWithM, extItems)
  for (const re of [/class="model-boundary"/, /aria-label="Effective model switched to acp\/agy\/gemini-4-neon · thinking high"/, /title="Effective model switched: acp\/agy\/gemini-4-neon · thinking high"/, /class="model-boundary-label">.*<span class="mono">acp\/agy\/gemini-4-neon<\/span>/, /title="Effective model: google\/gemini-4-neon"/]) assert.match(extHtml, re)
  assert.ok(!extHtml.includes('title="Effective model: acp/agy/gemini-4-neon') && !extHtml.includes('other/current-config'))

  // 工具回合 live A->B 拆分与结算 key 零跳变
  const toolEntries = [hEntry(1, '查'), mEntry(2, 'faux', 'glm-4.6', [{ type: 'text', text: 'A' }, { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pwd' } }]), trEntry(3, 'call-1', '/root/code/helm')]
  const liveB: ConversationLive = { conversationId: 1, text: 'B 流式', tools: [], updatedAt: 12, generation: { taskId: 55, attempt: 1, model: { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'off' } } }
  const liveItems = buildTimelineItems(toolEntries, { working: true, live: liveB }), liveT = assistantTurns(liveItems)
  const settledItems = buildTimelineItems([...toolEntries, mEntry(4, 'acp', 'agy/gemini-4-neon', txt('B 流式'), { thinkingLevel: 'off' })]), settledT = assistantTurns(settledItems)
  assert.deepEqual([liveT[0]!.key, liveT[1]!.key], [settledT[0]!.key, settledT[1]!.key])
  assert.deepEqual(timelineModelLabels(settledItems).boundaries, timelineModelLabels(liveItems).boundaries)
  const liveBHtml = renderTimeline(toolEntries, makeSummary(1, 'working'), liveB)
  assert.ok(/title="Effective model: faux\/glm-4\.6"/.test(liveBHtml) && /aria-label="Effective model switched to acp\/agy\/gemini-4-neon"/.test(liveBHtml) && !liveBHtml.includes('thinking off') && !liveBHtml.includes('title="Effective model: acp/agy/gemini-4-neon"'))

  // 裸 live
  const bareLive: ConversationLive = { conversationId: 1, text: '未知流式', tools: [], updatedAt: 15 }
  const bareEntries = [hEntry(1, 'q1'), mEntry(2, 'faux', 'glm-4.6', txt('A')), hEntry(3, 'q2')]
  assert.deepEqual([assistantTurns(buildTimelineItems(bareEntries, { working: true, live: bareLive }))[1]!.model, boundaryKeys(buildTimelineItems(bareEntries, { working: true, live: bareLive }))], [undefined, []])
  const bareHtml = renderTimeline(bareEntries, makeSummary(1, 'working'), bareLive)
  assert.ok(!bareHtml.includes('model-boundary') && !bareHtml.includes('other/current-config'))

  // SSR：A->B 边界、跨 provider 消歧、同模型 thinkingLevel、旧格式与 busy
  const abHtml = renderTimeline([hEntry(1, 'q1'), mEntry(2, 'faux', 'glm-4.6', txt('A')), hEntry(3, 'q2'), mEntry(4, 'faux', 'glm-4.7', txt('B'), { thinkingLevel: 'high' })], makeSummary(1, 'idle'))
  // 常驻模型标签只出现在首个已知模型轮；切换后的轮由边界分隔线标注，不再在页脚重复标签。
  for (const re of [/class="model-boundary"/, /aria-label="Effective model switched to faux\/glm-4\.7 · thinking high"/, /title="Effective model switched: faux\/glm-4\.7 · thinking high"/, /title="Effective model: faux\/glm-4\.6"/, /class="mono">glm-4\.6</, /class="mono">glm-4\.7</]) assert.match(abHtml, re)
  assert.ok(!abHtml.includes('title="Effective model: faux/glm-4.7') && !abHtml.includes('other/current-config'))
  assert.doesNotMatch(abHtml, /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u)

  const disambig = renderTimeline([
    hEntry(1, 'q1'), mEntry(2, 'google', 'gemini-4-neon', txt('G')),
    hEntry(3, 'q2'), mEntry(4, 'acp', 'agy/gemini-4-neon', txt('A'), { thinkingLevel: 'off', providerThinkingLevel: 'high' }),
    hEntry(5, 'q3'), mEntry(6, 'acp', 'claude/sonnet', txt('C')),
    hEntry(7, 'q4'), mEntry(8, 'acp', 'codex/sonnet', txt('X')),
  ], makeSummary(1, 'idle'))
  for (const re of [
    /aria-label="Effective model switched to acp\/agy\/gemini-4-neon · thinking high"/,
    /class="model-boundary-label">[^<]*<svg[\s\S]*?<\/svg><span class="mono">acp\/agy\/gemini-4-neon<\/span>/,
    /class="model-boundary-label">[^<]*<svg[\s\S]*?<\/svg><span class="mono">sonnet<\/span>/,
    /class="model-boundary-label">[^<]*<svg[\s\S]*?<\/svg><span class="mono">codex\/sonnet<\/span>/,
    /title="Effective model: google\/gemini-4-neon"/,
  ]) assert.match(disambig, re)
  assert.ok(!disambig.includes('thinking off') && !disambig.includes('title="Effective model: acp/'))

  const twoT = renderTimeline([hEntry(1, 'q1'), mEntry(2, 'faux', 'glm-4.7', txt('A'), { thinkingLevel: 'high' }), hEntry(3, 'q2'), mEntry(4, 'faux', 'glm-4.7', txt('B'), { thinkingLevel: 'low' })], makeSummary(1, 'idle'))
  // 同模型（含思考档位差异）不画边界；第二个同模型轮不再重复常驻标签（其档位在页脚元信息浮层）。
  assert.ok(!twoT.includes('model-boundary') && /title="Effective model: faux\/glm-4\.7 · thinking high"/.test(twoT))
  assert.equal((twoT.match(/title="Effective model: faux\/glm-4\.7/g) ?? []).length, 1)

  const mixT = renderTimeline([hEntry(1, 'q'), mEntry(2, 'faux', 'glm-4.7', txt('A'), { thinkingLevel: 'high' }), mEntry(3, 'faux', 'glm-4.7', txt('B'), { thinkingLevel: 'low' })], makeSummary(1, 'idle'))
  assert.ok(!mixT.includes('model-boundary') && !mixT.includes('思考') && /title="Effective model: faux\/glm-4\.7"/.test(mixT))

  const legHtml = renderTimeline([legEntry(1, txt('旧')), hEntry(2, 'q'), legEntry(3, txt('新'))], makeSummary(1, 'idle'))
  const busyHtml = renderTimeline([mEntry(1, 'faux', 'glm-4.6', txt('A'))], makeSummary(1, 'working'), { conversationId: 1, text: '流式中', tools: [], updatedAt: 9 })
  assert.ok(!legHtml.includes('model-boundary') && !legHtml.includes('实际生成模型') && !busyHtml.includes('model-boundary') && !busyHtml.includes('实际生成模型'))
})

test('模型切换后复用调用 ID 时只更新新回合，落库前后保持回合与工具键', () => {
  const call = { type: 'toolCall', id: 'same', name: 'bash', arguments: { command: 'pwd' } }
  const entries = [hEntry(1, 'check'), mEntry(2, 'p', 'first', [call]), trEntry(3, 'same', 'original')]
  const prefix = buildSettledTimelinePrefix(entries)
  const [original] = collectToolTraces(projectTimeline(prefix))
  const live: ConversationLive = {
    conversationId: 1, text: '', updatedAt: 4, tools: [{ callId: 'same', toolName: 'bash', status: 'running', result: 'next' }],
    generation: { taskId: 2, attempt: 1, model: { provider: 'p', model: 'second' } },
  }
  const switched = projectTimeline(prefix, { live })
  const settled = buildTimelineItems([...entries, mEntry(4, 'p', 'second', [call]), trEntry(5, 'same', 'next')])
  const identities = (items: typeof switched) => assistantTurns(items).map(turn => [turn.key, turn.model, collectToolTraces([turn]).map(t => t.key)])
  assert.deepEqual(identities(switched), identities(settled))
  assert.deepEqual(collectToolTraces(switched).map(t => [t.status, t.resultText]), [['done', 'original'], ['running', 'next']])
  assert.strictEqual(collectToolTraces(switched)[0], original)
  assert.strictEqual(collectToolTraces(projectTimeline(prefix, { live: { ...live, generation: undefined } }))[0], original)
})
