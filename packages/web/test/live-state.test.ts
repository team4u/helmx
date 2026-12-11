import assert from 'node:assert/strict'
import { test } from 'vitest'
import { isPluginSummaryActive as protocolIsPluginSummaryActive } from '@helmx/protocol/browser'
import type { ConversationDetail, ConversationLive, ConversationSummary, HelmxSnapshot } from '@helmx/protocol'
import { applyConversationEntry, applyEventFrame, applyResumedConversationLives, applySnapshot, applyTransientLiveDeltaFrame, applyTransientLiveFrame, clearPendingEntries, emptyLiveState, entryMatchesReference, evictConversationDetails, isPluginSummaryActive, mergeConversationDetail, omitPluginDocLoadErrors, parseResumedConversationLives, reconcilePluginsState, sortNodes, sseClientTimings, SseParser } from '../src/lib/live-state.js'
import {
  assetsApi,
  conversationsApi,
  coreRpc,
  getAuthTokenEpoch,
  normalizeModelCatalogInfo,
  setStoredToken,
} from '../src/lib/api.js'
import type { NodeInfo } from '@helmx/protocol'

const conv: ConversationSummary = { id: 1, title: '助理', profileId: 'assistant', cwd: '/tmp', model: '', thinkingLevel: '', status: 'idle', tags: [], stateChangeSeq: 1, completionSeq: 0, unread: false, pinned: true, pendingAskCount: 0, createdAt: 0, updatedAt: 0 }
const snapshot: HelmxSnapshot = { bootId: 'test-boot', seq: 10, conversations: [conv], pendingAsks: [], plugins: [], ui: [] }

test('SSE 分段 CRLF、多 data 行与注释不能丢帧', () => {
  const messages: Array<{ event: string; data: string }> = []
  const parser = new SseParser((message) => messages.push(message))
  parser.push(': heartbeat\r')
  parser.push('\nevent: snapshot\r\ndata: {"seq":\r')
  parser.push('\ndata: 10}\r\n\r')
  parser.push('\nevent: notification\ndata: {"text":"中文"}\n\n')
  assert.deepEqual(messages, [{ event: 'snapshot', data: '{"seq":\n10}' }, { event: 'notification', data: '{"text":"中文"}' }])
})

test('会话列表排序仅遵循 pinned 与 updatedAt（不按固定 id=1 特判置顶）', () => {
  const c1: ConversationSummary = { ...conv, id: 1, pinned: false, updatedAt: 100 }
  const c2: ConversationSummary = { ...conv, id: 2, pinned: false, updatedAt: 300 }
  const c3: ConversationSummary = { ...conv, id: 3, pinned: true, updatedAt: 50 }
  const state = applySnapshot(emptyLiveState(), { ...snapshot, conversations: [c1, c2, c3] })
  assert.deepEqual(state.conversations.map((item) => item.id), [3, 2, 1])
})

test('重连快照 SWR 保活存在会话的详情并清理已删会话与过时插件文档，重复帧忽略而缺帧要求重新同步', () => {
  const existingDetail: ConversationDetail = {
    ...conv,
    entries: [{ id: '1', kind: 'helmx.input', data: { text: 'hi' } }],
    nextCursor: 'cur-1',
    contextUsage: { tokens: 1200, contextWindow: 8000 },
  }
  const deletedConv: ConversationSummary = { ...conv, id: 99, title: '已删会话' }
  const before = {
    ...emptyLiveState(),
    pluginDocs: { 'p/index': { old: true } },
    conversationDetails: {
      1: existingDetail,
      99: { ...deletedConv, entries: [{ id: '2', kind: 'pi.assistant' }] },
    },
  }
  const next = applySnapshot(before, {
    ...snapshot,
    conversations: [{ ...conv, title: '新标题' }],
  })
  assert.deepEqual(next.pluginDocs, {})
  assert.equal(next.conversationDetails[99], undefined, '已删除会话的 detail 必须清理')
  assert.equal(next.conversationDetails[1]?.entries.length, 1, '仍存在会话的 detail 条目必须 SWR 保活')
  assert.equal(next.conversationDetails[1]?.nextCursor, 'cur-1')
  assert.equal(next.conversationDetails[1]?.title, '新标题', '同步合并最新摘要字段')
  assert.deepEqual(next.conversationDetails[1]?.contextUsage, { tokens: 1200, contextWindow: 8000 })
  assert.equal(applyEventFrame(next, { seq: 10, event: { type: 'conversation.deleted', conversationId: 1 } }), next)
  assert.throws(() => applyEventFrame(next, { seq: 12, event: { type: 'notification', level: 'info', title: 'lost' } }), /sequence gap/)
  assert.equal(applyEventFrame(next, { seq: 11, event: { type: 'custom', payload: 1 } }).seq, 11)
})

test('快照 pluginDocs 直投写入 pluginDocs 映射，非法形状显式拒绝', () => {
  const state = applySnapshot(emptyLiveState(), {
    ...snapshot,
    pluginDocs: [
      { pluginId: 'builtin:workflow', name: 'runs', value: { runs: [] } },
      { pluginId: 'p2', name: 'index', value: 42 },
    ],
  })
  assert.deepEqual(state.pluginDocs, {
    'builtin:workflow/runs': { runs: [] },
    'p2/index': 42,
  })
  assert.throws(() => applySnapshot(emptyLiveState(), { ...snapshot, pluginDocs: 'bad' as unknown as HelmxSnapshot['pluginDocs'] }), /[Ii]nvalid/)
  assert.throws(
    () => applySnapshot(emptyLiveState(), { ...snapshot, pluginDocs: [{ pluginId: 1, name: 'x', value: null } as unknown as NonNullable<HelmxSnapshot['pluginDocs']>[number]] }),
    /[Ii]nvalid/,
  )
})

test('HTTP 详情返回时不得覆盖已收到的 SSE 新消息与摘要，历史游标能耗尽', () => {
  let state = applySnapshot(emptyLiveState(), snapshot)
  const detail: ConversationDetail = { ...conv, entries: [{ id: '2', kind: 'helmx.input' }], nextCursor: 'older' }
  state = mergeConversationDetail(state, detail)
  state = applyEventFrame(state, { seq: 11, event: { type: 'conversation.entry', conversationId: 1, entry: { id: '3', kind: 'pi.assistant' } } })
  state = applyEventFrame(state, { seq: 12, event: { type: 'conversation.upsert', conversation: { ...conv, title: '新标题' } } })
  state = mergeConversationDetail(state, detail)
  assert.deepEqual(state.conversationDetails[1]?.entries.map((entry) => entry.id), ['2', '3'])
  assert.equal(state.conversationDetails[1]?.title, '新标题')
  state = mergeConversationDetail(state, { ...conv, entries: [{ id: '1', kind: 'helmx.input' }] }, true)
  assert.deepEqual(state.conversationDetails[1]?.entries.map((entry) => entry.id), ['1', '2', '3'])
  assert.equal(state.conversationDetails[1]?.nextCursor, undefined)
})

test('同一批到达的 ask.upsert/resolved 记录准确，插件停用清除公开文档', () => {
  let state = applySnapshot(emptyLiveState(), snapshot)
  const ask = { id: 'a', conversationId: 1, title: '确认', fields: [], status: 'pending', createdAt: 1 } as const
  state = applyEventFrame(state, { seq: 11, event: { type: 'ask.upsert', ask: { ...ask, fields: [] } } })
  state = applyEventFrame(state, { seq: 12, event: { type: 'ask.resolved', askId: 'a', status: 'superseded' } })
  assert.deepEqual(state.pendingAsks, [])
  state = { ...state, pluginDocs: { 'p/doc': { secret: false } } }
  const plugin = { id: 'p', name: 'P', version: '1', enabled: false, hooks: [], actions: [], tools: [] }
  state = applyEventFrame(state, { seq: 13, event: { type: 'plugin.changed', plugin, ui: [] } })
  assert.deepEqual(state.pluginDocs, {})
})

test('SSE 消息先于首次 HTTP 详情返回时，仅在途加载会话暂存并在补齐详情后保留新回复', () => {
  let state = applySnapshot(emptyLiveState(), snapshot)
  state = applyEventFrame(
    state,
    { seq: 11, event: { type: 'conversation.entry', conversationId: 1, entry: { id: '5', kind: 'pi.assistant' } } },
    { pendingDetailIds: new Set([1]) },
  )
  assert.deepEqual(state.pendingEntries[1]?.map((e) => e.id), ['5'])
  state = mergeConversationDetail(state, { ...conv, entries: [{ id: '4', kind: 'helmx.input' }] })
  assert.deepEqual(state.conversationDetails[1]?.entries.map((entry) => entry.id), ['4', '5'])
  assert.deepEqual(state.pendingEntries, {})
})

test('未加载且不在途拉取的会话收到 conversation.entry 时不写入 pendingEntries 且正常推进 seq', () => {
  const initial = applySnapshot(emptyLiveState(), snapshot)
  const next = applyEventFrame(initial, {
    seq: 11,
    event: { type: 'conversation.entry', conversationId: 99, entry: { id: '100', kind: 'pi.assistant' } },
  })
  assert.equal(next.seq, 11)
  assert.deepEqual(next.pendingEntries, {})
  assert.equal(next.conversationDetails, initial.conversationDetails)
})

test('列表摘要缺 contextUsage 时，HTTP 详情首读带回的用量补进列表与详情（内核首次填充静默不发 SSE 帧）', () => {
  let state = applySnapshot(emptyLiveState(), snapshot) // 重启后快照：摘要无 contextUsage
  const usage = { tokens: 25_000, contextWindow: 100_000 }
  state = mergeConversationDetail(state, { ...conv, entries: [], contextUsage: usage })
  // ConversationPane 向 Composer 传 summary ?? detail：列表摘要必须带用量，胶囊才能渲染
  assert.deepEqual(state.conversations.find((c) => c.id === 1)?.contextUsage, usage)
  assert.deepEqual(state.conversationDetails[1]?.contextUsage, usage)
})

test('列表摘要已有 contextUsage 时保留 SSE 权威值，旧 HTTP 详情不得回退', () => {
  const fresh = { tokens: 50_000 }
  let state = applySnapshot(emptyLiveState(), snapshot)
  state = applyEventFrame(state, { seq: 11, event: { type: 'conversation.upsert', conversation: { ...conv, contextUsage: fresh } } })
  state = mergeConversationDetail(state, { ...conv, entries: [], contextUsage: { tokens: 12_000 } })
  assert.deepEqual(state.conversations.find((c) => c.id === 1)?.contextUsage, fresh)
  assert.deepEqual(state.conversationDetails[1]?.contextUsage, fresh)
})

test('entryMatchesReference 仅按真实时间线 entry.id 精确匹配（不再兼容旧 entry:/input: 前缀）', () => {
  assert.equal(entryMatchesReference({ id: '4', kind: 'helmx.input', data: { id: 'submission-1' } }, '4'), true)
  assert.equal(entryMatchesReference({ id: '5', kind: 'pi.assistant' }, '5'), true)
  assert.equal(entryMatchesReference({ id: '4', kind: 'helmx.input', data: { id: 'submission-1' } }, 'input:submission-1'), false)
  assert.equal(entryMatchesReference({ id: '5', kind: 'pi.assistant' }, 'entry:5'), false)
  assert.equal(entryMatchesReference({ id: '4', kind: 'helmx.input', data: { id: 'other' } }, '5'), false)
})

test('模型菜单按真实 /api/models 契约组成 provider/model，思考档位缺省为 off', () => {
  const catalog = normalizeModelCatalogInfo({ models: [
    { provider: 'gateway', modelId: 'family/model', available: true },
    { provider: 'anthropic', modelId: 'claude', available: false },
  ], thinkingLevels: { 'gateway/family/model': ['off', 'low', 'high'] } })
  assert.deepEqual(catalog.models, [
    { id: 'gateway/family/model', provider: 'gateway', modelId: 'family/model', available: true, thinkingLevels: ['off', 'low', 'high'] },
    { id: 'anthropic/claude', provider: 'anthropic', modelId: 'claude', available: false, thinkingLevels: ['off'] },
  ])
  assert.equal(catalog.defaultModel, undefined)
  assert.throws(() => normalizeModelCatalogInfo({ models: [{ id: 'fake' }] }), /[Ii]nvalid/)
  assert.throws(() => normalizeModelCatalogInfo([1, 2]), /[Ii]nvalid/)
  assert.equal(normalizeModelCatalogInfo({ models: [] }).models.length, 0)
})

test('模型目录携带全局默认模型', () => {
  const catalog = normalizeModelCatalogInfo({
    models: [],
    thinkingLevels: {},
    defaultModel: 'magpie/group/smart',
    defaultCompactionModel: 'openai/gpt-4o-mini',
    defaultCompactionThinkingLevel: 'low',
  })
  assert.equal(catalog.defaultModel, 'magpie/group/smart')
  assert.equal(catalog.defaultCompactionModel, 'openai/gpt-4o-mini')
  assert.equal(catalog.defaultCompactionThinkingLevel, 'low')
})

test('模型目录窗口字段：真实已知正数透传，未知省略，非法值显式拒绝', () => {
  // 已知正数窗口：透传到 ModelDescriptor
  const known = normalizeModelCatalogInfo({ models: [
    { provider: 'magpie', modelId: 'glm-4.6', available: true, contextWindow: 200_000 },
  ] })
  assert.equal(known.models[0]?.contextWindow, 200_000)

  // 未知窗口：省略字段，不推测、不补缺省
  const unknown = normalizeModelCatalogInfo({ models: [
    { provider: 'magpie', modelId: 'kimi-k2', available: true },
  ] })
  assert.equal('contextWindow' in (unknown.models[0] ?? {}), false)

  // 非法窗口（0 / 负数 / 非有限数 / 非数字）：边界显式拒绝，不静默丢弃
  for (const bad of [0, -128_000, Number.POSITIVE_INFINITY, '200000']) {
    assert.throws(
      () => normalizeModelCatalogInfo({ models: [
        { provider: 'magpie', modelId: 'bad-window', available: true, contextWindow: bad as number },
      ] }),
      /[Ii]nvalid/,
      `contextWindow=${String(bad)} 必须显式拒绝`,
    )
  }
})

const localNode: NodeInfo = { id: 'local', kind: 'local', online: true }
const gpuNode: NodeInfo = { id: 'gpu-box', kind: 'byom', online: false }

const nodesSnapshot: HelmxSnapshot = {
  ...snapshot,
  nodes: [gpuNode, localNode],
}

test('快照 nodes 写入 live.nodes，local 恒在首项且其余按 id 稳定排列', () => {
  assert.equal(emptyLiveState().nodesLoaded, false)
  const state = applySnapshot(emptyLiveState(), nodesSnapshot)
  assert.equal(state.nodesLoaded, true)
  assert.deepEqual(state.nodes.map((n) => n.id), ['local', 'gpu-box'])
  // 缺 nodes 字段时不报错，回退为空且保持 nodesLoaded=false。
  const bare = applySnapshot(emptyLiveState(), snapshot)
  assert.deepEqual(bare.nodes, [])
  assert.equal(bare.nodesLoaded, false)
  // 空数组快照显式标记为已加载空列表。
  const loadedEmpty = applySnapshot(emptyLiveState(), { ...snapshot, nodes: [] })
  assert.deepEqual(loadedEmpty.nodes, [])
  assert.equal(loadedEmpty.nodesLoaded, true)
  // sortNodes：local 置顶、其余稳定。
  const bNode: NodeInfo = { id: 'b', kind: 'byom', online: false }
  const aNode: NodeInfo = { id: 'a', kind: 'byom', online: false }
  assert.deepEqual(sortNodes([bNode, localNode, aNode]).map((n) => n.id), ['local', 'a', 'b'])
})

test('node.changed 事件：上线 upsert、离线更新、removed 移除', () => {
  let state = applySnapshot(emptyLiveState(), nodesSnapshot)
  // 上线：upsert 并保留 local 首项。
  state = applyEventFrame(state, {
    seq: 11,
    event: { type: 'node.changed', node: { ...gpuNode, online: true, hostname: 'gpu' } },
  })
  assert.deepEqual(state.nodes.map((n) => n.id), ['local', 'gpu-box'])
  assert.equal(state.nodes[1]?.online, true)
  assert.equal(state.nodes[1]?.hostname, 'gpu')
  // 离线（无 removed）：仍在列表中。
  state = applyEventFrame(state, {
    seq: 12,
    event: { type: 'node.changed', node: { ...gpuNode, online: false } },
  })
  assert.equal(state.nodes.length, 2)
  assert.equal(state.nodes[1]?.online, false)
  // removed: true：从列表移除。
  state = applyEventFrame(state, {
    seq: 13,
    event: { type: 'node.changed', node: { id: 'gpu-box', kind: 'byom', online: false }, removed: true },
  })
  assert.deepEqual(state.nodes.map((n) => n.id), ['local'])
  // 新节点注册：追加并保持 local 首项。
  state = applyEventFrame(state, {
    seq: 14,
    event: { type: 'node.changed', node: { id: 'macbook-pro', kind: 'byom', online: true } },
  })
  assert.equal(state.nodes[0]?.id, 'local')
  assert.deepEqual(state.nodes.map((n) => n.id), ['local', 'macbook-pro'])
})

// ---------------------------------------------------------------------------
// snapshot.conversationLives：重连恢复与终态交接边界
// ---------------------------------------------------------------------------

const queuedLive: ConversationLive = {
  conversationId: 1,
  text: '',
  tools: [],
  queuedInputs: [
    { id: 'req-1', submissionId: '12', text: 'Steer的', mode: 'steer', origin: 'human', createdAt: 3 },
  ],
  updatedAt: 50,
}

test('快照 conversationLives 重建 live/queue，旧项清理不残留，后续瞬态增量一致', () => {
  // 旧状态带残留 live（会话 2），新快照不含它：重建后清旧不残留。
  const before = { ...emptyLiveState(), conversationLives: { 2: { ...queuedLive, conversationId: 2 } } }
  const restored = applySnapshot(before, { ...snapshot, conversationLives: [queuedLive] })
  assert.deepEqual(Object.keys(restored.conversationLives), ['1'])
  assert.equal(restored.conversationLives[1]?.queuedInputs?.[0]?.id, 'req-1')
  // 随后瞬态 conversation.live 帧正常覆盖，且不推进 seq。
  const next = applyTransientLiveFrame(restored, {
    live: { ...queuedLive, queuedInputs: [], updatedAt: 90 },
  })
  assert.equal(next.seq, restored.seq, '瞬态 live 帧不改变 seq')
  assert.deepEqual(next.conversationLives[1]?.queuedInputs, [])
  // conversation.deleted 仍移除 live。
  const removed = applyEventFrame(next, { seq: 11, event: { type: 'conversation.deleted', conversationId: 1 } })
  assert.deepEqual(removed.conversationLives, {})
})

test('applyTransientLiveFrame 与 resumed live 对账：瞬态更新校验，resumed 帧携带的活跃视图替换旧瞬态', () => {
  assert.equal(sseClientTimings.idleTimeoutMs, 30_000, 'SSE 默认空闲超时对齐后端 15s keepalive 收敛至 30s')
  const base = applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: [queuedLive] })
  assert.throws(() => applyTransientLiveFrame(base, { live: { conversationId: 'bad' } } as never), /[Ii]nvalid/)

  const live2: ConversationLive = { conversationId: 2, text: '恢复中的流', tools: [], updatedAt: 120 }
  // resumed 未携带 conversationLives 时解析为 null，调用方保留已有状态
  assert.equal(parseResumedConversationLives({ bootId: 'test-boot', seq: 10, headSeq: 10 }), null)
  // resumed 携带 conversationLives 时对账替换，清理已结束的旧瞬态视图
  const reconciled = applyResumedConversationLives(base, parseResumedConversationLives({
    bootId: 'test-boot',
    seq: 10,
    headSeq: 11,
    conversationLives: [live2],
  })!)
  assert.equal(reconciled.conversationLives[1], undefined)
  assert.equal(reconciled.conversationLives[2]?.text, '恢复中的流')
  assert.throws(() => parseResumedConversationLives({ bootId: 'test-boot', seq: 10, headSeq: 10, conversationLives: 'bad' as never }), /[Ii]nvalid/)
})

test('快照 conversationLives 缺省时回退为空，非法形状显式拒绝', () => {
  const state = applySnapshot(emptyLiveState(), snapshot)
  assert.deepEqual(state.conversationLives, {})
  assert.throws(() => applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: [{ bad: true } as unknown as ConversationLive] }), /[Ii]nvalid/)
  assert.throws(() => applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: 'x' as unknown as ConversationLive[] }), /[Ii]nvalid/)
})

test('终态交接：live 含 queue -> upsert done 保留 queue-only live，等真实出队帧清理', () => {
  // working 帧：流式正文 + 工具 + queued。
  const workingLive: ConversationLive = {
    conversationId: 1,
    text: '流式中',
    thinking: '思考中',
    tools: [{ callId: 'c1', toolName: 'bash', status: 'running' }],
    queuedInputs: queuedLive.queuedInputs,
    updatedAt: 60,
  }
  let state = applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: [workingLive] })
  assert.equal(state.conversationLives[1]?.text, '流式中')
  // 终态 upsert（done）：清流式正文/工具/思考，但保留 queue-only live。
  state = applyEventFrame(state, { seq: 11, event: { type: 'conversation.upsert', conversation: { ...conv, status: 'done' } } })
  const afterSettled = state.conversationLives[1]
  assert.ok(afterSettled, '权威 queue 仍在时保留 live')
  assert.equal(afterSettled!.text, '')
  assert.equal(afterSettled!.thinking, undefined)
  assert.deepEqual(afterSettled!.tools, [])
  assert.equal(afterSettled!.queuedInputs?.[0]?.id, 'req-1')
  // 后续 queued 输入被消费（新 run 或 queue 清空帧）：瞬态 live 被真实帧替换/清理。
  state = applyTransientLiveFrame(state, {
    live: { conversationId: 1, text: '下一轮', tools: [], updatedAt: 100 },
  })
  assert.equal(state.conversationLives[1]?.text, '下一轮')
  assert.equal(state.conversationLives[1]?.queuedInputs, undefined)
})

test('终态交接：queue 为空时 upsert done 原样删除 live（不让 done 显示旧回复 working）', () => {
  const doneLive: ConversationLive = { conversationId: 1, text: '已完成的回答', tools: [], updatedAt: 70 }
  let state = applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: [doneLive] })
  state = applyEventFrame(state, { seq: 11, event: { type: 'conversation.upsert', conversation: { ...conv, status: 'done' } } })
  assert.equal(state.conversationLives[1], undefined)
  // 空 queuedInputs 数组同样视为无队列（与 undefined 同义）。
  let state2 = applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: [{ ...doneLive, queuedInputs: [] }] })
  state2 = applyEventFrame(state2, { seq: 11, event: { type: 'conversation.upsert', conversation: { ...conv, status: 'done' } } })
  assert.equal(state2.conversationLives[1], undefined)
})

test('working/blocked upsert 不删 live（仅终态清理）', () => {
  let state = applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: [queuedLive] })
  state = applyEventFrame(state, { seq: 11, event: { type: 'conversation.upsert', conversation: { ...conv, status: 'working' } } })
  assert.ok(state.conversationLives[1])
  state = applyEventFrame(state, { seq: 12, event: { type: 'conversation.upsert', conversation: { ...conv, status: 'blocked' } } })
  assert.ok(state.conversationLives[1])
})

// ---------------------------------------------------------------------------
// 单条目回填（applyConversationEntry）：SSE 事件与截断全文回填共用语义
// ---------------------------------------------------------------------------

test('applyConversationEntry 同 id 原位替换保序，不动分页游标', () => {
  const e1 = { id: '1', kind: 'pi.user' }
  const e2 = { id: '2', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: '预览' }], truncated: true }] }
  const e3 = { id: '3', kind: 'pi.assistant' }
  const detail: ConversationDetail = { ...conv, entries: [e1, e2, e3], nextCursor: 'cursor-1' }
  const state = { ...emptyLiveState(), conversationDetails: { 1: detail } }

  const full = { id: '2', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: '完整原文'.repeat(50) }] }] }
  const next = applyConversationEntry(state, 1, full)
  const entries = next.conversationDetails[1]!.entries
  assert.deepEqual(entries.map((entry) => entry.id), ['1', '2', '3'], '回填不得把条目挪到队尾（时间线依赖时间正序）')
  assert.equal(entries[1], full, '同 id 原位替换')
  assert.equal(next.conversationDetails[1]!.nextCursor, 'cursor-1', '分页游标不受回填影响')
  assert.equal(applyConversationEntry(next, 1, full), next, '幂等：重复回填同一对象不产生新状态')
})

test('applyConversationEntry 详情未加载时默认忽略；仅显式 bufferIfMissing 时落 pendingEntries 并追尾', () => {
  const state = emptyLiveState()
  const entry = { id: '7', kind: 'pi.assistant' }
  assert.equal(applyConversationEntry(state, 5, entry), state, '默认不写入 pendingEntries')
  const withPending = applyConversationEntry(state, 5, entry, { bufferIfMissing: true })
  assert.deepEqual(withPending.pendingEntries[5], [entry])
  const later = applyConversationEntry(withPending, 5, { id: '8', kind: 'pi.tool-result' }, { bufferIfMissing: true })
  assert.deepEqual(later.pendingEntries[5]!.map((item) => item.id), ['7', '8'])
})

test('clearPendingEntries 与 evictConversationDetails 精准清理并保持未命中时原引用', () => {
  let state = emptyLiveState()
  state = applyConversationEntry(state, 5, { id: '1', kind: 'pi.user' }, { bufferIfMissing: true })
  state = applyConversationEntry(state, 6, { id: '2', kind: 'pi.user' }, { bufferIfMissing: true })
  state = mergeConversationDetail(state, { ...conv, id: 1, entries: [{ id: '1', kind: 'helmx.input' }] })
  state = mergeConversationDetail(state, { ...conv, id: 2, entries: [{ id: '2', kind: 'helmx.input' }] })

  assert.equal(clearPendingEntries(state, 999), state)
  const cleared = clearPendingEntries(state, 5)
  assert.equal(cleared.pendingEntries[5], undefined)
  assert.equal(cleared.pendingEntries[6]?.length, 1)

  assert.equal(evictConversationDetails(cleared, [999]), cleared)
  const evicted = evictConversationDetails(cleared, [1, 6])
  assert.equal(evicted.conversationDetails[1], undefined)
  assert.equal(evicted.conversationDetails[2]?.id, 2)
  assert.equal(evicted.pendingEntries[6], undefined)
})

test('conversation.entry 事件复用回填语义：同 id 原位替换而非挪尾', () => {
  const e1 = { id: '1', kind: 'pi.user' }
  const e2 = { id: '2', kind: 'pi.assistant' }
  const detail: ConversationDetail = { ...conv, entries: [e1, e2] }
  let state: ReturnType<typeof emptyLiveState> = { ...emptyLiveState(), seq: 0, conversationDetails: { 1: detail } }
  state = applyEventFrame(state, { seq: 1, event: { type: 'conversation.entry', conversationId: 1, entry: { id: '3', kind: 'pi.tool-result' } } })
  state = applyEventFrame(state, { seq: 2, event: { type: 'conversation.entry', conversationId: 1, entry: { id: '3', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c', content: [] }] } } })
  assert.deepEqual(state.conversationDetails[1]!.entries.map((entry) => entry.id), ['1', '2', '3'])
})

test('回填的全文条目在更早页重合并时保留（current 优先于新页）', () => {
  const truncated = { id: '2', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: '预览' }], truncated: true }] }
  const full = { id: '2', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: '完整原文' }] }] }
  const first: ConversationDetail = { ...conv, entries: [truncated], nextCursor: 'cur' }
  let state = mergeConversationDetail(emptyLiveState(), first)
  state = applyConversationEntry(state, 1, full)
  // 服务端分页再次返回同一批条目（仍是截断预览）：已回填的全文不得被预览回退
  const pageAgain: ConversationDetail = { ...conv, entries: [truncated], nextCursor: 'cur2' }
  const merged = mergeConversationDetail(state, pageAgain, true)
  assert.equal(merged.conversationDetails[1]!.entries.find((entry) => entry.id === '2'), full, 'current 中的全文回填优先于新页预览')
})

test('plugin.changed：纯配置更新保留 pluginDocs 与 uiContributions；failed（含 enabled=true）与 disabled 清理两者并拒收 doc 更新', () => {
  const uiItem = {
    pluginId: 'p1',
    surface: 'plugin.slot' as const,
    spec: { id: 'badge', target: 'builtin:composer/status', client: { module: 'index.tsx', export: 'Badge' } },
  }
  const activePlugin = {
    id: 'p1',
    name: 'P1',
    enabled: true,
    status: 'active' as const,
    hooks: [],
    actions: [],
    tools: [],
    clientHashes: { 'index.tsx': 'h1' },
    publicConfig: { refreshSec: 5 },
  }
  const otherPlugin = {
    id: 'p2',
    name: 'P2',
    enabled: true,
    status: 'active' as const,
    hooks: [],
    actions: [],
    tools: [],
  }
  let state = applySnapshot(emptyLiveState(), {
    ...snapshot,
    plugins: [activePlugin, otherPlugin],
    ui: [uiItem],
    pluginDocs: [
      { pluginId: 'p1', name: 'status', value: { ok: true } },
      { pluginId: 'p2', name: 'other', value: { keep: 1 } },
    ],
  })
  const uiBefore = state.uiContributions

  // 1. config-only：保留 uiContributions 引用与 pluginDocs，同时更新 plugins[].publicConfig
  state = applyEventFrame(state, {
    seq: 11,
    event: {
      type: 'plugin.changed',
      plugin: { ...activePlugin, publicConfig: { refreshSec: 15 } },
      ui: [uiItem],
    },
  })
  assert.equal(state.uiContributions, uiBefore, 'config-only 更新不得重建 uiContributions 引用')
  assert.deepEqual(state.pluginDocs, { 'p1/status': { ok: true }, 'p2/other': { keep: 1 } }, 'config-only 不得清空 pluginDocs')
  assert.deepEqual(state.plugins.find((p) => p.id === 'p1')?.publicConfig, { refreshSec: 15 })

  // 2. enabled=true, status='failed'（即使事件仍携带残余 ui）：必须清理 uiContributions 与 pluginDocs
  state = applyEventFrame(state, {
    seq: 12,
    event: {
      type: 'plugin.changed',
      plugin: { ...activePlugin, enabled: true, status: 'failed' },
      ui: [uiItem],
    },
  })
  assert.deepEqual(state.uiContributions, [], 'failed 插件必须回收全部 uiContributions')
  assert.deepEqual(state.pluginDocs, { 'p2/other': { keep: 1 } }, 'failed 插件必须清理其 pluginDocs 且不误伤其他插件')

  // 3. failed 插件不得再接收 plugin.doc.updated
  state = applyEventFrame(state, {
    seq: 13,
    event: { type: 'plugin.doc.updated', doc: { pluginId: 'p1', name: 'status', value: { stale: true } } },
  })
  assert.equal(state.pluginDocs['p1/status'], undefined, '非 active 插件不得写入 plugin.doc.updated')

  // 4. snapshot 中明确为 failed / disabled 的插件，不导入其 ui 与 pluginDocs
  const snapState = applySnapshot(emptyLiveState(), {
    ...snapshot,
    plugins: [
      { ...activePlugin, enabled: true, status: 'failed' },
      otherPlugin,
    ],
    ui: [uiItem],
    pluginDocs: [
      { pluginId: 'p1', name: 'status', value: { bad: true } },
      { pluginId: 'p2', name: 'other', value: { keep: 2 } },
    ],
  })
  assert.deepEqual(snapState.uiContributions, [])
  assert.deepEqual(snapState.pluginDocs, { 'p2/other': { keep: 2 } })
})

test('omitPluginDocLoadErrors 仅按 doc:<pluginId>/ 前缀清理目标插件错误，保留其他插件与非 doc 错误', () => {
  const initial: Record<string, string> = {
    'doc:p1/status': 'err1',
    'doc:p1/extra': 'err2',
    'doc:p1-other/status': 'keep-prefix',
    'doc:p2/status': 'keep-p2',
    'conversation:1': 'keep-conv',
  }
  const unchanged = omitPluginDocLoadErrors(initial, new Set(['missing']))
  assert.equal(unchanged, initial, '无匹配键时必须原引用返回')

  const pruned = omitPluginDocLoadErrors(initial, new Set(['p1']))
  assert.deepEqual(pruned, {
    'doc:p1-other/status': 'keep-prefix',
    'doc:p2/status': 'keep-p2',
    'conversation:1': 'keep-conv',
  })
})

test('reconcilePluginsState 按摘要对账 plugins/uiContributions/pluginDocs：config-only 保活，disabled/failed/removed 清理，hash/元数据变更清 doc 保活 UI', () => {
  const makeUi = (pluginId: string) => ({
    pluginId,
    surface: 'plugin.slot' as const,
    spec: { id: `${pluginId}-slot`, target: 'builtin:composer/status', client: { module: 'index.tsx', export: 'Panel' } },
  })
  const makePlugin = (id: string, extra?: Record<string, unknown>) => ({
    id,
    name: id,
    enabled: true,
    status: 'active' as const,
    hooks: [],
    actions: [],
    tools: [],
    clientHashes: { 'index.tsx': `h-${id}` },
    publicConfig: { v: 1 },
    ...extra,
  })
  const state0 = applySnapshot(emptyLiveState(), {
    ...snapshot,
    plugins: [makePlugin('keep'), makePlugin('hash'), makePlugin('fail'), makePlugin('dis'), makePlugin('rem')],
    ui: [makeUi('keep'), makeUi('hash'), makeUi('fail'), makeUi('dis'), makeUi('rem')],
    pluginDocs: [
      { pluginId: 'keep', name: 'd', value: { ok: 'keep' } },
      { pluginId: 'hash', name: 'd', value: { ok: 'hash' } },
      { pluginId: 'fail', name: 'd', value: { ok: 'fail' } },
      { pluginId: 'dis', name: 'd', value: { ok: 'dis' } },
      { pluginId: 'rem', name: 'd', value: { ok: 'rem' } },
    ],
  })

  // 1. 相同摘要：引用全部保留，零失效插件
  const sameRes = reconcilePluginsState(state0, state0.plugins)
  assert.equal(sameRes.state, state0)
  assert.equal(sameRes.inactivePluginIds.size, 0)
  assert.equal(sameRes.invalidatedDocPluginIds.size, 0)

  // 2. 纯 publicConfig 变更：保留 uiContributions 与 pluginDocs 引用，不进失效集合
  const cfgRes = reconcilePluginsState(state0, [
    makePlugin('keep', { publicConfig: { v: 2 } }),
    ...state0.plugins.slice(1),
  ])
  assert.equal(cfgRes.state.uiContributions, state0.uiContributions)
  assert.equal(cfgRes.state.pluginDocs, state0.pluginDocs)
  assert.equal(cfgRes.inactivePluginIds.size, 0)
  assert.equal(cfgRes.invalidatedDocPluginIds.size, 0)
  assert.deepEqual(cfgRes.state.plugins.find((p) => p.id === 'keep')?.publicConfig, { v: 2 })

  // 3. 混合变更：hash 变更、enabled=true+failed、disabled、移除
  const mixedRes = reconcilePluginsState(state0, [
    makePlugin('keep'),
    makePlugin('hash', { clientHashes: { 'index.tsx': 'h-hash-v2' } }),
    makePlugin('fail', { enabled: true, status: 'failed' }),
    makePlugin('dis', { enabled: false, status: 'disabled' }),
    // rem 已移除
  ])
  assert.deepEqual(
    mixedRes.state.uiContributions.map((u) => u.pluginId),
    ['keep', 'hash'],
    '非 active（failed/disabled）及已移除插件的 UI 必须立即清理，仍 active 的插件保留既有 UI',
  )
  assert.deepEqual(
    mixedRes.state.pluginDocs,
    { 'keep/d': { ok: 'keep' } },
    '仅保留未变更 active 插件的 pluginDocs；hash 变更及非 active/移除插件的 docs 必须清理',
  )
  assert.deepEqual([...mixedRes.inactivePluginIds].sort(), ['dis', 'fail', 'rem'])
  assert.deepEqual([...mixedRes.invalidatedDocPluginIds].sort(), ['dis', 'fail', 'hash', 'rem'])

  // 4. 非 active -> active 恢复：记录到 invalidatedDocPluginIds 以便清理历史错误
  const recoverRes = reconcilePluginsState(mixedRes.state, [
    makePlugin('keep'),
    makePlugin('hash', { clientHashes: { 'index.tsx': 'h-hash-v2' } }),
    makePlugin('fail', { enabled: true, status: 'active' }),
    makePlugin('dis', { enabled: false, status: 'disabled' }),
  ])
  assert.equal(recoverRes.inactivePluginIds.has('fail'), false)
  assert.equal(recoverRes.invalidatedDocPluginIds.has('fail'), true)
  assert.equal(isPluginSummaryActive, protocolIsPluginSummaryActive, 'Web live-state 必须直接复用 @helmx/protocol/browser 共享活跃谓词')
})

test('applyTransientLiveDeltaFrame 增量合并文本/思考/generation 块并严格校验 baseRev', () => {
  const baseLive: ConversationLive = {
    conversationId: 1,
    text: 'hello',
    thinking: 'step 1',
    tools: [],
    generation: {
      taskId: 5,
      attempt: 1,
      message: {
        content: [
          { type: 'thinking', thinking: 'step 1' },
          { type: 'text', text: 'hello' },
        ],
        usage: { output: 10 },
      },
    },
    updatedAt: 100,
    rev: 1,
  }
  const s0 = applyTransientLiveFrame(emptyLiveState(), { live: baseLive })
  const s1 = applyTransientLiveDeltaFrame(s0, {
    delta: {
      conversationId: 1,
      baseRev: 1,
      rev: 2,
      updatedAt: 150,
      text: [5, ' world'],
      thinking: [6, ' + step 2'],
      generation: {
        mode: 'patch',
        taskId: 5,
        attempt: 1,
        blocks: [
          { op: 'thinking', patch: [6, ' + step 2'] },
          { op: 'text', patch: [5, ' world'] },
        ],
        usage: { output: 18 },
      },
    },
  })
  assert.equal(s1.conversationLives[1]?.text, 'hello world')
  assert.equal(s1.conversationLives[1]?.thinking, 'step 1 + step 2')
  assert.equal(s1.conversationLives[1]?.rev, 2)
  assert.equal(s1.conversationLives[1]?.generation?.message?.usage?.output, 18)

  // Cross-chunk redaction rewrite (prefix steps back)
  const s2 = applyTransientLiveDeltaFrame(s1, {
    delta: {
      conversationId: 1,
      baseRev: 2,
      rev: 3,
      updatedAt: 180,
      text: [6, '[REDACTED]'],
    },
  })
  assert.equal(s2.conversationLives[1]?.text, 'hello [REDACTED]')
  assert.equal(s2.conversationLives[1]?.rev, 3)

  // baseRev mismatch throws explicitly for clean SSE re-sync
  assert.throws(
    () =>
      applyTransientLiveDeltaFrame(s2, {
        delta: { conversationId: 1, baseRev: 2, rev: 4, updatedAt: 190, text: [0, 'x'] },
      }),
    /mismatch/,
  )
})

test('SseParser 支持大分片多 chunk 线性拼接并在超 4 MiB 上限时显式抛错', () => {
  const messages: Array<{ event: string; data: string }> = []
  const parser = new SseParser((msg) => messages.push(msg))
  const body = 'x'.repeat(200_000)
  const raw = `event: conversation.live\r\ndata: ${body}\r\n\r\n`
  // Feed in 1 KiB chunks to exercise scanFrom incremental scanning across 200 chunks
  for (let offset = 0; offset < raw.length; offset += 1024) {
    parser.push(raw.slice(offset, offset + 1024))
  }
  assert.equal(messages.length, 1)
  assert.equal(messages[0]?.event, 'conversation.live')
  assert.equal(messages[0]?.data.length, 200_000)

  // Exceeding 4 MiB across multi-line data triggers explicit limit error
  const oversized = new SseParser(() => {})
  oversized.push(`data: ${'a'.repeat(2 * 1024 * 1024)}\n`)
  assert.throws(
    () => oversized.push(`data: ${'b'.repeat(2 * 1024 * 1024 + 10)}\n`),
    /client receive limit/,
  )
})

test('assetsApi.setModelFilter 通过 normalizeModelCatalogInfo 统一规范化返回目录并拒绝非法响应', async () => {
  const originalFetch = globalThis.fetch
  let mode: 'ok' | 'bad-catalog' | 'bad-envelope' = 'ok'
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.method, 'PUT')
    if (mode === 'bad-catalog') {
      return new Response(JSON.stringify({ ok: true, catalog: { models: [{ id: 'broken' }] } }), { status: 200 })
    }
    if (mode === 'bad-envelope') {
      return new Response(JSON.stringify({ catalog: { models: [] } }), { status: 200 })
    }
    return new Response(
      JSON.stringify({
        ok: true,
        catalog: {
          models: [
            { provider: 'faux', modelId: 'faux-1', available: true, contextWindow: 128_000 },
            { provider: 'faux', modelId: 'faux-2', available: true, disabled: true },
          ],
          thinkingLevels: { 'faux/faux-1': ['off', 'high'] },
          defaultModel: 'faux/faux-1',
        },
      }),
      { status: 200 },
    )
  }) as typeof fetch

  try {
    const result = await assetsApi.setModelFilter({ provider: 'faux', disabledModels: ['faux-2'] })
    assert.equal(result.ok, true)
    assert.equal(result.catalog.defaultModel, 'faux/faux-1')
    assert.deepEqual(result.catalog.models, [
      {
        id: 'faux/faux-1',
        provider: 'faux',
        modelId: 'faux-1',
        available: true,
        contextWindow: 128_000,
        thinkingLevels: ['off', 'high'],
      },
      {
        id: 'faux/faux-2',
        provider: 'faux',
        modelId: 'faux-2',
        available: true,
        disabled: true,
        thinkingLevels: ['off'],
      },
    ])

    mode = 'bad-catalog'
    await assert.rejects(
      () => assetsApi.setModelFilter({ provider: 'faux', disabledModels: [] }),
      /[Ii]nvalid/,
    )

    mode = 'bad-envelope'
    await assert.rejects(
      () => assetsApi.setModelFilter({ provider: 'faux', disabledModels: [] }),
      /[Ii]nvalid/,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('modelTiers 目录解析剥离旧编排字段且 submitInput 可透传单轮 model/thinkingLevel', async () => {
  const catalog = normalizeModelCatalogInfo({
    models: [{ provider: 'anthropic', modelId: 'claude-3-7-sonnet', available: true }],
    thinkingLevels: { 'anthropic/claude-3-7-sonnet': ['off', 'high'] },
    modelTiers: [
      {
        id: 'auto',
        model: 'anthropic/claude-3-7-sonnet',
        available: true,
        thinkingLevel: 'high',
        thinkingLevels: ['off', 'high'],
        description: 'Auto',
        executorModel: 'faux/legacy',
        maxExecutionSteps: 30,
      },
    ],
  })
  assert.deepEqual(catalog.modelTiers, [
    {
      id: 'auto',
      model: 'anthropic/claude-3-7-sonnet',
      available: true,
      thinkingLevel: 'high',
      thinkingLevels: ['off', 'high'],
      description: 'Auto',
    },
  ])

  const originalFetch = globalThis.fetch
  const bodies: Array<Record<string, unknown>> = []
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
    return new Response(JSON.stringify({ submissionId: 'sub-1', status: 'dispatched' }), { status: 200 })
  }) as typeof fetch
  try {
    await conversationsApi.submitInput(7, {
      text: 'try once',
      origin: 'human',
      model: 'anthropic/claude-3-7-sonnet',
      thinkingLevel: 'high',
    })
    await conversationsApi.submitInput(7, { text: 'plain', origin: 'human' })
    assert.deepEqual(bodies, [
      { text: 'try once', origin: 'human', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high' },
      { text: 'plain', origin: 'human' },
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('runtimeModelOverride 在 applySnapshot / mergeConversationDetail / conversation.upsert 中保真并在结束时清除', () => {
  const baseDetail: ConversationDetail = {
    ...conv,
    model: 'faux/base',
    thinkingLevel: 'low',
    entries: [{ id: '1', kind: 'pi.assistant' }],
  }
  const overridden: ConversationSummary = {
    ...conv,
    model: 'anthropic/claude-opus-4-6',
    modelOverride: 'faux/base',
    runtimeModelOverride: true,
    thinkingLevel: 'max',
  }

  // snapshot 写入 runtimeModelOverride: true 且保留/同步 detail
  const snapState = applySnapshot({ ...emptyLiveState(), conversationDetails: { 1: baseDetail } }, {
    ...snapshot,
    conversations: [overridden],
  })
  assert.equal(snapState.conversations[0]?.runtimeModelOverride, true)
  assert.equal(snapState.conversationDetails[1]?.runtimeModelOverride, true)

  // detail 合并时若列表摘要已清除 runtimeModelOverride，即使滞后 HTTP 详情仍带 true 也不得复活
  const staleDetailFromHttp: ConversationDetail = {
    ...overridden,
    entries: [{ id: '1', kind: 'pi.assistant' }],
  }
  const clearedSummaryState = {
    ...snapState,
    conversations: [{ ...conv, model: 'faux/base', modelOverride: 'faux/base', thinkingLevel: 'low' }],
  }
  const mergedWithClearedSummary = mergeConversationDetail(clearedSummaryState, staleDetailFromHttp)
  assert.equal('runtimeModelOverride' in (mergedWithClearedSummary.conversationDetails[1] ?? {}), false)

  // detail 合并时若列表无摘要或列表仍带 runtimeModelOverride: true，则遵循 summary ?? detail
  const mergedDirect = mergeConversationDetail(emptyLiveState(), staleDetailFromHttp)
  assert.equal(mergedDirect.conversationDetails[1]?.runtimeModelOverride, true)

  // SSE conversation.upsert 省略 runtimeModelOverride 时清除既有标志，防止残留旧临时换模状态
  const settledState = applyEventFrame(snapState, {
    seq: snapState.seq + 1,
    event: {
      type: 'conversation.upsert',
      conversation: { ...conv, model: 'faux/base', modelOverride: 'faux/base', thinkingLevel: 'low' },
    },
  })
  assert.equal('runtimeModelOverride' in (settledState.conversations[0] ?? {}), false)
  assert.equal('runtimeModelOverride' in (settledState.conversationDetails[1] ?? {}), false)

  // 后续重连快照省略 runtimeModelOverride 时也必须清理 detail
  const clearedSnap = applySnapshot(snapState, {
    ...snapshot,
    conversations: [{ ...conv, model: 'faux/base', modelOverride: 'faux/base', thinkingLevel: 'low' }],
  })
  assert.equal('runtimeModelOverride' in (clearedSnap.conversationDetails[1] ?? {}), false)
})

test('effectiveModelRef 与 modelTiers 在快照/详情合并/upsert 与目录归一化中保真并去残留', () => {
  const catalog = normalizeModelCatalogInfo({
    models: [{ provider: 'anthropic', modelId: 'claude-3-7-sonnet', available: true }],
    thinkingLevels: { 'anthropic/claude-3-7-sonnet': ['off', 'high'] },
    modelTiers: [
      {
        id: 'claude-tier',
        model: 'anthropic/claude-3-7-sonnet',
        available: true,
        thinkingLevel: 'high',
        thinkingLevels: ['off', 'high'],
        description: 'Plan then verify',
      },
    ],
  })
  assert.deepEqual(catalog.modelTiers, [
    {
      id: 'claude-tier',
      model: 'anthropic/claude-3-7-sonnet',
      available: true,
      thinkingLevel: 'high',
      thinkingLevels: ['off', 'high'],
      description: 'Plan then verify',
    },
  ])

  const baseDetail: ConversationDetail = {
    ...conv,
    model: 'faux/base',
    thinkingLevel: 'low',
    entries: [{ id: '1', kind: 'pi.assistant' }],
  }
  const withSymbolic: ConversationSummary = {
    ...conv,
    model: 'faux/base',
    effectiveModelRef: 'tier/claude-tier',
  }

  const snapState = applySnapshot({ ...emptyLiveState(), conversationDetails: { 1: baseDetail } }, {
    ...snapshot,
    conversations: [withSymbolic],
  })
  assert.equal(snapState.conversations[0]?.effectiveModelRef, 'tier/claude-tier')
  assert.equal(snapState.conversationDetails[1]?.effectiveModelRef, 'tier/claude-tier')

  const staleDetail: ConversationDetail = { ...withSymbolic, entries: [{ id: '1', kind: 'pi.assistant' }] }
  const clearedSummaryState = {
    ...snapState,
    conversations: [{ ...conv, model: 'faux/base', thinkingLevel: 'low' }],
  }
  const mergedCleared = mergeConversationDetail(clearedSummaryState, staleDetail)
  assert.equal('effectiveModelRef' in (mergedCleared.conversationDetails[1] ?? {}), false)

  const upsertedCleared = applyEventFrame(snapState, {
    seq: snapState.seq + 1,
    event: {
      type: 'conversation.upsert',
      conversation: { ...conv, model: 'faux/base', thinkingLevel: 'low' },
    },
  })
  assert.equal('effectiveModelRef' in (upsertedCleared.conversations[0] ?? {}), false)
  assert.equal('effectiveModelRef' in (upsertedCleared.conversationDetails[1] ?? {}), false)
})

test('P1-2：mergeConversationDetail 在新页断层/不交叠或 nextCursor 为 undefined 时替换旧条目并采纳新游标', () => {
  let state = applySnapshot(emptyLiveState(), snapshot)
  state = mergeConversationDetail(state, {
    ...conv,
    entries: [
      { id: '1', kind: 'helmx.input' },
      { id: '2', kind: 'pi.assistant' },
    ],
    nextCursor: 'old-cursor',
  })

  // 1. 不交叠/断层（且有在途 pendingEntries）：必须丢弃旧断层 [1, 2]，以新页 [50, 51] + pending [52] 替换并采纳新游标 '49'
  state = { ...state, pendingEntries: { 1: [{ id: '52', kind: 'pi.assistant' }] } }
  state = mergeConversationDetail(state, {
    ...conv,
    entries: [
      { id: '50', kind: 'helmx.input' },
      { id: '51', kind: 'pi.assistant' },
    ],
    nextCursor: '49',
  })
  assert.deepEqual(
    state.conversationDetails[1]?.entries.map((entry) => entry.id),
    ['50', '51', '52'],
  )
  assert.equal(state.conversationDetails[1]?.nextCursor, '49')

  // 2. 与当前页交叠但 detail.nextCursor === undefined（历史已全量落在该页）：替换并清空游标
  state = mergeConversationDetail(state, {
    ...conv,
    entries: [{ id: '51', kind: 'pi.assistant' }],
    nextCursor: undefined,
  })
  assert.deepEqual(
    state.conversationDetails[1]?.entries.map((entry) => entry.id),
    ['51'],
  )
  assert.equal(state.conversationDetails[1]?.nextCursor, undefined)
})

test('P1-3：setStoredToken 单调递增 authTokenEpoch，使迟到旧纪元 401 不会误踢当前登录态', async () => {
  const e0 = getAuthTokenEpoch()
  setStoredToken('tok-a')
  const e1 = getAuthTokenEpoch()
  assert.ok(e1 > e0)

  const g = globalThis as { window?: unknown; fetch: typeof fetch }
  const origWindow = g.window
  const origFetch = g.fetch
  const unauthorizedEvents: string[] = []
  g.window = {
    dispatchEvent: (ev: Event) => {
      unauthorizedEvents.push(ev.type)
      return true
    },
  }
  let releaseOldReq!: (res: Response) => void
  g.fetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization']
    if (auth === 'Bearer tok-a') {
      return new Promise<Response>((resolve) => {
        releaseOldReq = resolve
      })
    }
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 401 }))
  }) as typeof fetch

  try {
    const oldReq = coreRpc.request('GET', '/api/profiles')
    setStoredToken('tok-b')
    assert.ok(getAuthTokenEpoch() > e1)
    releaseOldReq(new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'stale' } }), { status: 401 }))
    await assert.rejects(() => oldReq)
    assert.equal(unauthorizedEvents.length, 0, '旧 token 纪元的 401 不得派发 helmx:unauthorized')

    await assert.rejects(() => coreRpc.request('GET', '/api/profiles'))
    assert.deepEqual(unauthorizedEvents, ['helmx:unauthorized'], '当前 token 纪元的 401 正常派发 helmx:unauthorized')
  } finally {
    setStoredToken(null)
    g.window = origWindow
    g.fetch = origFetch
  }
})

test('mergeConversationDetail：内容无变更时短路返回原 state；追加新条目保留历史条目引用；原位变更照常更新', () => {
  const e1 = { id: '1', kind: 'helmx.input', text: 'hello' }
  const e2 = { id: '2', kind: 'pi.assistant', text: 'world', presentationMeta: { done: 1, total: 2 } }
  let state = applySnapshot(emptyLiveState(), snapshot)
  state = mergeConversationDetail(state, {
    ...conv,
    entries: [e1, e2],
    nextCursor: 'cursor-1',
  })
  const detailBefore = state.conversationDetails[1]!
  const entriesBefore = detailBefore.entries

  // 1. 唤醒静默刷新返回全新 JSON.parse 克隆对象但语义完全一致 -> 返回原 state 与原 detail 引用
  const clonedDetail = JSON.parse(JSON.stringify({
    ...conv,
    entries: [e1, e2],
    nextCursor: 'cursor-1',
  })) as ConversationDetail
  const sameState = mergeConversationDetail(state, clonedDetail)
  assert.equal(sameState, state, '无变更刷新必须短路返回原 state 引用')
  assert.equal(sameState.conversationDetails[1], detailBefore)
  assert.equal(sameState.conversationDetails[1]?.entries, entriesBefore)

  // 2. 末尾新增一条新消息 -> 历史条目保持 === 引用，仅追加新条目
  const e3 = { id: '3', kind: 'pi.assistant', text: 'next' }
  const appendedState = mergeConversationDetail(state, JSON.parse(JSON.stringify({
    ...conv,
    entries: [e1, e2, e3],
    nextCursor: 'cursor-1',
  })) as ConversationDetail)
  assert.notEqual(appendedState, state)
  assert.equal(appendedState.conversationDetails[1]?.entries.length, 3)
  assert.equal(appendedState.conversationDetails[1]?.entries[0], entriesBefore[0], '历史条目 1 必须复用原引用')
  assert.equal(appendedState.conversationDetails[1]?.entries[1], entriesBefore[1], '历史条目 2 必须复用原引用')
  assert.deepEqual(appendedState.conversationDetails[1]?.entries[2], e3)

  // 3. 同 id 条目字段原位变更（非分页回退窗口）-> 不得被错误短路，必须更新
  const unpagedState = mergeConversationDetail(state, JSON.parse(JSON.stringify({
    ...conv,
    entries: [e1, e2],
  })) as ConversationDetail)
  const unpagedEntriesBefore = unpagedState.conversationDetails[1]!.entries
  const mutatedState = mergeConversationDetail(unpagedState, JSON.parse(JSON.stringify({
    ...conv,
    entries: [e1, { ...e2, presentationMeta: { done: 2, total: 2 } }],
  })) as ConversationDetail)
  assert.notEqual(mutatedState, unpagedState)
  assert.equal(mutatedState.conversationDetails[1]?.entries[0], unpagedEntriesBefore[0])
  assert.deepEqual(
    (mutatedState.conversationDetails[1]?.entries[1] as { presentationMeta?: unknown })?.presentationMeta,
    { done: 2, total: 2 },
  )
})
