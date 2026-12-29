import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { resetHappyDom } from '@helmx/test-kit/dom'
import { test } from 'vitest'
import { isPluginSummaryActive as protocolIsPluginSummaryActive } from '@helmx/protocol/browser'
import type { ConversationDetail, ConversationEntry, ConversationLive, ConversationSummary, HelmxSnapshot, NodeInfo } from '@helmx/protocol'
import { StoreRequestManager } from '../src/lib/request-manager.js'
import { deferred } from '@helmx/test-kit'
import {
  applyConversationEntry,
  applyEventFrame,
  applyResumedConversationLives,
  applySnapshot,
  applyTransientLiveDeltaFrame,
  applyTransientLiveFrame,
  clearPendingEntries,
  emptyLiveState,
  evictConversationDetails,
  isPluginSummaryActive,
  mergeConversationDetail,
  omitPluginDocLoadErrors,
  parseResumedConversationLives,
  patchSseClientTimings,
  reconcilePluginsState,
  sortNodes,
  sseClientTimings,
  SseParser,
} from '../src/lib/live-state.js'
import { ENTRY_WINDOW_MAX_BYTES, ENTRY_WINDOW_MAX_ENTRIES, ENTRY_WINDOW_TRIM_RATIO, PENDING_ENTRIES_LIMIT, readEntryWindow } from '../src/conversation/entry-window-model.js'
import { recentProcessRows } from '../src/conversation/conversation-activity-model.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { presentAssistantTurn, summarizeProcess } from '../src/conversation/turn-presentation.js'
import { assetsApi, conversationsApi, coreRpc, getAuthTokenEpoch, normalizeModelCatalogInfo, setStoredToken } from '../src/lib/api.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'

const conv: ConversationSummary = makeConversation(1, { title: '助理', profileId: 'assistant', cwd: '/tmp', model: '', thinkingLevel: '', pinned: true, createdAt: 0, updatedAt: 0 })
const snapshot: HelmxSnapshot = { bootId: 'test-boot', seq: 10, conversations: [conv], pendingAsks: [], plugins: [], ui: [] }
const localNode: NodeInfo = { id: 'local', kind: 'local', online: true }
const gpuNode: NodeInfo = { id: 'gpu-box', kind: 'byom', online: false }
const queuedLive: ConversationLive = {
  conversationId: 1, text: '', tools: [], updatedAt: 50,
  queuedInputs: [{ id: 'req-1', submissionId: 12, text: 'Steer的', mode: 'steer', origin: 'human', createdAt: 3 }],
}

test('切回执行中的会话和首次打开都能恢复四行，刷新保留期间收到的调用', () => {
  const working = { ...conv, status: 'working' as const }
  const input: ConversationEntry = { id: 1, kind: 'helmx.input', data: { text: 'go', origin: 'human' } }
  const rounds = Array.from({ length: 10 }, (_, n): ConversationEntry[] => {
    const callId = `call-${n}`
    return [
      { id: 2 + 2 * n, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
        ...(n < 5 ? [{ type: 'thinking', thinking: '思考' }] : []),
        { type: 'toolCall', name: 'bash', id: callId, arguments: { command: `echo ${n}` } },
      ] }] },
      { id: 3 + 2 * n, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'bash', toolCallId: callId, content: 'ok' }] },
    ]
  }).flat()
  const live: ConversationLive = { conversationId: 1, text: '', tools: [], updatedAt: 50,
    generation: { taskId: 1, attempt: 1, message: { content: [{ type: 'thinking', thinking: '继续' }] } },
  }
  const state = applySnapshot(emptyLiveState(), { ...snapshot, conversations: [working] })
  const initial = mergeConversationDetail(state, { ...working, entries: [input] })
  const append = (current: typeof state, entries: ConversationEntry[]) => entries.reduce((next, entry) => applyConversationEntry(next, 1, entry), current)
  const readActivity = (current: typeof state) => {
    const turn = buildTimelineItems(current.conversationDetails[1]!.entries, { working: true, live }).findLast(item => item.kind === 'assistant')!
    const { process } = presentAssistantTurn(turn)
    const { toolCount, thinkingCount } = summarizeProcess(process)
    const rows = recentProcessRows(process, 4).map(row => row.kind === 'tool' ? row.tool.callId : row.kind)
    return { rows, toolCount, thinkingCount }
  }
  const before = append(initial, rounds.slice(0, 18))
  const range: ConversationEntry = { id: 2, kind: 'helmx.process', data: { throughEntryId: 7, toolCount: 3, thinkingCount: 3 } }
  const page = { ...working, entries: [input, range, ...rounds.slice(6, 18)] }
  const activity = readActivity(before)
  assert.deepEqual([activity.rows.length, activity.toolCount, activity.thinkingCount], [4, 9, 6])
  assert.deepEqual(readActivity(mergeConversationDetail(before, page, { requestTailId: 19 })), activity)
  assert.deepEqual(readActivity(mergeConversationDetail(state, page)), activity)

  const advanced = append(before, rounds.slice(18))
  const refreshed = mergeConversationDetail(advanced, page, { requestTailId: 19 })
  assert.deepEqual(readActivity(refreshed), readActivity(advanced))
  assert.deepEqual([readActivity(refreshed).rows.length, readActivity(refreshed).toolCount], [4, 10])
})

test('the shared worker DOM reset disposes Web stores and restores timing overrides', () => {
  const store = makeTestStore()
  const { idleTimeoutMs } = sseClientTimings
  patchSseClientTimings({ idleTimeoutMs: idleTimeoutMs + 1 })
  resetHappyDom()
  assert.ok(store.isDisposed())
  assert.equal(sseClientTimings.idleTimeoutMs, idleTimeoutMs)
})

test('concurrent query readers release only their own interest and never retain a settled page', async () => {
  const manager = new StoreRequestManager()
  const gate = deferred<number>()
  const signals: AbortSignal[] = []
  const read = (caller: AbortController) => manager.read('page', caller.signal, signal => {
    signals.push(signal)
    return gate.promise
  })
  const first = new AbortController(), second = new AbortController()
  const discarded = read(first)
  const retained = read(second)
  first.abort()
  assert.deepEqual(signals.map(s => s.aborted), [false])
  gate.resolve(42)
  await assert.rejects(discarded, { name: 'AbortError' })
  assert.equal(await retained, 42)
  const last = read(second)
  second.abort()
  await assert.rejects(last, { name: 'AbortError' })
  assert.deepEqual(signals.map(s => s.aborted), [false, true])
  const pending = read(new AbortController())
  manager.resetOnSnapshot()
  await assert.rejects(pending, { name: 'AbortError' })
})

test('request ownership survives synchronous failure, re-entry and a late release after replacement', async () => {
  const requests = new StoreRequestManager()
  const key = 'conversation:41'
  const errors: unknown[] = []
  const failed = new Error('sync')
  await requests.runControlled({ key, exec: () => { throw failed }, onError: error => errors.push(error) })
  assert.deepEqual(errors, [failed])
  const again = () => requests.runControlled({ key, exec: async () => 'new' })
  assert.equal(await again(), 'new')

  const gate = deferred<string>()
  let nested: Promise<string | undefined> | undefined
  const first = requests.runControlled({ key, onStart: () => { nested = again() }, exec: () => gate.promise })
  assert.ok(nested === first)
  requests.abortRequestKey(key)
  const second = deferred<string>()
  const current = requests.runControlled({ key, exec: () => second.promise })
  gate.resolve('old')
  assert.equal(await first, undefined)
  assert.ok(again() === current)
  second.resolve('latest')
  assert.equal(await current, 'latest')

  const released = requests.runControlled({ key, exec: async ({ release }) => {
    release()
    await again()
    return 'released'
  } })
  assert.equal(await released, undefined)
})

test.each(['logout', 'snapshot', 'dispose'])('%s rejects synchronous retries from abort listeners', async reset => {
  const store = makeTestStore({ conversations: [conv] })
  const gate = deferred()
  const load = () => store.actions.loadConversationDetail(conv.id, true)
  const retries: ReturnType<typeof load>[] = []
  let calls = 0
  await withFetchStub(async (_url, init) => {
    calls++
    init?.signal?.addEventListener('abort', () => { retries.push(load()) }, { once: true })
    await gate.promise
    return jsonOk({ ...conv, entries: [] })
  }, async () => {
    const first = load()
    if (reset === 'logout') { store.prepareLogoutHistoryReset(); store.finishLogoutStateReset() }
    else if (reset === 'snapshot') store.requests.resetOnSnapshot()
    else store.dispose()
    const pending = store.requests.loadingDetailIds.has(conv.id)
    gate.resolve()
    await Promise.all([first, ...retries])
    assert.equal(retries.length, 1)
    assert.equal(store.getConversationDetail(conv.id), undefined)
    assert.equal(pending, false)
    assert.equal(calls, 1)
    if (reset === 'snapshot') assert.equal((await load())?.id, conv.id)
  }, 'test-token')
})

test('logout blocks retries started by the catalog cancellation callback', () => {
  const requests = new StoreRequestManager()
  const original = requests.beginAssetRefresh()
  assert.ok(original)
  let retried: AbortController | undefined
  let started = false
  original.signal.addEventListener('abort', () => {
    retried = requests.beginAssetRefresh()
    void requests.runControlled({ key: 'nodes', exec: async () => { started = true } })
  })
  requests.resetOnLogout()
  assert.ok(original.signal.aborted)
  assert.ok(!retried || retried.signal.aborted)
  assert.equal(started, false)
  assert.ok(requests.beginAssetRefresh())
})

test('SseParser：分段 CRLF、多 data 行、注释、200 chunk 线性拼接与超 4 MiB 上限抛错', () => {
  const msgs: Array<{ event: string; data: string }> = []
  const parser = new SseParser((m) => msgs.push(m))
  for (const chunk of [': heartbeat\r', '\nevent: snapshot\r\ndata: {"seq":\r', '\ndata: 10}\r\n\r', '\nevent: notification\ndata: {"text":"中文"}\n\n']) {
    parser.push(chunk)
  }
  assert.deepEqual(msgs, [{ event: 'snapshot', data: '{"seq":\n10}' }, { event: 'notification', data: '{"text":"中文"}' }])

  const bigMsgs: Array<{ event: string; data: string }> = []
  const bigParser = new SseParser((m) => bigMsgs.push(m))
  const raw = `event: conversation.live\r\ndata: ${'x'.repeat(200_000)}\r\n\r\n`
  for (let i = 0; i < raw.length; i += 1024) bigParser.push(raw.slice(i, i + 1024))
  assert.deepEqual([bigMsgs.length, bigMsgs[0]?.event, bigMsgs[0]?.data.length], [1, 'conversation.live', 200_000])

  const oversized = new SseParser(() => {})
  oversized.push(`data: ${'a'.repeat(2 * 1024 * 1024)}\n`)
  assert.throws(() => oversized.push(`data: ${'b'.repeat(2 * 1024 * 1024 + 10)}\n`), /client receive limit/)
})

test('applySnapshot / applyEventFrame：排序、SWR 保活与清理、缺帧/重复帧、pluginDocs 与 nodes 对账', () => {
  const sorted = applySnapshot(emptyLiveState(), {
    ...snapshot,
    conversations: [{ ...conv, id: 1, pinned: false, updatedAt: 100 }, { ...conv, id: 2, pinned: false, updatedAt: 300 }, { ...conv, id: 3, pinned: true, updatedAt: 50 }],
  })
  assert.deepEqual(sorted.conversations.map((i) => i.id), [3, 2, 1])

  const existingDetail: ConversationDetail = { ...conv, entries: [{ id: 1, kind: 'helmx.input', data: { text: 'hi' } }], nextCursor: 'cur-1', contextUsage: { tokens: 1200, contextWindow: 8000 } }
  const before = {
    ...emptyLiveState(),
    pluginDocs: { 'p/index': { old: true } },
    conversationDetails: { 1: existingDetail, 99: { ...conv, id: 99, title: '已删会话', entries: [{ id: 2, kind: 'pi.assistant' }] } },
  }
  const next = applySnapshot(before, { ...snapshot, conversations: [{ ...conv, title: '新标题' }] })
  assert.deepEqual([next.pluginDocs, next.conversationDetails[99], next.conversationDetails[1]?.entries.length, next.conversationDetails[1]?.nextCursor, next.conversationDetails[1]?.title, next.conversationDetails[1]?.contextUsage],
    [{}, undefined, 1, 'cur-1', '新标题', { tokens: 1200, contextWindow: 8000 }])
  assert.equal(applyEventFrame(next, { seq: 10, event: { type: 'conversation.deleted', conversationId: 1 } }), next)
  assert.throws(() => applyEventFrame(next, { seq: 12, event: { type: 'notification', level: 'info', title: 'lost' } }), /sequence gap/)
  assert.equal(applyEventFrame(next, { seq: 11, event: { type: 'custom', payload: 1 } }).seq, 11)

  // pluginDocs validation
  const withDocs = applySnapshot(emptyLiveState(), {
    ...snapshot,
    pluginDocs: [{ pluginId: 'builtin:workflow', name: 'runs', value: { runs: [] } }, { pluginId: 'p2', name: 'index', value: 42 }],
  })
  assert.deepEqual(withDocs.pluginDocs, { 'builtin:workflow/runs': { runs: [] }, 'p2/index': 42 })
  assert.throws(() => applySnapshot(emptyLiveState(), { ...snapshot, pluginDocs: 'bad' as unknown as HelmxSnapshot['pluginDocs'] }), /[Ii]nvalid/)
  assert.throws(() => applySnapshot(emptyLiveState(), { ...snapshot, pluginDocs: [{ pluginId: 1, name: 'x', value: null } as unknown as NonNullable<HelmxSnapshot['pluginDocs']>[number]] }), /[Ii]nvalid/)

  // ask.upsert/resolved & disabled plugin cleanup
  let askState = applySnapshot(emptyLiveState(), snapshot)
  askState = applyEventFrame(askState, { seq: 11, event: { type: 'ask.upsert', ask: { id: 'a', conversationId: 1, title: '确认', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false }, initialValues: {}, status: 'pending', createdAt: 1 } } })
  askState = applyEventFrame(askState, { seq: 12, event: { type: 'ask.resolved', askId: 'a', status: 'superseded', answers: {} } })
  assert.deepEqual(askState.pendingAsks, [])
  askState = { ...askState, pluginDocs: { 'p/doc': { secret: false } } }
  askState = applyEventFrame(askState, { seq: 13, event: { type: 'plugin.changed', plugin: { id: 'p', name: 'P', version: '1', enabled: false, hooks: [], actions: [], tools: [] }, ui: [] } })
  assert.deepEqual(askState.pluginDocs, {})

  // nodes snapshot + sortNodes + node.changed lifecycle
  assert.equal(emptyLiveState().nodesLoaded, false)
  let nState = applySnapshot(emptyLiveState(), { ...snapshot, nodes: [gpuNode, localNode] })
  assert.deepEqual([nState.nodesLoaded, nState.nodes.map((n) => n.id)], [true, ['local', 'gpu-box']])
  assert.deepEqual([applySnapshot(emptyLiveState(), snapshot).nodesLoaded, applySnapshot(emptyLiveState(), { ...snapshot, nodes: [] }).nodesLoaded], [false, true])
  assert.deepEqual(sortNodes([{ id: 'b', kind: 'byom', online: false }, localNode, { id: 'a', kind: 'byom', online: false }]).map((n) => n.id), ['local', 'a', 'b'])

  nState = applyEventFrame(nState, { seq: 11, event: { type: 'node.changed', node: { ...gpuNode, online: true, hostname: 'gpu' } } })
  assert.deepEqual([nState.nodes.map((n) => n.id), nState.nodes[1]?.online, nState.nodes[1]?.hostname], [['local', 'gpu-box'], true, 'gpu'])
  nState = applyEventFrame(nState, { seq: 12, event: { type: 'node.changed', node: { ...gpuNode, online: false } } })
  assert.deepEqual([nState.nodes.length, nState.nodes[1]?.online], [2, false])
  nState = applyEventFrame(nState, { seq: 13, event: { type: 'node.changed', node: { id: 'gpu-box', kind: 'byom', online: false }, removed: true } })
  assert.deepEqual(nState.nodes.map((n) => n.id), ['local'])
  nState = applyEventFrame(nState, { seq: 14, event: { type: 'node.changed', node: { id: 'macbook-pro', kind: 'byom', online: true } } })
  assert.deepEqual(nState.nodes.map((n) => n.id), ['local', 'macbook-pro'])
})

test('mergeConversationDetail / applyConversationEntry：详情合并、pendingEntries、引用短路、断层替换与 contextUsage/override 保真', () => {
  // HTTP detail must not overwrite newer SSE entries/summary; cursor exhaustion
  let state = applySnapshot(emptyLiveState(), snapshot)
  const d1: ConversationDetail = { ...conv, entries: [{ id: 2, kind: 'helmx.input' }], nextCursor: 'older' }
  state = mergeConversationDetail(state, d1)
  state = applyEventFrame(state, { seq: 11, event: { type: 'conversation.entry', conversationId: 1, entry: { id: 3, kind: 'pi.assistant' } } })
  state = applyEventFrame(state, { seq: 12, event: { type: 'conversation.upsert', conversation: { ...conv, title: '新标题' } } })
  state = mergeConversationDetail(state, d1)
  assert.deepEqual([state.conversationDetails[1]?.entries.map((e) => e.id), state.conversationDetails[1]?.title], [[2, 3], '新标题'])
  state = mergeConversationDetail(state, { ...conv, entries: [{ id: 1, kind: 'helmx.input' }] }, { olderPage: true })
  assert.deepEqual([state.conversationDetails[1]?.entries.map((e) => e.id), state.conversationDetails[1]?.nextCursor], [[1, 2, 3], undefined])

  // Pending entries buffered only when in-flight
  let pState = applySnapshot(emptyLiveState(), snapshot)
  const ignored = applyEventFrame(pState, { seq: 11, event: { type: 'conversation.entry', conversationId: 99, entry: { id: 100, kind: 'pi.assistant' } } })
  assert.deepEqual([ignored.seq, ignored.pendingEntries, ignored.conversationDetails === pState.conversationDetails], [11, {}, true])
  pState = applyEventFrame(pState, { seq: 11, event: { type: 'conversation.entry', conversationId: 1, entry: { id: 5, kind: 'pi.assistant' } } }, { pendingDetailIds: new Set([1]) })
  assert.deepEqual(pState.pendingEntries[1]?.map((e) => e.id), [5])
  pState = mergeConversationDetail(pState, { ...conv, entries: [{ id: 4, kind: 'helmx.input' }] })
  assert.deepEqual([pState.conversationDetails[1]?.entries.map((e) => e.id), pState.pendingEntries], [[4, 5], {}])

  // contextUsage backfill vs SSE authority
  const u1 = { tokens: 25_000, contextWindow: 100_000 }
  const backfilled = mergeConversationDetail(applySnapshot(emptyLiveState(), snapshot), { ...conv, entries: [], contextUsage: u1 })
  assert.deepEqual([backfilled.conversations.find((c) => c.id === 1)?.contextUsage, backfilled.conversationDetails[1]?.contextUsage], [u1, u1])
  let sseUsage = applyEventFrame(applySnapshot(emptyLiveState(), snapshot), { seq: 11, event: { type: 'conversation.upsert', conversation: { ...conv, contextUsage: { tokens: 50_000 } } } })
  sseUsage = mergeConversationDetail(sseUsage, { ...conv, entries: [], contextUsage: { tokens: 12_000 } })
  assert.deepEqual([sseUsage.conversations.find((c) => c.id === 1)?.contextUsage, sseUsage.conversationDetails[1]?.contextUsage], [{ tokens: 50_000 }, { tokens: 50_000 }])

  // applyConversationEntry in-place replace, detailPending, clearPendingEntries, evictConversationDetails, full-entry preservation
  const trunc = { id: 2, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: '预览' }], truncated: true }] }
  const full = { id: 2, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: '完整原文'.repeat(50) }] }] }
  const stReplace = applyConversationEntry({ ...emptyLiveState(), conversationDetails: { 1: { ...conv, entries: [{ id: 1, kind: 'pi.user' }, trunc, { id: 3, kind: 'pi.assistant' }], nextCursor: 'cursor-1' } } }, 1, full)
  assert.deepEqual(stReplace.conversationDetails[1]!.entries.map((e) => e.id), [1, 2, 3])
  assert.ok(stReplace.conversationDetails[1]!.entries[1] === full && stReplace.conversationDetails[1]!.nextCursor === 'cursor-1' && applyConversationEntry(stReplace, 1, full) === stReplace)

  const pageMerged = mergeConversationDetail(stReplace, { ...conv, entries: [trunc], nextCursor: 'cur2' }, { olderPage: true })
  assert.ok(pageMerged.conversationDetails[1]!.entries.find((e) => e.id === 2) === full)

  const stEmpty = emptyLiveState()
  const e7 = { id: 7, kind: 'pi.assistant' }
  assert.ok(applyConversationEntry(stEmpty, 5, e7) === stEmpty)
  let stBuf = applyConversationEntry(stEmpty, 5, e7, { detailPending: true })
  stBuf = applyConversationEntry(stBuf, 5, { id: 8, kind: 'pi.tool-result' }, { detailPending: true })
  stBuf = applyConversationEntry(stBuf, 6, { id: 2, kind: 'pi.user' }, { detailPending: true })
  stBuf = mergeConversationDetail(stBuf, { ...conv, id: 1, entries: [{ id: 1, kind: 'helmx.input' }] })
  stBuf = mergeConversationDetail(stBuf, { ...conv, id: 2, entries: [{ id: 2, kind: 'helmx.input' }] })
  assert.deepEqual(stBuf.pendingEntries[5]!.map((i) => i.id), [7, 8])
  assert.ok(clearPendingEntries(stBuf, 999) === stBuf)
  const cleared = clearPendingEntries(stBuf, 5)
  assert.deepEqual([cleared.pendingEntries[5], cleared.pendingEntries[6]?.length], [undefined, 1])
  assert.ok(evictConversationDetails(cleared, [999]) === cleared)
  const evicted = evictConversationDetails(cleared, [1, 6])
  assert.deepEqual([evicted.conversationDetails[1], evicted.conversationDetails[2]?.id, evicted.pendingEntries[6]], [undefined, 2, undefined])

  // conversation.entry event in-place replace
  let evRep: ReturnType<typeof emptyLiveState> = { ...emptyLiveState(), seq: 0, conversationDetails: { 1: { ...conv, entries: [{ id: 1, kind: 'pi.user' }, { id: 2, kind: 'pi.assistant' }] } } }
  evRep = applyEventFrame(evRep, { seq: 1, event: { type: 'conversation.entry', conversationId: 1, entry: { id: 3, kind: 'pi.tool-result' } } })
  evRep = applyEventFrame(evRep, { seq: 2, event: { type: 'conversation.entry', conversationId: 1, entry: { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c', content: [] }] } } })
  assert.deepEqual(evRep.conversationDetails[1]!.entries.map((e) => e.id), [1, 2, 3])

  // P1-2: disjoint page replacement & undefined nextCursor reset
  let gapSt = mergeConversationDetail(applySnapshot(emptyLiveState(), snapshot), { ...conv, entries: [{ id: 1, kind: 'helmx.input' }, { id: 2, kind: 'pi.assistant' }], nextCursor: 'old-cursor' })
  gapSt = { ...gapSt, pendingEntries: { 1: [{ id: 52, kind: 'pi.assistant' }] } }
  gapSt = mergeConversationDetail(gapSt, { ...conv, entries: [{ id: 50, kind: 'helmx.input' }, { id: 51, kind: 'pi.assistant' }], nextCursor: '49' })
  assert.deepEqual([gapSt.conversationDetails[1]?.entries.map((e) => e.id), gapSt.conversationDetails[1]?.nextCursor], [[50, 51, 52], '49'])
  gapSt = mergeConversationDetail(gapSt, { ...conv, entries: [{ id: 51, kind: 'pi.assistant' }], nextCursor: undefined })
  assert.deepEqual([gapSt.conversationDetails[1]?.entries.map((e) => e.id), gapSt.conversationDetails[1]?.nextCursor], [[51], undefined])

  // Structural sharing short-circuit on unchanged refresh, append preservation, in-place mutation update
  const se1 = { id: 1, kind: 'helmx.input', text: 'hello' }
  const se2 = { id: 2, kind: 'pi.assistant', text: 'world', presentationMeta: { done: 1, total: 2 } }
  const sBase = mergeConversationDetail(applySnapshot(emptyLiveState(), snapshot), { ...conv, entries: [se1, se2], nextCursor: 'cursor-1' })
  const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T
  assert.ok(mergeConversationDetail(sBase, clone({ ...conv, entries: [se1, se2], nextCursor: 'cursor-1' })) === sBase)
  const sApp = mergeConversationDetail(sBase, clone({ ...conv, entries: [se1, se2, { id: 3, kind: 'pi.assistant', text: 'next' }], nextCursor: 'cursor-1' }))
  assert.ok(sApp !== sBase && sApp.conversationDetails[1]?.entries.length === 3 && sApp.conversationDetails[1]!.entries[0] === sBase.conversationDetails[1]!.entries[0] && sApp.conversationDetails[1]!.entries[1] === sBase.conversationDetails[1]!.entries[1])
  const sUnpaged = mergeConversationDetail(sBase, clone({ ...conv, entries: [se1, se2] }))
  const sMut = mergeConversationDetail(sUnpaged, clone({ ...conv, entries: [se1, { ...se2, presentationMeta: { done: 2, total: 2 } }] }))
  assert.ok(sMut !== sUnpaged && sMut.conversationDetails[1]!.entries[0] === sUnpaged.conversationDetails[1]!.entries[0])
  assert.deepEqual((sMut.conversationDetails[1]?.entries[1] as { presentationMeta?: unknown })?.presentationMeta, { done: 2, total: 2 })

  // runtimeModelOverride & effectiveModelRef fidelity and cleanup across snapshot/merge/upsert
  const baseDetail: ConversationDetail = { ...conv, model: 'faux/base', thinkingLevel: 'low', entries: [{ id: 1, kind: 'pi.assistant' }] }
  for (const [field, extra] of [
    ['runtimeModelOverride', { model: 'anthropic/claude-opus-4-6', modelOverride: 'faux/base', runtimeModelOverride: true, thinkingLevel: 'max' }],
    ['effectiveModelRef', { model: 'faux/base', effectiveModelRef: 'tier/claude-tier' }],
  ] as const) {
    const flagged: ConversationSummary = { ...conv, ...extra }
    const sn = applySnapshot({ ...emptyLiveState(), conversationDetails: { 1: baseDetail } }, { ...snapshot, conversations: [flagged] })
    assert.equal((sn.conversations[0] as unknown as Record<string, unknown>)[field], (extra as Record<string, unknown>)[field])
    assert.equal((sn.conversationDetails[1] as unknown as Record<string, unknown>)[field], (extra as Record<string, unknown>)[field])

    const staleDetail: ConversationDetail = { ...flagged, entries: [{ id: 1, kind: 'pi.assistant' }] }
    const clearedSummary = { ...sn, conversations: [{ ...conv, model: 'faux/base', thinkingLevel: 'low' }] }
    assert.equal(field in (mergeConversationDetail(clearedSummary, staleDetail).conversationDetails[1] ?? {}), false)
    if (field === 'runtimeModelOverride') assert.equal(mergeConversationDetail(emptyLiveState(), staleDetail).conversationDetails[1]?.runtimeModelOverride, true)

    const settled = applyEventFrame(sn, { seq: sn.seq + 1, event: { type: 'conversation.upsert', conversation: { ...conv, model: 'faux/base', thinkingLevel: 'low' } } })
    assert.deepEqual([field in (settled.conversations[0] ?? {}), field in (settled.conversationDetails[1] ?? {})], [false, false])
    const resnap = applySnapshot(sn, { ...snapshot, conversations: [{ ...conv, model: 'faux/base', thinkingLevel: 'low' }] })
    assert.equal(field in (resnap.conversationDetails[1] ?? {}), false)
  }
})

test('会话条目窗口：实时增长按回合裁头且游标精确、不可裁头的最新页溢出后重定基、深翻页裁尾标记未加载', () => {
  const win = (st: ReturnType<typeof emptyLiveState>) => readEntryWindow(st.conversationDetails[1])
  const turns = (from: number, count: number): ConversationEntry[] => {
    const out: ConversationEntry[] = []
    for (let t = 0; t < count; t += 1) {
      const u = from + t * 2
      out.push({ id: u, kind: 'helmx.input', data: { text: `q${u}`, origin: 'human' } })
      out.push({ id: u + 1, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: `a${u + 1}` }] }] })
    }
    return out
  }
  const live = (st: ReturnType<typeof emptyLiveState>, id: number) =>
    applyEventFrame(st, { seq: st.seq + 1, event: { type: 'conversation.entry', conversationId: 1, entry: { id: id, kind: 'pi.assistant' } } })
  const detail = (st: ReturnType<typeof emptyLiveState>) => st.conversationDetails[1]!

  // Latest-page head cannot be trimmed: freeze at the budget until a latest-page merge rebases.
  let st = mergeConversationDetail(applySnapshot(emptyLiveState(), snapshot), { ...conv, entries: turns(1, 10), nextCursor: 'c1' })
  assert.deepEqual([detail(st).entries.length, win(st).anchors, detail(st).nextCursor, win(st).bytes > 0], [20, [{ first: 1, before: undefined, after: 'c1' }], 'c1', true])
  for (let id = 21; id < 21 + ENTRY_WINDOW_MAX_ENTRIES; id += 1) st = live(st, id)
  assert.deepEqual([detail(st).entries.length, detail(st).entries[0]!.id, win(st).overflow, detail(st).nextCursor], [ENTRY_WINDOW_MAX_ENTRIES, 1, true, 'c1'])
  const latestPage = turns(21 + ENTRY_WINDOW_MAX_ENTRIES - 20, 10)
  st = mergeConversationDetail(st, { ...conv, entries: latestPage, nextCursor: 'c9' })
  assert.deepEqual([detail(st).entries, detail(st).nextCursor, win(st)], [latestPage, 'c9', { anchors: [{ first: latestPage[0]!.id, before: undefined, after: 'c9' }], bytes: win(st).bytes, newerTrimmed: false, overflow: false }])

  // Deep paging records the cursor each page was fetched with; live growth then trims into that page and rewinds `nextCursor` exactly.
  let pg = mergeConversationDetail(applySnapshot(emptyLiveState(), snapshot), { ...conv, entries: turns(5001, 10), nextCursor: 'c1' })
  pg = mergeConversationDetail(pg, { ...conv, entries: turns(1001, 700), nextCursor: 'c2' }, { olderPage: true, cursor: 'c1' })
  assert.deepEqual([detail(pg).entries.length, detail(pg).entries[0]!.id, detail(pg).nextCursor, win(pg).anchors.map((a) => a.first), win(pg).newerTrimmed], [1420, 1001, 'c2', [1001, 5001], false])
  let grown = pg
  for (let id = 6001; id <= 6081; id += 1) grown = live(grown, id)
  assert.deepEqual([detail(grown).entries[0]!.id, detail(grown).entries.length, detail(grown).nextCursor, win(grown).anchors.map((a) => a.first), win(grown).overflow], [1377, 1125, 'c1', [1001, 5001], false])
  const restored = mergeConversationDetail(grown, { ...conv, entries: turns(1001, 700), nextCursor: 'c2' }, { olderPage: true, cursor: 'c1' })
  const rd = detail(restored)
  assert.deepEqual([rd.entries[0]!.id, rd.nextCursor, win(restored).newerTrimmed, win(restored).overflow, rd.entries.at(-1)!.kind, rd.entries.length], [1001, 'c2', true, false, 'pi.assistant', 1124])
  assert.ok(rd.entries.length <= ENTRY_WINDOW_MAX_ENTRIES * ENTRY_WINDOW_TRIM_RATIO)

  // An older page without visible entries still advances the cursor instead of stalling on the same request.
  const skipped = mergeConversationDetail(pg, { ...conv, entries: [], nextCursor: 'c-empty' }, { olderPage: true, cursor: 'c1' })
  assert.deepEqual([detail(skipped).entries, detail(skipped).nextCursor, win(skipped).anchors.map((a) => a.first)], [detail(pg).entries, 'c-empty', [1001, 5001]])

  // Trimmed live end: new live entries are dropped, in-place updates still land, and "Jump to latest" merges or replaces.
  assert.ok(detail(live(restored, 99999)).entries === rd.entries && win(live(restored, 99999)).newerTrimmed === true)
  const edited = { ...rd.entries[0]!, data: { text: 'edited', origin: 'human' } }
  const updated = applyConversationEntry(restored, 1, edited)
  assert.ok(detail(updated).entries[0] === edited && win(updated).newerTrimmed === true && detail(updated).nextCursor === 'c2')
  const tailId = Number(rd.entries.at(-1)!.id)
  const bridged = mergeConversationDetail(restored, { ...conv, entries: turns(tailId - 9, 10), nextCursor: 'c0' })
  assert.deepEqual([detail(bridged).entries[0]!.id, detail(bridged).entries.at(-1)!.id, detail(bridged).nextCursor, win(bridged).newerTrimmed], [1001, tailId + 10, 'c2', false])
  const jumped = mergeConversationDetail(restored, { ...conv, entries: turns(5001, 10), nextCursor: 'c1' })
  assert.deepEqual([detail(jumped).entries.map((e) => e.id), detail(jumped).nextCursor, win(jumped).newerTrimmed, win(jumped).anchors.length], [turns(5001, 10).map((e) => e.id), 'c1', false, 1])

  // Byte budget: a few huge entries overflow without anchors and the latest page alone is the floor (never re-flags overflow).
  const huge = (id: number): ConversationEntry => ({ id, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c', content: [{ type: 'text', text: 'x'.repeat(3 * 1024 * 1024) }] }] })
  let big = mergeConversationDetail(applySnapshot(emptyLiveState(), snapshot), { ...conv, entries: [huge(1), huge(2)] })
  assert.ok(win(big).overflow === false && win(big).bytes > ENTRY_WINDOW_MAX_BYTES)
  big = applyConversationEntry(big, 1, huge(3))
  assert.deepEqual([win(big).overflow, detail(big).entries.length], [true, 2])
  const floor = mergeConversationDetail(big, { ...conv, entries: [huge(1), huge(2)], nextCursor: undefined })
  assert.deepEqual([detail(floor).entries.length, win(floor).overflow, win(floor).newerTrimmed], [2, false, false])

  // Pending buffer stays bounded while the detail request hangs; the merge then marks the live end as unloaded.
  let pend: ReturnType<typeof emptyLiveState> = { ...emptyLiveState(), seq: 0 }
  for (let id = 1; id <= PENDING_ENTRIES_LIMIT + 5; id += 1) pend = applyConversationEntry(pend, 7, { id: id, kind: 'pi.assistant' }, { detailPending: true })
  assert.deepEqual([pend.pendingEntries[7]!.length, pend.pendingEntryOverflow.has(7)], [PENDING_ENTRIES_LIMIT, true])
  const mergedPending = mergeConversationDetail(pend, { ...conv, id: 7, entries: [] })
  assert.deepEqual([mergedPending.conversationDetails[7]!.entries.length, readEntryWindow(mergedPending.conversationDetails[7]).newerTrimmed, mergedPending.pendingEntryOverflow.has(7)], [PENDING_ENTRIES_LIMIT, true, false])
  assert.ok(applyConversationEntry(mergedPending, 7, { id: 99999, kind: 'pi.assistant' }) === mergedPending)
  pend = applyConversationEntry(pend, 8, { id: 1, kind: 'pi.assistant' }, { detailPending: true })
  const cleared = clearPendingEntries(pend, 7)
  assert.deepEqual([cleared.pendingEntries[7], cleared.pendingEntryOverflow.has(7), cleared.pendingEntries[8]!.length], [undefined, false, 1])
  const evictedPending = evictConversationDetails(pend, [7])
  assert.deepEqual([evictedPending.pendingEntries[7], evictedPending.pendingEntryOverflow.has(7)], [undefined, false])
  const deletedPending = applyEventFrame({ ...pend, seq: 0 }, { seq: 1, event: { type: 'conversation.deleted', conversationId: 7 } })
  assert.deepEqual([deletedPending.pendingEntries[7], deletedPending.pendingEntryOverflow.has(7)], [undefined, false])
})

test('conversationLives：快照重建、resumed 对账、终态交接与 applyTransientLiveDeltaFrame 增量合并', () => {
  assert.equal(sseClientTimings.idleTimeoutMs, 30_000)
  const before = { ...emptyLiveState(), conversationLives: { 2: { ...queuedLive, conversationId: 2 } } }
  const restored = applySnapshot(before, { ...snapshot, conversationLives: [queuedLive] })
  assert.deepEqual([Object.keys(restored.conversationLives), restored.conversationLives[1]?.queuedInputs?.[0]?.id], [['1'], 'req-1'])

  const next = applyTransientLiveFrame(restored, { live: { ...queuedLive, queuedInputs: [], updatedAt: 90 } })
  assert.deepEqual([next.seq, next.conversationLives[1]?.queuedInputs], [restored.seq, []])
  assert.deepEqual(applyEventFrame(next, { seq: 11, event: { type: 'conversation.deleted', conversationId: 1 } }).conversationLives, {})

  assert.throws(() => applyTransientLiveFrame(restored, { live: { conversationId: 'bad' } } as never), /[Ii]nvalid/)
  assert.equal(parseResumedConversationLives({ bootId: 'test-boot', seq: 10, headSeq: 10 }), null)
  assert.throws(() => parseResumedConversationLives({ bootId: 'test-boot', seq: 10, headSeq: 10, conversationLives: 'bad' as never }), /[Ii]nvalid/)
  const reconciled = applyResumedConversationLives(restored, parseResumedConversationLives({ bootId: 'test-boot', seq: 10, headSeq: 11, conversationLives: [{ conversationId: 2, text: '恢复中的流', tools: [], updatedAt: 120 }] })!)
  assert.deepEqual([reconciled.conversationLives[1], reconciled.conversationLives[2]?.text], [undefined, '恢复中的流'])

  assert.deepEqual(applySnapshot(emptyLiveState(), snapshot).conversationLives, {})
  assert.throws(() => applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: [{ bad: true } as unknown as ConversationLive] }), /[Ii]nvalid/)
  assert.throws(() => applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: 'x' as unknown as ConversationLive[] }), /[Ii]nvalid/)

  // Terminal handoff: keep queue-only live when queuedInputs non-empty, delete when empty, keep during working/blocked
  let wk = applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: [{ conversationId: 1, text: '流式中', thinking: '思考中', tools: [{ callId: 'c1', toolName: 'bash', status: 'running' }], queuedInputs: queuedLive.queuedInputs, updatedAt: 60 }] })
  wk = applyEventFrame(wk, { seq: 11, event: { type: 'conversation.upsert', conversation: { ...conv, status: 'done' } } })
  assert.deepEqual([wk.conversationLives[1]?.text, wk.conversationLives[1]?.thinking, wk.conversationLives[1]?.tools, wk.conversationLives[1]?.queuedInputs?.[0]?.id], ['', undefined, [], 'req-1'])
  wk = applyTransientLiveFrame(wk, { live: { conversationId: 1, text: '下一轮', tools: [], updatedAt: 100 } })
  assert.deepEqual([wk.conversationLives[1]?.text, wk.conversationLives[1]?.queuedInputs], ['下一轮', undefined])

  for (const ql of [undefined, []]) {
    let st = applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: [{ conversationId: 1, text: '已完成', tools: [], updatedAt: 70, ...(ql ? { queuedInputs: ql } : {}) }] })
    st = applyEventFrame(st, { seq: 11, event: { type: 'conversation.upsert', conversation: { ...conv, status: 'done' } } })
    assert.equal(st.conversationLives[1], undefined)
  }
  let active = applySnapshot(emptyLiveState(), { ...snapshot, conversationLives: [queuedLive] })
  for (const [seq, status] of [[11, 'working'], [12, 'blocked']] as const) {
    active = applyEventFrame(active, { seq, event: { type: 'conversation.upsert', conversation: { ...conv, status } } })
    assert.ok(active.conversationLives[1])
  }

  // Delta frames & baseRev check
  const s0 = applyTransientLiveFrame(emptyLiveState(), {
    live: {
      conversationId: 1, text: 'hello', thinking: 'step 1', tools: [], updatedAt: 100, rev: 1,
      generation: { taskId: 5, attempt: 1, message: { content: [{ type: 'thinking', thinking: 'step 1' }, { type: 'text', text: 'hello' }], usage: { output: 10 } } },
    },
  })
  const s1 = applyTransientLiveDeltaFrame(s0, {
    delta: {
      conversationId: 1, baseRev: 1, rev: 2, updatedAt: 150, text: [5, ' world'], thinking: [6, ' + step 2'],
      generation: { mode: 'patch', taskId: 5, attempt: 1, blocks: [{ op: 'thinking', patch: [6, ' + step 2'] }, { op: 'text', patch: [5, ' world'] }], usage: { output: 18 } },
    },
  })
  assert.deepEqual([s1.conversationLives[1]?.text, s1.conversationLives[1]?.thinking, s1.conversationLives[1]?.rev, s1.conversationLives[1]?.generation?.message?.usage?.output], ['hello world', 'step 1 + step 2', 2, 18])
  const s2 = applyTransientLiveDeltaFrame(s1, { delta: { conversationId: 1, baseRev: 2, rev: 3, updatedAt: 180, text: [6, '[REDACTED]'] } })
  assert.deepEqual([s2.conversationLives[1]?.text, s2.conversationLives[1]?.rev], ['hello [REDACTED]', 3])
  assert.throws(() => applyTransientLiveDeltaFrame(s2, { delta: { conversationId: 1, baseRev: 2, rev: 4, updatedAt: 190, text: [0, 'x'] } }), /mismatch/)
})

test('plugin.changed / omitPluginDocLoadErrors / reconcilePluginsState 活跃态与文档对账', () => {
  const makeUi = (pluginId: string) => ({ pluginId, surface: 'plugin.slot' as const, spec: { id: `${pluginId}-slot`, target: 'builtin:composer/status', client: { module: 'index.tsx', export: 'Panel' } } })
  const mkP = (id: string, extra?: Record<string, unknown>) => ({ id, name: id, enabled: true, status: 'active' as const, hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': `h-${id}` }, publicConfig: { v: 1 }, ...extra })

  const ui1 = makeUi('p1')
  const p1 = mkP('p1', { publicConfig: { refreshSec: 5 } })
  const p2 = mkP('p2')
  let st = applySnapshot(emptyLiveState(), { ...snapshot, plugins: [p1, p2], ui: [ui1], pluginDocs: [{ pluginId: 'p1', name: 'status', value: { ok: true } }, { pluginId: 'p2', name: 'other', value: { keep: 1 } }] })
  const uiBefore = st.uiContributions
  st = applyEventFrame(st, { seq: 11, event: { type: 'plugin.changed', plugin: { ...p1, publicConfig: { refreshSec: 15 } }, ui: [ui1] } })
  assert.ok(st.uiContributions === uiBefore)
  assert.deepEqual([st.pluginDocs, st.plugins.find((p) => p.id === 'p1')?.publicConfig], [{ 'p1/status': { ok: true }, 'p2/other': { keep: 1 } }, { refreshSec: 15 }])

  st = applyEventFrame(st, { seq: 12, event: { type: 'plugin.changed', plugin: { ...p1, enabled: true, status: 'failed' }, ui: [ui1] } })
  assert.deepEqual([st.uiContributions, st.pluginDocs], [[], { 'p2/other': { keep: 1 } }])
  st = applyEventFrame(st, { seq: 13, event: { type: 'plugin.doc.updated', doc: { pluginId: 'p1', name: 'status', value: { stale: true } } } })
  assert.equal(st.pluginDocs['p1/status'], undefined)

  const snapFailed = applySnapshot(emptyLiveState(), { ...snapshot, plugins: [{ ...p1, enabled: true, status: 'failed' }, p2], ui: [ui1], pluginDocs: [{ pluginId: 'p1', name: 'status', value: { bad: true } }, { pluginId: 'p2', name: 'other', value: { keep: 2 } }] })
  assert.deepEqual([snapFailed.uiContributions, snapFailed.pluginDocs], [[], { 'p2/other': { keep: 2 } }])

  // omitPluginDocLoadErrors
  const errs: Record<string, string> = { 'doc:p1/status': 'err1', 'doc:p1/extra': 'err2', 'doc:p1-other/status': 'keep-prefix', 'doc:p2/status': 'keep-p2', 'conversation:1': 'keep-conv' }
  assert.ok(omitPluginDocLoadErrors(errs, new Set(['missing'])) === errs)
  assert.deepEqual(omitPluginDocLoadErrors(errs, new Set(['p1'])), { 'doc:p1-other/status': 'keep-prefix', 'doc:p2/status': 'keep-p2', 'conversation:1': 'keep-conv' })

  // reconcilePluginsState
  const ids = ['keep', 'hash', 'fail', 'dis', 'rem']
  const s0 = applySnapshot(emptyLiveState(), { ...snapshot, plugins: ids.map((id) => mkP(id)), ui: ids.map(makeUi), pluginDocs: ids.map((id) => ({ pluginId: id, name: 'd', value: { ok: id } })) })
  const same = reconcilePluginsState(s0, s0.plugins)
  assert.ok(same.state === s0 && same.inactivePluginIds.size === 0 && same.invalidatedDocPluginIds.size === 0)
  const cfg = reconcilePluginsState(s0, [mkP('keep', { publicConfig: { v: 2 } }), ...s0.plugins.slice(1)])
  assert.ok(cfg.state.uiContributions === s0.uiContributions && cfg.state.pluginDocs === s0.pluginDocs && cfg.inactivePluginIds.size === 0 && cfg.invalidatedDocPluginIds.size === 0)
  assert.deepEqual(cfg.state.plugins.find((p) => p.id === 'keep')?.publicConfig, { v: 2 })

  const mixed = reconcilePluginsState(s0, [mkP('keep'), mkP('hash', { clientHashes: { 'index.tsx': 'h-hash-v2' } }), mkP('fail', { enabled: true, status: 'failed' }), mkP('dis', { enabled: false, status: 'disabled' })])
  assert.deepEqual([mixed.state.uiContributions.map((u) => u.pluginId), mixed.state.pluginDocs, [...mixed.inactivePluginIds].sort(), [...mixed.invalidatedDocPluginIds].sort()],
    [['keep', 'hash'], { 'keep/d': { ok: 'keep' } }, ['dis', 'fail', 'rem'], ['dis', 'fail', 'hash', 'rem']])
  const rec = reconcilePluginsState(mixed.state, [mkP('keep'), mkP('hash', { clientHashes: { 'index.tsx': 'h-hash-v2' } }), mkP('fail', { enabled: true, status: 'active' }), mkP('dis', { enabled: false, status: 'disabled' })])
  assert.deepEqual([rec.inactivePluginIds.has('fail'), rec.invalidatedDocPluginIds.has('fail'), isPluginSummaryActive === protocolIsPluginSummaryActive], [false, true, true])
})

test('normalizeModelCatalogInfo、assetsApi.setModelFilter、submitInput 单轮参数与 authTokenEpoch 401 防误踢', async () => {
  const cat = normalizeModelCatalogInfo({
    models: [{ provider: 'gateway', modelId: 'family/model', label: 'Family Model', available: true, contextWindow: 200_000 }, { provider: 'anthropic', modelId: 'claude', available: false }],
    thinkingLevels: { 'gateway/family/model': ['off', 'low', 'high'] },
    defaultModel: 'magpie/group/smart', defaultCompactionModel: 'openai/gpt-4o-mini', defaultCompactionThinkingLevel: 'low',
    modelTiers: [{ id: 'auto', model: 'anthropic/claude', available: true, thinkingLevel: 'high', thinkingLevels: ['off', 'high'], description: 'Auto', executorModel: 'faux/legacy', maxExecutionSteps: 30 }],
  })
  assert.deepEqual(cat.models, [
    { id: 'gateway/family/model', provider: 'gateway', modelId: 'family/model', label: 'Family Model', available: true, contextWindow: 200_000, thinkingLevels: ['off', 'low', 'high'] },
    { id: 'anthropic/claude', provider: 'anthropic', modelId: 'claude', available: false, thinkingLevels: ['off'] },
  ])
  assert.equal('contextWindow' in cat.models[1]!, false)
  assert.deepEqual([cat.defaultModel, cat.defaultCompactionModel, cat.defaultCompactionThinkingLevel], ['magpie/group/smart', 'openai/gpt-4o-mini', 'low'])
  assert.deepEqual(cat.modelTiers, [{ id: 'auto', model: 'anthropic/claude', available: true, thinkingLevel: 'high', thinkingLevels: ['off', 'high'], description: 'Auto' }])
  assert.equal(normalizeModelCatalogInfo({ models: [] }).models.length, 0)
  assert.throws(() => normalizeModelCatalogInfo({ models: [{ ...cat.models[0], label: 1 }] }), /Invalid model catalog entry/)
  for (const bad of [{ models: [{ id: 'fake' }] }, [1, 2], ...[0, -128_000, Number.POSITIVE_INFINITY, '200000'].map((cw) => ({ models: [{ provider: 'm', modelId: 'b', available: true, contextWindow: cw }] }))]) {
    assert.throws(() => normalizeModelCatalogInfo(bad), /[Ii]nvalid/)
  }

  // setModelFilter + submitInput
  let mode: 'ok' | 'bad-catalog' | 'bad-envelope' = 'ok'
  const bodies: Array<Record<string, unknown>> = []
  await withFetchStub(async (input, init) => {
    if (String(input).includes('/input')) {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return jsonOk({ submissionId: 1, status: 'dispatched' })
    }
    assert.equal(init?.method, 'PUT')
    if (mode === 'bad-catalog') return jsonOk({ ok: true, catalog: { models: [{ id: 'broken' }] } })
    if (mode === 'bad-envelope') return jsonOk({ catalog: { models: [] } })
    return jsonOk({ ok: true, catalog: { models: [{ provider: 'faux', modelId: 'faux-1', available: true, contextWindow: 128_000 }, { provider: 'faux', modelId: 'faux-2', available: true, disabled: true }], thinkingLevels: { 'faux/faux-1': ['off', 'high'] }, defaultModel: 'faux/faux-1' } })
  }, async () => {
    const res = await assetsApi.setModelFilter({ provider: 'faux', disabledModels: ['faux-2'] })
    assert.deepEqual([res.ok, res.catalog.defaultModel, res.catalog.models.length, res.catalog.models[1]?.disabled], [true, 'faux/faux-1', 2, true])
    mode = 'bad-catalog'
    await assert.rejects(() => assetsApi.setModelFilter({ provider: 'faux', disabledModels: [] }), /[Ii]nvalid/)
    mode = 'bad-envelope'
    await assert.rejects(() => assetsApi.setModelFilter({ provider: 'faux', disabledModels: [] }), /[Ii]nvalid/)

    await conversationsApi.submitInput(7, { text: 'try once', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high' })
    await conversationsApi.submitInput(7, { text: 'plain' })
    assert.deepEqual(bodies, [{ text: 'try once', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high' }, { text: 'plain' }])
  })

  // P1-3: authTokenEpoch guards stale 401
  const e0 = getAuthTokenEpoch()
  setStoredToken('tok-a')
  const e1 = getAuthTokenEpoch()
  assert.ok(e1 > e0)
  const g = globalThis as { window?: unknown }
  const origWindow = g.window
  const unauthEvents: string[] = []
  g.window = { dispatchEvent: (ev: Event) => { unauthEvents.push(ev.type); return true } }
  const oldReqGate = deferred<Response>()
  try {
    await withFetchStub((_url, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization']
      return auth === 'Bearer tok-a' ? oldReqGate.promise : Promise.resolve(jsonOk({ ok: true }, 401))
    }, async () => {
      const oldReq = coreRpc.request('GET', '/api/profiles')
      setStoredToken('tok-b')
      assert.ok(getAuthTokenEpoch() > e1)
      oldReqGate.resolve(jsonOk({ error: { code: 'unauthorized', message: 'stale' } }, 401))
      await assert.rejects(() => oldReq)
      assert.equal(unauthEvents.length, 0)
      await assert.rejects(() => coreRpc.request('GET', '/api/profiles'))
      assert.deepEqual(unauthEvents, ['helmx:unauthorized'])
    })
  } finally {
    setStoredToken(null)
    g.window = origWindow
  }
})

test('ordinary turns clear transient hints from the cached detail across live updates and reconnect', () => {
  for (const flag of ['quiet', 'quietCompletion'] as const) {
    const quiet = { ...conv, [flag]: true as const }
    const seed = applySnapshot(emptyLiveState(), { ...snapshot, conversations: [quiet] })
    const state = mergeConversationDetail(seed, { ...quiet, entries: [] })
    assert.ok(state.conversationDetails[1]![flag])
    const published = applyEventFrame(state, { seq: 11, event: { type: 'conversation.upsert', conversation: conv } })
    assert.ok(!Object.hasOwn(published.conversationDetails[1]!, flag))
    assert.ok(!Object.hasOwn(applySnapshot(state, snapshot).conversationDetails[1]!, flag))
  }
})
