/**
 * 助手实际生成模型边界与标签：
 * - 只基于 pi.assistant entry 的 model[0]（provider/model）派生，
 *   绝不读取 conversation.model 冒充历史事实；
 * - 模型身份只比较 provider+model：thinkingLevel 不参与拆分与边界，
 *   且仅在本回合全部条目一致时才在完整标签中展示；
 * - 相邻 assistant 回合模型不同（含同一工具回合 A→B、以及中间隔了 human
 *   输入的正常对话）在新模型回合前渲染边界，保留 tool-result 配对；
 * - 身份不完整/非法不拆分、不产生边界；回合内混入不可信 entry 时该回合整体
 *   不归因任何已知模型（不把未知内容伪装成已知模型产出）；先未知后已知
 *   不比较、不拆分、不贴标签；
 * - live / rewind 不产生假边界；busy 回合不展示模型标签。
 */
import assert from 'node:assert/strict'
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
  buildAssistantModelBoundaries,
  buildTimelineItems,
  parseAssistantModelIdentity,
  parseLiveModelIdentity,
  sameAssistantModelIdentity,
  type AssistantModelIdentity,
  type AssistantTurn,
} from '../src/conversation/timeline-model.js'
import { makeTestStore as makeMockStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

const enT = createWebTranslator('en')

const e = React.createElement
;(globalThis as Record<string, unknown>).React = React
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')

// ---------------------------------------------------------------------------
// 构造工具
// ---------------------------------------------------------------------------

/** 携带真实生成元数据（provider/model/thinkingLevel）的 pi.assistant entry。 */
function modelAssistantEntry(
  id: string,
  provider: string,
  model: string,
  blocks: unknown[],
  opts: { thinkingLevel?: string; providerThinkingLevel?: string } = {},
): ConversationEntry {
  return {
    id,
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        provider,
        model,
        ...(opts.thinkingLevel !== undefined ? { thinkingLevel: opts.thinkingLevel } : {}),
        ...(opts.providerThinkingLevel !== undefined ? { providerThinkingLevel: opts.providerThinkingLevel } : {}),
        content: blocks,
        timestamp: 1731234510000,
        stopReason: 'stop',
      },
    ],
  }
}

/** 无生成元数据的旧格式 pi.assistant entry。 */
function legacyAssistantEntry(id: string, blocks: unknown[]): ConversationEntry {
  return { id, kind: 'pi.assistant', model: [{ role: 'assistant', content: blocks }] }
}

function humanInputEntry(id: string, text: string): ConversationEntry {
  return { id, kind: 'helmx.input', data: { text, origin: 'human' } }
}

function toolResultEntry(id: string, callId: string, text: string): ConversationEntry {
  return {
    id,
    kind: 'pi.tool-result',
    model: [{ role: 'toolResult', toolCallId: callId, toolName: 'bash', content: [{ type: 'text', text }], isError: false }],
  }
}

const assistantTurns = (items: ReturnType<typeof buildTimelineItems>): AssistantTurn[] =>
  items.filter((i): i is AssistantTurn => i.kind === 'assistant')

const boundaryKeys = (items: ReturnType<typeof buildTimelineItems>): string[] =>
  [...buildAssistantModelBoundaries(items).keys()]

interface TraceShape {
  key: string
  status: string
  resultText?: string
  callId?: string
}

function collectTraces(turn: AssistantTurn): TraceShape[] {
  const traces: TraceShape[] = []
  for (const seg of turn.segments) {
    if (seg.kind === 'tool') traces.push(seg.tool)
    else if (seg.kind === 'step-group') {
      for (const step of seg.steps) if (step.kind === 'tool') traces.push(step.tool)
    }
  }
  return traces
}

// ---------------------------------------------------------------------------
// 1. 身份解析与标签纯函数
// ---------------------------------------------------------------------------

test('parseAssistantModelIdentity：合法形状解析身份；空串与 off 省略，缺失或 off 回退 providerThinkingLevel', () => {
  const entry = modelAssistantEntry('1', 'faux', 'glm-4.7', [{ type: 'text', text: '回答' }], { thinkingLevel: 'high' })
  assert.deepEqual(parseAssistantModelIdentity(entry), { provider: 'faux', model: 'glm-4.7', thinkingLevel: 'high' })

  const noLevel = modelAssistantEntry('2', 'faux', 'glm-4.7', [])
  assert.deepEqual(parseAssistantModelIdentity(noLevel), { provider: 'faux', model: 'glm-4.7' })

  const emptyLevel = modelAssistantEntry('3', 'faux', 'glm-4.7', [], { thinkingLevel: '  ' })
  assert.deepEqual(parseAssistantModelIdentity(emptyLevel), { provider: 'faux', model: 'glm-4.7' })

  // thinkingLevel === 'off'（忽略大小写与空白）视为未开启思考，绝不拼接 · thinking off
  const offLevel = modelAssistantEntry('4', 'faux', 'glm-4.7', [], { thinkingLevel: 'off' })
  assert.deepEqual(parseAssistantModelIdentity(offLevel), { provider: 'faux', model: 'glm-4.7' })
  const offUpper = modelAssistantEntry('5', 'faux', 'glm-4.7', [], { thinkingLevel: ' OFF ' })
  assert.deepEqual(parseAssistantModelIdentity(offUpper), { provider: 'faux', model: 'glm-4.7' })
  assert.equal(assistantModelFullLabel(parseAssistantModelIdentity(offLevel)!, enT), 'faux/glm-4.7')

  // thinkingLevel 缺省或为 off 时，回退 providerThinkingLevel（非 off）
  const fallbackFromMissing = modelAssistantEntry('6', 'acp', 'agy/gemini-4-neon-high', [], {
    providerThinkingLevel: 'high',
  })
  assert.deepEqual(parseAssistantModelIdentity(fallbackFromMissing), {
    provider: 'acp',
    model: 'agy/gemini-4-neon-high',
    thinkingLevel: 'high',
  })
  const fallbackFromOff = modelAssistantEntry('7', 'acp', 'agy/gemini-4-neon-high', [], {
    thinkingLevel: 'off',
    providerThinkingLevel: 'high',
  })
  assert.deepEqual(parseAssistantModelIdentity(fallbackFromOff), {
    provider: 'acp',
    model: 'agy/gemini-4-neon-high',
    thinkingLevel: 'high',
  })
  // providerThinkingLevel 自身为 off 或空白时同样忽略
  const bothOff = modelAssistantEntry('8', 'acp', 'agy/gemini-4-neon', [], {
    thinkingLevel: 'off',
    providerThinkingLevel: 'OFF',
  })
  assert.deepEqual(parseAssistantModelIdentity(bothOff), { provider: 'acp', model: 'agy/gemini-4-neon' })
  // 显式非 off 的 thinkingLevel 优先于 providerThinkingLevel
  const explicitWins = modelAssistantEntry('9', 'acp', 'agy/gemini-4-neon', [], {
    thinkingLevel: 'low',
    providerThinkingLevel: 'high',
  })
  assert.deepEqual(parseAssistantModelIdentity(explicitWins), {
    provider: 'acp',
    model: 'agy/gemini-4-neon',
    thinkingLevel: 'low',
  })
})

test('parseLiveModelIdentity：仅从 live.generation.model 严格解析并忽略 off 档位', () => {
  assert.equal(parseLiveModelIdentity(undefined), undefined)
  assert.equal(
    parseLiveModelIdentity({ conversationId: 1, text: 'hi', tools: [], updatedAt: 1 }),
    undefined,
  )
  assert.equal(
    parseLiveModelIdentity({
      conversationId: 1,
      text: 'hi',
      tools: [],
      updatedAt: 1,
      generation: { taskId: 1, attempt: 1, model: { provider: '  ', model: 'glm-4.7' } },
    }),
    undefined,
  )
  assert.equal(
    parseLiveModelIdentity({
      conversationId: 1,
      text: 'hi',
      tools: [],
      updatedAt: 1,
      generation: { taskId: 1, attempt: 1, model: { provider: 'faux', model: '' } },
    }),
    undefined,
  )
  assert.deepEqual(
    parseLiveModelIdentity({
      conversationId: 1,
      text: 'hi',
      tools: [],
      updatedAt: 1,
      generation: { taskId: 1, attempt: 1, model: { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'off' } },
    }),
    { provider: 'acp', model: 'agy/gemini-4-neon' },
  )
  assert.deepEqual(
    parseLiveModelIdentity({
      conversationId: 1,
      text: 'hi',
      tools: [],
      updatedAt: 1,
      generation: { taskId: 1, attempt: 1, model: { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'high' } },
    }),
    { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'high' },
  )
})

test('parseAssistantModelIdentity：身份不完整/非法返回 undefined，绝不伪造', () => {
  // provider / model 缺失或空白
  assert.equal(parseAssistantModelIdentity(modelAssistantEntry('1', '', 'glm-4.7', [])), undefined)
  assert.equal(parseAssistantModelIdentity(modelAssistantEntry('2', 'faux', '  ', [])), undefined)
  // 首消息角色不是 assistant（model[0] 非 AssistantMessage）
  assert.equal(
    parseAssistantModelIdentity({
      id: '3',
      kind: 'pi.assistant',
      model: [{ role: 'user', content: 'x', provider: 'faux', model: 'glm-4.7' }],
    }),
    undefined,
  )
  // model 非数组 / 空数组 / 首元素非对象
  assert.equal(parseAssistantModelIdentity({ id: '4', kind: 'pi.assistant' }), undefined)
  assert.equal(parseAssistantModelIdentity({ id: '5', kind: 'pi.assistant', model: [] }), undefined)
  assert.equal(parseAssistantModelIdentity({ id: '6', kind: 'pi.assistant', model: ['x'] }), undefined)
  // 非 pi.assistant kind（如 pi.tool-result）不解析
  assert.equal(parseAssistantModelIdentity(toolResultEntry('7', 'c1', 'ok')), undefined)
})

test('模型标签：短标签保留网关末段并对 default 末段带前驱命名空间；分割线跨 provider / 同短名消歧', () => {
  const id: AssistantModelIdentity = { provider: 'faux', model: 'glm-4.7', thinkingLevel: 'high' }
  assert.equal(assistantModelShortLabel(id), 'glm-4.7')
  assert.equal(assistantModelFullLabel(id, enT), 'faux/glm-4.7 · thinking high')
  assert.equal(assistantModelFullLabel({ provider: 'faux', model: 'glm-4.7' }, enT), 'faux/glm-4.7')
  // 与 Composer 模型按钮同口径：常规多段取末段；末段为 default 且有前驱段时保留 <prev>/<last>
  assert.equal(assistantModelShortLabel({ provider: 'p', model: 'vendor/glm-4.7' }), 'glm-4.7')
  assert.equal(assistantModelShortLabel({ provider: 'acp', model: 'claude/default' }), 'claude/default')
  assert.equal(assistantModelShortLabel({ provider: 'acp', model: 'team/codex/DEFAULT' }), 'codex/DEFAULT')
  assert.equal(assistantModelShortLabel({ provider: 'p', model: 'default' }), 'default')

  // 模型切换分割线消歧（零 provider 硬编码）
  assert.equal(
    assistantModelBoundaryLabel(
      { provider: 'acp', model: 'agy/gemini-4-neon' },
      { provider: 'google', model: 'gemini-4-neon' },
    ),
    'acp/agy/gemini-4-neon',
  )
  assert.equal(
    assistantModelBoundaryLabel(
      { provider: 'acp', model: 'agy/gemini-4-neon' },
      { provider: 'faux', model: 'glm-4.7' },
    ),
    'acp/agy/gemini-4-neon',
  )
  assert.equal(
    assistantModelBoundaryLabel(
      { provider: 'acp', model: 'claude/default' },
      { provider: 'faux', model: 'glm-4.7' },
    ),
    'acp/claude/default',
  )
  assert.equal(
    assistantModelBoundaryLabel(
      { provider: 'acp', model: 'codex/sonnet' },
      { provider: 'acp', model: 'claude/sonnet' },
    ),
    'codex/sonnet',
  )
  assert.equal(
    assistantModelBoundaryLabel(
      { provider: 'faux', model: 'glm-4.7' },
      { provider: 'faux', model: 'glm-4.6' },
    ),
    'glm-4.7',
  )
  assert.equal(
    assistantModelBoundaryLabel(
      { provider: 'acp', model: 'agy/m2' },
      { provider: 'acp', model: 'agy/m1' },
    ),
    'm2',
  )
  assert.equal(
    assistantModelBoundaryLabel(
      { provider: 'acp', model: 'codex/default' },
      { provider: 'acp', model: 'claude/default' },
    ),
    'codex/default',
  )
})

test('sameAssistantModelIdentity：只比较 provider+model；thinkingLevel 不参与', () => {
  const a: AssistantModelIdentity = { provider: 'faux', model: 'glm-4.7' }
  assert.ok(sameAssistantModelIdentity(a, { provider: 'faux', model: 'glm-4.7' }))
  assert.ok(sameAssistantModelIdentity(a, { provider: 'faux', model: 'glm-4.7', thinkingLevel: 'low' }))
  assert.ok(sameAssistantModelIdentity({ ...a, thinkingLevel: 'high' }, { provider: 'faux', model: 'glm-4.7', thinkingLevel: 'low' }))
  assert.ok(!sameAssistantModelIdentity(a, { provider: 'faux', model: 'glm-4.6' }))
  assert.ok(!sameAssistantModelIdentity(a, { provider: 'other', model: 'glm-4.7' }))
})

// ---------------------------------------------------------------------------
// 2. 回合拆分（模型层；thinkingLevel 不拆分）
// ---------------------------------------------------------------------------

test('同模型不同 thinkingLevel：仍是一个回合、无模型边界，且不伪造单一档位', () => {
  const items = buildTimelineItems([
    modelAssistantEntry('1', 'faux', 'glm-4.7', [
      { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pwd' } },
    ], { thinkingLevel: 'high' }),
    toolResultEntry('2', 'call-1', '/tmp'),
    modelAssistantEntry('3', 'faux', 'glm-4.7', [{ type: 'text', text: '完成' }], { thinkingLevel: 'low' }),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 1, 'provider+model 相同不拆分（thinkingLevel 不是模型身份）')
  assert.deepEqual(turns[0]!.entryIds, ['1', '2', '3'])
  assert.deepEqual(turns[0]!.model, { provider: 'faux', model: 'glm-4.7' }, '档位不一致时整块不展示单一档位')
  assert.deepEqual(boundaryKeys(items), [])
})

test('同模型同 thinkingLevel：归并一个回合，完整标签保留档位', () => {
  const items = buildTimelineItems([
    modelAssistantEntry('1', 'faux', 'glm-4.7', [{ type: 'text', text: '第一段' }], { thinkingLevel: 'high' }),
    modelAssistantEntry('2', 'faux', 'glm-4.7', [{ type: 'text', text: '第二段' }], { thinkingLevel: 'high' }),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 1)
  assert.deepEqual(turns[0]!.model, { provider: 'faux', model: 'glm-4.7', thinkingLevel: 'high' })
})

test('已知 A 后混入未知 entry：回合不拆分、整体不贴模型标签、无边界（不把未知内容伪装成 A）', () => {
  // A 可信 -> 不可信 entry -> 再来一个可信 A：污染持续，不因后续同模型 entry 恢复标签
  const items = buildTimelineItems([
    modelAssistantEntry('1', 'faux', 'glm-4.7', [{ type: 'text', text: '可信段' }], { thinkingLevel: 'high' }),
    legacyAssistantEntry('2', [{ type: 'text', text: '未知模型段' }]),
    modelAssistantEntry('3', 'faux', 'glm-4.7', [{ type: 'text', text: '又一段可信段' }], { thinkingLevel: 'high' }),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 1, '未知 entry 不拆分、不产生边界')
  assert.deepEqual(turns[0]!.entryIds, ['1', '2', '3'])
  assert.equal(turns[0]!.model, undefined, '回合内含未知内容时整体不归因任何已知模型')
  assert.deepEqual(boundaryKeys(items), [])
})

test('污染回合后遇明确不同模型 entry：重新开回合并带新标签；前一回合无标签故无边界', () => {
  const items = buildTimelineItems([
    modelAssistantEntry('1', 'faux', 'glm-4.6', [{ type: 'text', text: 'A 可信段' }]),
    legacyAssistantEntry('2', [{ type: 'text', text: '未知模型段' }]),
    modelAssistantEntry('3', 'faux', 'glm-4.7', [{ type: 'text', text: 'B 明确不同模型' }]),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 2, '比较基准保留：明确不同模型重新开回合')
  assert.deepEqual(turns[0]!.entryIds, ['1', '2'])
  assert.equal(turns[0]!.model, undefined, '含未知内容的回合不贴标签')
  assert.deepEqual(turns[1]!.entryIds, ['3'])
  assert.deepEqual(turns[1]!.model, { provider: 'faux', model: 'glm-4.7' }, '新回合从可信 entry 重新锁定身份')
  // 前一回合无标签：不与其比较、不产生边界（不造假）
  assert.deepEqual(boundaryKeys(items), [])
})

test('先未知后已知：不比较、不拆分、不贴标签（基准从未建立，后续不同模型也不比较）', () => {
  const items = buildTimelineItems([
    legacyAssistantEntry('1', [{ type: 'text', text: '未知模型段' }]),
    modelAssistantEntry('2', 'faux', 'glm-4.6', [{ type: 'text', text: 'A 段' }]),
    modelAssistantEntry('3', 'faux', 'glm-4.7', [{ type: 'text', text: 'B 段' }]),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 1, '首个 entry 未知时不建立比较基准，全回合不比较不拆分')
  assert.equal(turns[0]!.model, undefined)
  assert.deepEqual(boundaryKeys(items), [])
})

test('相邻 assistant entry 模型不同：拆分为两个回合，各自携带实际模型', () => {
  const items = buildTimelineItems([
    modelAssistantEntry('1', 'faux', 'glm-4.6', [{ type: 'text', text: 'A 的回答' }]),
    modelAssistantEntry('2', 'faux', 'glm-4.7', [{ type: 'text', text: 'B 的回答' }]),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 2)
  assert.deepEqual(turns[0]!.model, { provider: 'faux', model: 'glm-4.6' })
  assert.deepEqual(turns[1]!.model, { provider: 'faux', model: 'glm-4.7' })
  assert.deepEqual(turns[0]!.entryIds, ['1'])
  assert.deepEqual(turns[1]!.entryIds, ['2'])
  // 边界锚定新模型回合
  assert.deepEqual(buildAssistantModelBoundaries(items).get(turns[1]!.key), {
    model: { provider: 'faux', model: 'glm-4.7' },
    label: 'glm-4.7',
  })
})

test('同一工具回合 A→B：按新模型 entry 拆分，tool-result 仍与 A 回合配对', () => {
  const items = buildTimelineItems([
    modelAssistantEntry('1', 'faux', 'glm-4.6', [
      { type: 'text', text: '先查一下' },
      { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pwd' } },
    ]),
    toolResultEntry('2', 'call-1', '/root/code/helm'),
    modelAssistantEntry('3', 'faux', 'glm-4.7', [{ type: 'text', text: 'B 收尾回答' }]),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 2, 'A→B 应在新模型 entry 前拆分')
  // A 回合保留 toolCall + tool-result 配对
  assert.deepEqual(turns[0]!.entryIds, ['1', '2'])
  const tracesA = collectTraces(turns[0]!)
  assert.equal(tracesA.length, 1)
  assert.equal(tracesA[0]!.callId, 'call-1')
  assert.equal(tracesA[0]!.status, 'done')
  assert.equal(tracesA[0]!.resultText, '/root/code/helm')
  // B 回合不含 A 的工具
  assert.deepEqual(turns[1]!.entryIds, ['3'])
  assert.equal(collectTraces(turns[1]!).length, 0)
  assert.deepEqual(turns[1]!.model, { provider: 'faux', model: 'glm-4.7' })
  assert.deepEqual(boundaryKeys(items), [turns[1]!.key])
})

test('A→B→C 三段模型：拆分为三个回合，前两个新模型回合各产生一处边界', () => {
  const items = buildTimelineItems([
    modelAssistantEntry('1', 'faux', 'm-a', [{ type: 'text', text: 'A' }]),
    modelAssistantEntry('2', 'faux', 'm-b', [{ type: 'text', text: 'B' }]),
    modelAssistantEntry('3', 'openai', 'm-c', [{ type: 'text', text: 'C' }]),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 3)
  assert.equal(assistantModelFullLabel(turns[0]!.model!, enT), 'faux/m-a')
  assert.equal(assistantModelFullLabel(turns[1]!.model!, enT), 'faux/m-b')
  assert.equal(assistantModelFullLabel(turns[2]!.model!, enT), 'openai/m-c')
  // 首个回合无边界；B、C 两个新模型回合各一处
  assert.deepEqual(boundaryKeys(items), [turns[1]!.key, turns[2]!.key])
})

test('正常对话 assistant-human-assistant：跨 human 输入回看，A→B 仍渲染边界', () => {
  const items = buildTimelineItems([
    humanInputEntry('1', '第一问'),
    modelAssistantEntry('2', 'faux', 'glm-4.6', [{ type: 'text', text: 'A 的回答' }]),
    humanInputEntry('3', '第二问'),
    modelAssistantEntry('4', 'faux', 'glm-4.7', [{ type: 'text', text: 'B 的回答' }]),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 2)
  assert.deepEqual(
    buildAssistantModelBoundaries(items).get(turns[1]!.key),
    { model: { provider: 'faux', model: 'glm-4.7' }, label: 'glm-4.7' },
    '跨 human 输入回看最近 assistant 回合，模型不同即边界',
  )
})

test('同模型跨 human 输入的正常对话：不产生边界（回归）', () => {
  const items = buildTimelineItems([
    humanInputEntry('1', '第一问'),
    modelAssistantEntry('2', 'faux', 'glm-4.7', [{ type: 'text', text: 'A' }]),
    humanInputEntry('3', '第二问'),
    modelAssistantEntry('4', 'faux', 'glm-4.7', [{ type: 'text', text: 'B' }]),
  ])
  assert.equal(assistantTurns(items).length, 2)
  assert.deepEqual(boundaryKeys(items), [])
})

test('reset / compaction 上下文边界停止回看：边界后的首个新模型回合无边界', () => {
  const items = buildTimelineItems([
    humanInputEntry('1', '问'),
    modelAssistantEntry('2', 'faux', 'glm-4.6', [{ type: 'text', text: '旧上下文回答' }]),
    { id: '3', kind: 'pi.reset', data: { handoff: 'Handoff summary' } },
    humanInputEntry('4', '新问'),
    modelAssistantEntry('5', 'faux', 'glm-4.7', [{ type: 'text', text: '新上下文回答' }]),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 2)
  assert.deepEqual(boundaryKeys(items), [], '上下文分割线之前的模型历史不与当前回合比较')
})

test('身份不完整/非法：不拆分、不贴标签、不与已知模型比较产生边界', () => {
  // 首个 assistant 身份非法：后续合法身份既不拆分也不冒充
  const items = buildTimelineItems([
    legacyAssistantEntry('1', [{ type: 'text', text: '旧格式回答' }]),
    modelAssistantEntry('2', 'faux', 'glm-4.7', [{ type: 'text', text: '新回答' }]),
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 1, '首身份不可知时不拆分')
  assert.equal(turns[0]!.model, undefined, '首身份不可知时不贴任何模型标签')
  assert.deepEqual(boundaryKeys(items), [])

  // 已知模型回合之后跟未知模型回合（隔 human 输入）：不能与未知比较，无边界
  const mixed = buildTimelineItems([
    humanInputEntry('1', '第一问'),
    modelAssistantEntry('2', 'faux', 'glm-4.6', [{ type: 'text', text: '已知模型回答' }]),
    humanInputEntry('3', '第二问'),
    legacyAssistantEntry('4', [{ type: 'text', text: '未知模型回答' }]),
  ])
  const mixedTurns = assistantTurns(mixed)
  assert.equal(mixedTurns.length, 2)
  assert.equal(mixedTurns[1]!.model, undefined)
  assert.deepEqual(boundaryKeys(mixed), [], '未知模型不与已知模型比较，绝不造假')

  // 两个回合均无身份：维持各自回合，无边界
  const legacy = buildTimelineItems([
    humanInputEntry('1', '第一问'),
    legacyAssistantEntry('2', [{ type: 'text', text: '一' }]),
    humanInputEntry('3', '第二问'),
    legacyAssistantEntry('4', [{ type: 'text', text: '二' }]),
  ])
  assert.equal(assistantTurns(legacy).length, 2)
  assert.deepEqual(boundaryKeys(legacy), [])
})

// ---------------------------------------------------------------------------
// 3. live / rewind 不产生假边界
// ---------------------------------------------------------------------------

test('live 合并：流式内容并入当前回合，不产生假模型边界', () => {
  // 纯 live（尚无任何 assistant entry）：不标模型
  const pureLive = buildTimelineItems([], {
    live: { conversationId: 1, text: '流式回答', tools: [], updatedAt: 5 },
  })
  const liveTurn = assistantTurns(pureLive)[0]!
  assert.equal(liveTurn.live, true)
  assert.equal(liveTurn.model, undefined, '尚无落库 entry 时不标任何模型')

  // A 已落库 + live 继续流式：仍是一个回合，模型是 A 的实际身份
  const items = buildTimelineItems([modelAssistantEntry('1', 'faux', 'glm-4.6', [{ type: 'text', text: 'A 部分' }])], {
    live: { conversationId: 1, text: '流式部分', tools: [], updatedAt: 6 },
  })
  const turns = assistantTurns(items)
  assert.equal(turns.length, 1)
  assert.equal(turns[0]!.live, true)
  assert.deepEqual(turns[0]!.model, { provider: 'faux', model: 'glm-4.6' })
  assert.deepEqual(boundaryKeys(items), [], '首个（唯一）回合无边界')
})

test('live 合并落在拆分后的新模型回合（最后回合）上', () => {
  const items = buildTimelineItems(
    [
      modelAssistantEntry('1', 'faux', 'glm-4.6', [{ type: 'text', text: 'A' }]),
      modelAssistantEntry('2', 'faux', 'glm-4.7', [{ type: 'text', text: 'B' }]),
    ],
    { live: { conversationId: 1, text: 'B 继续流式', tools: [], updatedAt: 7 } },
  )
  const turns = assistantTurns(items)
  assert.equal(turns.length, 2)
  assert.equal(turns[1]!.live, true)
  assert.deepEqual(turns[1]!.model, { provider: 'faux', model: 'glm-4.7' })
  assert.ok(turns[1]!.segments.some((s) => s.kind === 'text' && s.text.includes('B 继续流式')))
  // B 的 entry 已落库：边界如实存在（锚定 B 回合，非 live 时刻）
  assert.deepEqual(boundaryKeys(items), [turns[1]!.key])
})

test('live 携带 generation.model：生成中立即带真实模型身份并渲染切换边界（含零正文 + 外部工具步骤）', () => {
  const entries: ConversationEntry[] = [
    humanInputEntry('1', '第一问'),
    modelAssistantEntry('2', 'google', 'gemini-4-neon', [{ type: 'text', text: '普通模型回答' }]),
    humanInputEntry('3', '切到代理执行'),
  ]
  const liveWithModel: ConversationLive = {
    conversationId: 1,
    text: '',
    tools: [],
    updatedAt: 10,
    generation: {
      taskId: 42,
      attempt: 1,
      model: { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'high' },
    },
  }
  const liveExternalTrace: ExternalTurnTrace = {
    turnId: 'ext-live-42',
    taskId: 42,
    toolSteps: [
      { callId: 'ext-bash-1', toolName: 'bash', input: { command: 'ls' }, status: 'running', afterContentIndex: 0 },
    ],
  }

  const items = buildTimelineItems(entries, {
    working: true,
    live: liveWithModel,
    externalTraces: { live: liveExternalTrace },
  })
  const turns = assistantTurns(items)
  assert.equal(turns.length, 2)
  assert.equal(turns[1]!.live, true)
  assert.deepEqual(turns[1]!.model, { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'high' })
  assert.deepEqual(buildAssistantModelBoundaries(items).get(turns[1]!.key), {
    model: { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'high' },
    label: 'acp/agy/gemini-4-neon',
  })

  // SSR：working 态立即显示切换分割线（消歧标签 + 完整 aria/title），但正在生成的回合不显示 footer 模型标签
  const conv = makeSummary(1, 'working')
  const html = renderToString(
    e(
      HostStoreProviders,
      { value: makeMockStore({ conversations: [conv] }) },
      e(ConversationTimeline, {
        conversation: conv,
        detailEntries: entries,
        live: liveWithModel,
        timelineItems: items,
        onRequestEdit: () => {},
      }),
    ),
  )
  assert.match(html, /class="model-boundary"/)
  assert.match(html, /aria-label="Effective model switched to acp\/agy\/gemini-4-neon · thinking high"/)
  assert.match(html, /title="Effective model switched: acp\/agy\/gemini-4-neon · thinking high"/)
  assert.match(html, /class="model-boundary-label">.*<span class="mono">acp\/agy\/gemini-4-neon<\/span>/)
  // 第一个已结算回合保留 footer 标签；第二个生成中回合不渲染 footer 模型标签
  assert.match(html, /title="Effective model: google\/gemini-4-neon"/)
  assert.ok(!html.includes('title="Effective model: acp/agy/gemini-4-neon'), '生成中回合 footer 不应展示模型标签')
  assert.ok(!html.includes('other/current-config'), '绝不读取 conversation.model')
})

test('工具回合中 live 模型切换 A→B：立即在流式态拆分为两回合、展示边界且结算后 key 零跳变', () => {
  const entries: ConversationEntry[] = [
    humanInputEntry('1', '先查后换模型'),
    modelAssistantEntry('2', 'faux', 'glm-4.6', [
      { type: 'text', text: 'A 先调用工具' },
      { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pwd' } },
    ]),
    toolResultEntry('3', 'call-1', '/root/code/helm'),
  ]
  const liveB: ConversationLive = {
    conversationId: 1,
    text: 'B 正在流式总结',
    tools: [],
    updatedAt: 12,
    generation: {
      taskId: 55,
      attempt: 1,
      model: { provider: 'acp', model: 'agy/gemini-4-neon', thinkingLevel: 'off' },
    },
  }

  const liveItems = buildTimelineItems(entries, { working: true, live: liveB })
  const liveTurns = assistantTurns(liveItems)
  assert.equal(liveTurns.length, 2, '工具回合内 live 切换模型应立即拆出新回合 B')
  // A 回合已结算并保留工具结果配对
  assert.equal(liveTurns[0]!.live, false)
  assert.deepEqual(liveTurns[0]!.entryIds, ['2', '3'])
  assert.deepEqual(liveTurns[0]!.model, { provider: 'faux', model: 'glm-4.6' })
  assert.equal(collectTraces(liveTurns[0]!)[0]?.status, 'done')
  // B 回合为 live，带新模型身份且 off 档位已省略
  assert.equal(liveTurns[1]!.live, true)
  assert.deepEqual(liveTurns[1]!.entryIds, [])
  assert.deepEqual(liveTurns[1]!.model, { provider: 'acp', model: 'agy/gemini-4-neon' })
  assert.ok(liveTurns[1]!.segments.some((s) => s.kind === 'text' && s.text === 'B 正在流式总结'))
  assert.deepEqual(buildAssistantModelBoundaries(liveItems).get(liveTurns[1]!.key), {
    model: { provider: 'acp', model: 'agy/gemini-4-neon' },
    label: 'acp/agy/gemini-4-neon',
  })

  // 结算后 React key 与边界锚定完全一致（零布局跳变）
  const settledItems = buildTimelineItems([
    ...entries,
    modelAssistantEntry('4', 'acp', 'agy/gemini-4-neon', [{ type: 'text', text: 'B 正在流式总结' }], { thinkingLevel: 'off' }),
  ])
  const settledTurns = assistantTurns(settledItems)
  assert.equal(settledTurns.length, 2)
  assert.equal(liveTurns[0]!.key, settledTurns[0]!.key)
  assert.equal(liveTurns[1]!.key, settledTurns[1]!.key)
  assert.deepEqual(buildAssistantModelBoundaries(settledItems), buildAssistantModelBoundaries(liveItems))

  // SSR：A 的 footer 正常展示，B 上方立即出现分割线且 B 无 footer 标签，且无 thinking off
  const html = renderTimeline(entries, makeSummary(1, 'working'), liveB)
  assert.match(html, /title="Effective model: faux\/glm-4\.6"/)
  assert.match(html, /class="model-boundary"/)
  assert.match(html, /aria-label="Effective model switched to acp\/agy\/gemini-4-neon"/)
  assert.ok(!html.includes('thinking off'), 'off 档位不应出现在标签中')
  assert.ok(!html.includes('title="Effective model: acp/agy/gemini-4-neon"'), 'B 仍在生成中，footer 不显示模型标签')
})

test('裸 live（无 generation.model）：跨回合流式仍保持 model: undefined 且不伪造边界', () => {
  const entries: ConversationEntry[] = [
    humanInputEntry('1', '第一问'),
    modelAssistantEntry('2', 'faux', 'glm-4.6', [{ type: 'text', text: 'A 回答' }]),
    humanInputEntry('3', '第二问'),
  ]
  const bareLive: ConversationLive = { conversationId: 1, text: '未知来源流式', tools: [], updatedAt: 15 }
  const items = buildTimelineItems(entries, { working: true, live: bareLive })
  const turns = assistantTurns(items)
  assert.equal(turns.length, 2)
  assert.equal(turns[1]!.live, true)
  assert.equal(turns[1]!.model, undefined, '无 generation.model 时绝不伪造模型身份')
  assert.deepEqual(boundaryKeys(items), [], '无 generation.model 时绝不产生假边界')
  const html = renderTimeline(entries, makeSummary(1, 'working'), bareLive)
  assert.ok(!html.includes('model-boundary'))
  assert.ok(!html.includes('other/current-config'))
})

test('rewind 覆盖的新模型 entry 不产生边界（被覆盖历史不参与派生）', () => {
  const items = buildTimelineItems([
    modelAssistantEntry('1', 'faux', 'glm-4.6', [{ type: 'text', text: '保留的回答' }]),
    modelAssistantEntry('2', 'faux', 'glm-4.7', [{ type: 'text', text: '被覆盖的回答' }]),
    { id: '3', kind: 'helmx.rewind', data: { fromEntryId: 2, throughEntryId: 2 } },
  ])
  const turns = assistantTurns(items)
  assert.equal(turns.length, 1)
  assert.deepEqual(turns[0]!.model, { provider: 'faux', model: 'glm-4.6' })
  assert.deepEqual(boundaryKeys(items), [])
})

// ---------------------------------------------------------------------------
// 4. ConversationTimeline 界面渲染契约
// ---------------------------------------------------------------------------

function makeSummary(id: number, status: 'idle' | 'working'): ConversationSummary {
  return {
    id,
    title: '测试会话',
    profileId: 'default',
    tags: [],
    cwd: '/root/test',
    model: 'other/current-config',
    thinkingLevel: '',
    status,
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1000,
    updatedAt: 2000,
  }
}

function renderTimeline(entries: ConversationEntry[], conv: ConversationSummary, live?: ConversationLive): string {
  return renderToString(
    e(
      HostStoreProviders,
      { value: makeMockStore({ conversations: [conv] }) },
      e(ConversationTimeline, {
        conversation: conv,
        detailEntries: entries,
        ...(live !== undefined ? { live } : {}),
        onRequestEdit: () => {},
      }),
    ),
  )
}

test('ConversationTimeline：assistant-human-assistant 的 A→B 渲染边界与各块标签', () => {
  const conv = makeSummary(1, 'idle')
  const entries: ConversationEntry[] = [
    humanInputEntry('1', '第一问'),
    modelAssistantEntry('2', 'faux', 'glm-4.6', [{ type: 'text', text: 'A 的回答' }]),
    humanInputEntry('3', '第二问'),
    modelAssistantEntry('4', 'faux', 'glm-4.7', [{ type: 'text', text: 'B 的回答' }], { thinkingLevel: 'high' }),
  ]
  const html = renderTimeline(entries, conv)

  // 边界锚定 B 回合之前，短标签 + 完整值 title（不使用 conversation.model）
  assert.match(html, /class="model-boundary"/)
  assert.match(html, /aria-label="Effective model switched to faux\/glm-4\.7 · thinking high"/)
  assert.match(html, /title="Effective model switched: faux\/glm-4\.7 · thinking high"/)
  assert.ok(!html.includes('other/current-config'), '绝不读取当前会话配置冒充历史')

  // 各块 footer 实际模型短标签与完整值
  assert.match(html, /title="Effective model: faux\/glm-4\.6"/)
  assert.match(html, /title="Effective model: faux\/glm-4\.7 · thinking high"/)
  assert.match(html, /class="mono">glm-4\.6</)
  assert.match(html, /class="mono">glm-4\.7</)

  // 极简无 Emoji
  assert.doesNotMatch(html, /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u)
})

test('ConversationTimeline：跨 provider 与同短名消歧分割线渲染，footer 保持短标签', () => {
  const conv = makeSummary(1, 'idle')
  const entries: ConversationEntry[] = [
    humanInputEntry('1', '第一问'),
    modelAssistantEntry('2', 'google', 'gemini-4-neon', [{ type: 'text', text: 'Google 回答' }]),
    humanInputEntry('3', '第二问'),
    modelAssistantEntry('4', 'acp', 'agy/gemini-4-neon', [{ type: 'text', text: 'ACP agy 回答' }], {
      thinkingLevel: 'off',
      providerThinkingLevel: 'high',
    }),
    humanInputEntry('5', '第三问'),
    modelAssistantEntry('6', 'acp', 'claude/sonnet', [{ type: 'text', text: 'ACP claude 回答' }]),
    humanInputEntry('7', '第四问'),
    modelAssistantEntry('8', 'acp', 'codex/sonnet', [{ type: 'text', text: 'ACP codex 回答' }]),
  ]
  const html = renderTimeline(entries, conv)

  // google/gemini-4-neon -> acp/agy/gemini-4-neon：分割线展示 acp/agy/gemini-4-neon，aria/title 含回退的 thinking high
  assert.match(html, /aria-label="Effective model switched to acp\/agy\/gemini-4-neon · thinking high"/)
  assert.match(html, /class="model-boundary-label">[^<]*<svg[\s\S]*?<\/svg><span class="mono">acp\/agy\/gemini-4-neon<\/span>/)
  // acp/agy/gemini-4-neon -> acp/claude/sonnet：同 provider 不同短名，分割线展示 sonnet
  assert.match(html, /class="model-boundary-label">[^<]*<svg[\s\S]*?<\/svg><span class="mono">sonnet<\/span>/)
  // acp/claude/sonnet -> acp/codex/sonnet：同 provider 撞短名，分割线展示 codex/sonnet
  assert.match(html, /class="model-boundary-label">[^<]*<svg[\s\S]*?<\/svg><span class="mono">codex\/sonnet<\/span>/)
  // footer 仍保持短标签且不出现 thinking off
  assert.match(html, /title="Effective model: acp\/agy\/gemini-4-neon · thinking high"/)
  assert.ok(!html.includes('thinking off'))
})

test('ConversationTimeline：同模型不同 thinkingLevel 不渲染边界；回合内档位混合时 title 不伪造单一档位', () => {
  // 跨 human 的两个回合各自档位一致：无边界，各自如实展示自己的档位
  const twoTurns = renderTimeline(
    [
      humanInputEntry('1', '第一问'),
      modelAssistantEntry('2', 'faux', 'glm-4.7', [{ type: 'text', text: 'A' }], { thinkingLevel: 'high' }),
      humanInputEntry('3', '第二问'),
      modelAssistantEntry('4', 'faux', 'glm-4.7', [{ type: 'text', text: 'B' }], { thinkingLevel: 'low' }),
    ],
    makeSummary(1, 'idle'),
  )
  assert.ok(!twoTurns.includes('model-boundary'), '同模型（仅档位不同）不渲染模型切换边界')
  assert.match(twoTurns, /title="Effective model: faux\/glm-4\.7 · thinking high"/)
  assert.match(twoTurns, /title="Effective model: faux\/glm-4\.7 · thinking low"/)

  // 同一回合内档位混合：不拆分、无边界，title 不伪造单一档位（只给 provider/model）
  const mixedTurn = renderTimeline(
    [
      humanInputEntry('1', '问'),
      modelAssistantEntry('2', 'faux', 'glm-4.7', [{ type: 'text', text: '第一段' }], { thinkingLevel: 'high' }),
      modelAssistantEntry('3', 'faux', 'glm-4.7', [{ type: 'text', text: '第二段' }], { thinkingLevel: 'low' }),
    ],
    makeSummary(1, 'idle'),
  )
  assert.ok(!mixedTurn.includes('model-boundary'))
  assert.match(mixedTurn, /title="Effective model: faux\/glm-4\.7"/)
  assert.ok(!mixedTurn.includes('思考'), '回合内档位不一致时完整标签不出现任何单一档位')
})

test('ConversationTimeline：身份缺失不渲染边界与标签；busy 回合不展示模型标签', () => {
  // 旧格式（无 provider/model）：无边界、无标签
  const idle = renderTimeline(
    [
      legacyAssistantEntry('1', [{ type: 'text', text: '旧回答' }]),
      humanInputEntry('2', '再问'),
      legacyAssistantEntry('3', [{ type: 'text', text: '新回答' }]),
    ],
    makeSummary(1, 'idle'),
  )
  assert.ok(!idle.includes('model-boundary'))
  assert.ok(!idle.includes('实际生成模型'))

  // working + live：回合 busy（含待生成内容），不展示 footer 模型标签，也无边界
  const working = renderTimeline(
    [modelAssistantEntry('1', 'faux', 'glm-4.6', [{ type: 'text', text: 'A 部分' }])],
    makeSummary(1, 'working'),
    { conversationId: 1, text: '流式中', tools: [], updatedAt: 9 },
  )
  assert.ok(!working.includes('实际生成模型'), 'busy 回合不把待生成内容归属任何模型')
  assert.ok(!working.includes('model-boundary'))
})

test('normalizeModelCatalogInfo: preserves executionMode, defaultNodeId, defaultCwd, and turnTrace on models and modelTiers', () => {
  const catalog = normalizeModelCatalogInfo({
    models: [
      {
        provider: 'ext-driver',
        modelId: 'worker/m1',
        available: true,
        executionMode: 'agent_turn',
        defaultNodeId: 'gpu-1',
        defaultCwd: '/srv/repo',
        turnTrace: { pluginId: 'test:driver', liveDoc: 'turn-live', archiveDoc: 'turn-archive' },
      },
      {
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        available: true,
        turnTrace: { pluginId: 'test:bad', liveDoc: '', archiveDoc: 'turn-archive' },
      },
    ],
    thinkingLevels: { 'ext-driver/worker/m1': ['off', 'high'] },
    modelTiers: [
      {
        id: 'coding',
        model: 'ext-driver/worker/m1',
        available: true,
        executionMode: 'agent_turn',
        defaultNodeId: 'gpu-1',
        defaultCwd: '/srv/repo',
        turnTrace: { pluginId: 'test:driver', liveDoc: 'turn-live', archiveDoc: 'turn-archive' },
      },
    ],
  })
  assert.equal(catalog.models[0]?.executionMode, 'agent_turn')
  assert.equal(catalog.models[0]?.defaultNodeId, 'gpu-1')
  assert.equal(catalog.models[0]?.defaultCwd, '/srv/repo')
  assert.deepEqual(catalog.models[0]?.turnTrace, {
    pluginId: 'test:driver',
    liveDoc: 'turn-live',
    archiveDoc: 'turn-archive',
  })
  assert.equal(catalog.models[1]?.executionMode, undefined)
  assert.equal(catalog.models[1]?.turnTrace, undefined, 'malformed turnTrace must be stripped cleanly')
  assert.equal(catalog.modelTiers?.[0]?.executionMode, 'agent_turn')
  assert.equal(catalog.modelTiers?.[0]?.defaultNodeId, 'gpu-1')
  assert.equal(catalog.modelTiers?.[0]?.defaultCwd, '/srv/repo')
  assert.deepEqual(catalog.modelTiers?.[0]?.turnTrace, {
    pluginId: 'test:driver',
    liveDoc: 'turn-live',
    archiveDoc: 'turn-archive',
  })
})
