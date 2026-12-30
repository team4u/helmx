/**
 * ConversationDetailService async decoupling, rewind cache, turn-based pagination,
 * descending entry classification, and TurnBoundaryTracker state machine unit tests.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Conversation } from '@earendil-works/pi-durable'
import { HelmxError, MAX_CONVERSATION_DETAIL_TURNS, RECENT_PROCESS_ENTRIES, type ConversationSummary, type PluginUiContribution } from '@helmx/protocol'
import { COMPACT_DETAIL_MAX_BYTES, FULL_DETAIL_MAX_BYTES, ConversationDetailService } from '../src/runtime/conversation-detail.js'
import { classifyDescendingEntry, TURN_HARD_ENTRY_CAP, TURN_SOFT_ENTRY_BUDGET, TurnBoundaryTracker } from '../src/runtime/conversation-pagination.js'
import { ReadingCache } from '../src/runtime/reading-index.js'
import { ReadingTools } from '../src/runtime/reading-tools.js'
import { assertRejectsCode, deferred, makeConversationSummary } from './helpers.js'

type FauxEntry = { id: number; kind: string; model?: unknown[]; data?: unknown }
const inputE = (id: number, text: string, inputId = `i${id}`): FauxEntry => ({ id, kind: 'helmx.input', data: { id: inputId, text } })
const asstE = (id: number, text: string): FauxEntry => ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text }] }] })
const sysE = (id: number): FauxEntry => ({ id, kind: 'pi.system', model: [{ role: 'system', content: '' }] })
const rewindE = (id: number, fromEntryId: number, throughEntryId: number): FauxEntry => ({ id, kind: 'helmx.rewind', data: { fromEntryId, throughEntryId } })
const summaryOf = (id: number, withUsage: boolean, extra: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversationSummary({ id, model: 'faux/model', lastEntryId: 2, ...(withUsage ? { contextUsage: { tokens: 1234 } } : {}), ...extra })

interface HostState {
  summary: ConversationSummary
  entries: FauxEntry[]
  refreshGate?: ReturnType<typeof deferred<void>>
  refreshError?: Error
  scheduleCalls: number
  ensureCalls: number
}

function makeService(state: HostState, opts: { useScheduleHost?: boolean; missingConversation?: boolean } = {}) {
  const fauxConv = { entries: async (_o: unknown, limit: number) => ({ items: state.entries.slice(0, limit) }) }
  return new ConversationDetailService({
    harness: { conversation: async () => opts.missingConversation ? undefined : fauxConv as unknown as Conversation },
    storage: { submission: async () => undefined, submissionByRequest: async () => undefined },
    listUi: () => [],
    store: { rebuildFts: async () => assert.fail('unexpected rebuild') },
    stash: { redact: text => text },
    getConversation: () => state.summary,
    activeRunFirstEntryId: () => undefined,
    ...(opts.useScheduleHost
      ? { scheduleContextUsage: () => { state.scheduleCalls += 1 } }
      : {
          ensureContextUsage: async () => {
            state.ensureCalls += 1
            if (state.refreshGate) await state.refreshGate.promise
            if (state.refreshError) throw state.refreshError
            state.summary = summaryOf(state.summary.id, true)
          },
        }),
  })
}

function makeTurnService(allAsc: FauxEntry[], id = 15, ui: PluginUiContribution[] = []) {
  const reads = { indexed: 0, loaded: 0 }
  const redact = { text: (value: string) => value }
  const scanLog: Array<{ limit: number; after?: number }> = []
  const summary = summaryOf(id, true, { lastEntryId: allAsc.at(-1)?.id ?? 0 })
  const run: { firstEntryId?: number } = {}
  let collectCalls = 0
  const fauxConv = {
    entries: async (query: { minEntryId?: number; maxEntryId?: number; order?: string }, limit: number, cursor?: { after?: number }) => {
      if (query.minEntryId !== undefined && query.maxEntryId !== undefined) {
        reads.loaded++
        const hit = allAsc.find((e) => e.id === query.minEntryId)
        return { items: hit ? [hit] : [] }
      }
      if (query.order === 'ascending' && !cursor) collectCalls++
      else scanLog.push({ limit, after: cursor?.after })
      const ascending = query.order === 'ascending'
      const bounded = allAsc.filter(e => e.id >= (query.minEntryId ?? 1) && e.id <= (query.maxEntryId ?? Infinity))
      const ordered = ascending ? bounded : bounded.reverse()
      const filtered = cursor?.after !== undefined ? ordered.filter((e) => ascending ? e.id > cursor.after! : e.id < cursor.after!) : ordered
      const slice = filtered.slice(0, limit)
      reads.indexed += slice.length
      const last = slice.at(-1)
      return { items: slice, ...(slice.length < filtered.length && last ? { next: { after: last.id, order: ascending ? 'ascending' : 'descending' } } : {}) }
    },
  }
  const service = new ConversationDetailService({
    harness: { conversation: async () => fauxConv as unknown as Conversation },
    storage: { submission: async () => undefined, submissionByRequest: async () => undefined },
    listUi: () => ui,
    store: { rebuildFts: async () => assert.fail('unexpected rebuild') },
    stash: { redact: text => redact.text(text) },
    getConversation: () => summary,
    activeRunFirstEntryId: () => run.firstEntryId,
  })
  return { service, scanLog, summary, reads, redact, run, get collectCalls() { return collectCalls } }
}

test('async decoupling: suspended/failed/scheduled contextUsage and 404 missing conversation', async () => {
  const gate = deferred<void>()
  const s1: HostState = { summary: summaryOf(5, false), entries: [asstE(2, 'answer'), inputE(1, 'q')], refreshGate: gate, scheduleCalls: 0, ensureCalls: 0 }
  const detail1 = await makeService(s1).getConversationDetail(5, { limit: 10 })
  assert.deepEqual([s1.ensureCalls, detail1.contextUsage], [1, undefined])
  assert.deepEqual(detail1.entries.map((e) => e.kind), ['helmx.input', 'pi.assistant'])
  gate.resolve()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual((await makeService(s1).getConversationDetail(5, { limit: 10 })).contextUsage, { tokens: 1234 })

  const s2: HostState = { summary: summaryOf(7, true), entries: [inputE(1, 'q')], scheduleCalls: 0, ensureCalls: 0 }
  const detail2 = await makeService(s2, { useScheduleHost: true }).getConversationDetail(7, { limit: 10 })
  assert.deepEqual([s2.scheduleCalls, s2.ensureCalls, detail2.contextUsage], [1, 0, { tokens: 1234 }])

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const s3: HostState = { summary: summaryOf(5, false), entries: [], refreshError: new HelmxError('runtime_closed', 'closing', 503), scheduleCalls: 0, ensureCalls: 0 }
    assert.equal((await makeService(s3).getConversationDetail(5, { limit: 10 })).id, 5)
    assert.equal(s3.ensureCalls, 1)
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(unhandled.length, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }

  const s4: HostState = { summary: summaryOf(5, false), entries: [], scheduleCalls: 0, ensureCalls: 0 }
  await assertRejectsCode(() => makeService(s4, { missingConversation: true }).getConversationDetail(5, { limit: 10 }), 'not_found')
  assert.equal(s4.ensureCalls, 0)
})

test('Page 1 inline rewind skips pre-scan; rewind cache serves Page 2 & getConversationEntry and invalidates on seq/lastEntryId', async () => {
  const history = makeTurnService([
    inputE(1, 'keep-1'), asstE(2, 's2'), inputE(3, 's3'), asstE(4, 's4'), rewindE(5, 2, 4), asstE(6, 'v2'),
  ], 9)
  const { service, summary } = history
  summary.stateChangeSeq = 3
  const page1 = await service.getConversationDetail(9, { limit: 2 })
  assert.equal(history.collectCalls, 0)
  assert.deepEqual(page1.entries.map((e) => e.id), [5, 6])
  assert.ok(page1.nextCursor !== undefined)

  const page2 = await service.getConversationDetail(9, { limit: 2, cursor: page1.nextCursor })
  assert.deepEqual([history.collectCalls, page2.entries.map((e) => e.id), page2.nextCursor], [1, [1], undefined])

  await assertRejectsCode(() => service.getConversationEntry(9, 3), 'not_found')
  assert.equal((await service.getConversationEntry(9, 6)).id, 6)
  assert.equal(history.collectCalls, 1)

  summary.lastEntryId = 7
  const full = await service.getConversationDetail(9, { limit: 10 })
  assert.deepEqual([history.collectCalls, full.entries.map((e) => e.id), full.nextCursor], [1, [1, 5, 6], undefined])
  await assertRejectsCode(() => service.getConversationEntry(9, 4), 'not_found')
  assert.equal(history.collectCalls, 1)

  summary.stateChangeSeq = 4
  await assertRejectsCode(() => service.getConversationEntry(9, 2), 'not_found')
  assert.equal(history.collectCalls, 2)
})

test('pageVisibleTurns validates mutually exclusive options and bounds', async () => {
  const { service: valSvc } = makeTurnService([inputE(1, 'hi')])
  for (const opts of [{ limit: 10, turns: 1 }, { turns: 0 }, { turns: -1 }, { turns: 1.5 }, { turns: MAX_CONVERSATION_DETAIL_TURNS + 1 }]) {
    await assertRejectsCode(() => valSvc.getConversationDetail(15, opts), 'validation_error', 400)
  }
})

test.each([
  { name: 'coalesced heads, dividers and trailing compaction', first: [4, 5, 7, 8, 9, 10, 11], last: [1, 2, 3], entries: [
    inputE(1, 'q1'), { id: 2, kind: 'pi.user', model: [{ role: 'user', content: 'q1' }] }, asstE(3, 'a1'),
    { id: 4, kind: 'pi.reset', model: [{ role: 'user', content: 'handoff' }] },
    inputE(5, 'q2'), sysE(6), { id: 7, kind: 'pi.user', model: [{ role: 'user', content: 'q2' }] },
    { id: 8, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }] },
    { id: 9, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] }] },
    asstE(10, 'a2'), { id: 11, kind: 'pi.compaction', model: [{ role: 'user', content: 'summary' }] },
  ] },
  { name: 'retained rewind marker', first: [6, 7, 8], last: [1, 2], entries: [
    inputE(1, 't1'), asstE(2, 'a1'), inputE(3, 'old'), asstE(4, 'o1'), asstE(5, 'o2'),
    rewindE(6, 3, 5), inputE(7, 't2'), asstE(8, 'a2'),
  ] },
])('one turn per page with $name', async ({ entries, first, last }) => {
  const { service } = makeTurnService(entries)
  const page = await service.getConversationDetail(15, { turns: 1 })
  assert.deepEqual(page.entries.map(e => e.id), first)
  assert.ok(page.nextCursor)
  const next = await service.getConversationDetail(15, { turns: 1, cursor: page.nextCursor })
  assert.deepEqual([next.entries.map(e => e.id), next.nextCursor], [last, undefined])
})

test('pageVisibleTurns: TURN_SOFT_ENTRY_BUDGET and TURN_HARD_ENTRY_CAP lookahead across hidden/rewind spans', async () => {
  const softEntries: FauxEntry[] = []
  let seq = 1
  const addTurn = (label: string, body: number) => {
    const start = seq
    softEntries.push(inputE(seq++, label))
    for (let i = 0; i < body; i += 1) softEntries.push(asstE(seq++, `${label}-${i}`))
    return start
  }
  addTurn('t1', 29)
  const turn2Start = addTurn('t2', 89)
  addTurn('t3', 129)

  const { service: softSvc } = makeTurnService(softEntries)
  const s1 = await softSvc.getConversationDetail(15, { turns: 10 })
  assert.ok(s1.entries.length === 220 && s1.entries.length >= TURN_SOFT_ENTRY_BUDGET && s1.entries[0]!.id === turn2Start && s1.nextCursor !== undefined)
  const s2 = await softSvc.getConversationDetail(15, { turns: 10, cursor: s1.nextCursor })
  assert.deepEqual([s2.entries.length, s2.entries[0]!.id, s2.nextCursor], [30, 1, undefined])

  const buildHardCase = (withRoot: boolean, sysCount: number, bodyCount: number) => {
    const list: FauxEntry[] = withRoot ? [inputE(1, 'mega prompt', 'root')] : []
    let id = list.length + 1
    for (let i = 0; i < sysCount; i += 1) list.push(sysE(id++))
    const rwFrom = id
    for (let i = 0; i < 15; i += 1) list.push(asstE(id++, `rw-${i}`))
    const rwMarkerId = id++
    list.push(rewindE(rwMarkerId, rwFrom, rwMarkerId - 1))
    for (let i = 0; i < bodyCount; i += 1) list.push(asstE(id++, `step-${i}`))
    return { list, rwMarkerId }
  }

  const svcA = makeTurnService(buildHardCase(false, 12, TURN_HARD_ENTRY_CAP - 1).list)
  const resA = await svcA.service.getConversationDetail(15, { turns: 1 })
  assert.deepEqual([resA.entries.length, resA.nextCursor], [TURN_HARD_ENTRY_CAP, undefined])
  assert.ok(svcA.scanLog.some((c) => c.limit === 20))

  const caseB = buildHardCase(true, 10, TURN_HARD_ENTRY_CAP)
  const svcB = makeTurnService(caseB.list)
  const p1B = await svcB.service.getConversationDetail(15, { turns: 1 })
  assert.ok(p1B.entries.length === TURN_HARD_ENTRY_CAP && p1B.nextCursor !== undefined)
  const p2B = await svcB.service.getConversationDetail(15, { turns: 1, cursor: p1B.nextCursor })
  assert.deepEqual([p2B.entries.map((e) => e.id), p2B.nextCursor], [[1, caseB.rwMarkerId], undefined])
})

test('classifyDescendingEntry & TurnBoundaryTracker state machine', () => {
  const inlineCuts: Array<{ from: number; through: number; marker: number }> = []
  const marker = { id: 10, kind: 'helmx.rewind', data: { fromEntryId: 5, throughEntryId: 8 } }
  assert.equal(classifyDescendingEntry(marker, inlineCuts, false), 'rewind_marker')
  assert.equal(inlineCuts.length, 0)
  assert.equal(classifyDescendingEntry(marker, inlineCuts, true), 'rewind_marker')
  assert.deepEqual(inlineCuts, [{ from: 5, through: 8, marker: 10 }])
  assert.equal(classifyDescendingEntry(marker, [{ from: 5, through: 12, marker: 15 }], false), 'rewind_marker')
  assert.equal(classifyDescendingEntry({ id: 9, kind: 'pi.system' }, inlineCuts, true), 'hidden')
  assert.equal(classifyDescendingEntry({ id: 7, kind: 'pi.assistant' }, inlineCuts, true), 'hidden')
  assert.equal(classifyDescendingEntry({ id: 4, kind: 'helmx.input' }, inlineCuts, true), 'displayable')

  const runs: Array<[number, number, Array<[string, number, ReturnType<TurnBoundaryTracker['consume']>, TurnBoundaryTracker['currentPhase'], number]>]> = [
    [1, 200, [['pi.compaction', 0, 'collect', 'trailing', 0], ['pi.reset', 1, 'collect', 'trailing', 0], ['helmx.input', 2, 'collect', 'head', 1], ['pi.assistant', 3, 'stop_before', 'head', 1]]],
    [2, 200, [['pi.assistant', 0, 'collect', 'body', 0], ['pi.reset', 1, 'collect', 'head', 1], ['pi.user', 2, 'collect', 'head', 1], ['helmx.input', 3, 'collect', 'head', 1], ['pi.compaction', 4, 'collect', 'head', 1], ['pi.tool-result', 5, 'collect', 'body', 1], ['pi.compaction', 6, 'collect', 'head', 2], ['pi.assistant', 7, 'stop_before', 'head', 2]]],
    [10, 5, [['pi.assistant', 10, 'collect', 'body', 0], ['helmx.input', 11, 'collect', 'head', 1], ['pi.user', 12, 'collect', 'head', 1], ['pi.assistant', 13, 'stop_before', 'head', 1]]],
  ]
  for (const [target, soft, steps] of runs) {
    const tracker = new TurnBoundaryTracker(target, soft)
    assert.equal(tracker.currentPhase, 'trailing')
    for (const [kind, count, decision, phase, completed] of steps) {
      assert.deepEqual([tracker.consume(kind, count), tracker.currentPhase, tracker.turnsCompleted], [decision, phase, completed])
    }
  }
})


test('UTF-8 page budgets resume at the last returned entry and leave full entry reads intact', async () => {
  const data = { text: '字'.repeat(20_000) }
  const entries = Array.from({ length: 50 }, (_, index) => ({ id: index + 1, kind: 'plugin.note', data }))
  const { service } = makeTurnService(entries)
  for (const [view, budget] of [['compact', COMPACT_DETAIL_MAX_BYTES], ['full', FULL_DETAIL_MAX_BYTES]] as const) {
    const seen: number[] = []
    let cursor: string | undefined
    do {
      const page = await service.getConversationDetail(15, { view, limit: entries.length, cursor })
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= budget)
      assert.ok(page.entries.length > 0 && page.entries.length < entries.length)
      seen.unshift(...page.entries.map((entry) => entry.id))
      assert.notEqual(page.nextCursor, cursor)
      cursor = page.nextCursor
    } while (cursor !== undefined)
    assert.deepEqual(seen, entries.map((entry) => entry.id))
  }
  assert.deepEqual(await service.getConversationEntry(15, 1), entries[0])
  for (const position of [0, -1, 1.5, '2']) {
    const cursor = service.encodeDetailCursor(15, { after: position, order: 'descending' })
    await assertRejectsCode(() => service.getConversationDetail(15, { cursor }), 'validation_error', 400)
  }
})


test('history windows seek directly around a visible entry and continue in either direction', async () => {
  const { service, scanLog } = makeTurnService(Array.from({ length: 85 }, (_, i) => i === 49 ? { id: i + 1, kind: 'pi.reset' } : asstE(i + 1, 'reply')))
  const page = await service.getConversationDetail(15, { aroundEntryId: 20, limit: 5 })
  assert.deepEqual(page.entries.map((e) => e.id), [18, 19, 20, 21, 22])
  assert.equal(page.latestResetEntryId, 50)
  assert.ok(scanLog.every((call) => call.after === 20))
  const older = await service.getConversationDetail(15, { cursor: page.nextCursor, limit: 2 })
  const newer = await service.getConversationDetail(15, { cursor: page.newerCursor, limit: 2 })
  assert.deepEqual(older.entries.map((e) => e.id), [16, 17])
  assert.deepEqual(newer.entries.map((e) => e.id), [23, 24])
  await assertRejectsCode(() => service.getConversationDetail(15, { aroundEntryId: 86 }), 'not_found', 404)
  const rewound = makeTurnService([inputE(1, 'start'), asstE(2, 'hidden'), rewindE(3, 2, 2)])
  await assertRejectsCode(() => rewound.service.getConversationDetail(15, { aroundEntryId: 2 }), 'not_found', 404)
})

const toolRound = (id: number, name = 'bash', args: unknown = { command: 'large-private-input' }, details?: unknown): FauxEntry[] => [
  { id, kind: 'pi.assistant', model: [{ role: 'assistant', timestamp: id * 10, stopReason: 'toolUse', content: [
    { type: 'text', text: `narration ${id}` }, { type: 'thinking', thinking: 'deep thought', thinkingSignature: 'signature' },
    { type: 'toolCall', name, id: 'call', arguments: args },
  ] }] },
  { id: id + 1, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: name, toolCallId: 'call', timestamp: id * 10 + 5,
    content: 'large-private-result', ...(details ? { details } : {}) }] },
]

test('dialogue seeks a sparse tail, pages both ways and only indexes the delta after new entries', async () => {
  const history: FauxEntry[] = []
  const { service, reads, summary } = makeTurnService(history)
  const latest = () => service.getConversationDetail(15, { view: 'dialogue', turns: 2 })
  assert.deepEqual((await latest()).entries, [])
  for (let i = 1; i < 8001; i += 4) history.push(inputE(i, `question ${i}`), ...toolRound(i + 1), asstE(i + 3, `answer ${i}`))
  summary.lastEntryId = 8000
  const tail = await latest()
  assert.deepEqual(tail.entries.map(e => e.id), [7993, 7994, 7996, 7997, 7998, 8000])
  assert.ok(reads.indexed <= 64 && reads.loaded === 4)
  const cold = reads.indexed
  const older = await service.getConversationDetail(15, { view: 'dialogue', turns: 2, cursor: tail.nextCursor })
  assert.deepEqual(older.entries.map(e => e.id), [7985, 7986, 7988, 7989, 7990, 7992])
  const newer = await service.getConversationDetail(15, { view: 'dialogue', turns: 2, cursor: older.newerCursor })
  assert.deepEqual(newer.entries, tail.entries)
  assert.equal(reads.indexed, cold)
  const outline = await service.getConversationDetail(15, { view: 'outline', turns: 2 })
  assert.deepEqual(outline.outline?.map(row => row.turnIndex), [1999, 2000])
  assert.equal(reads.indexed, 8000)
  const earlier = await service.getConversationDetail(15, { view: 'outline', turns: 2, cursor: outline.nextCursor })
  assert.deepEqual(earlier.outline?.map(row => row.turnIndex), [1997, 1998])
  const lookup = await service.getConversationDetail(15, { view: 'dialogue', turns: 1, aroundEntryId: 3 })
  assert.deepEqual(lookup.entries.map(e => e.id), [1, 2, 4])
  assert.equal(lookup.nextCursor, undefined)
  history.push(inputE(8002, 'new'), asstE(8003, 'final'))
  summary.lastEntryId = 8003
  assert.deepEqual((await latest()).entries.map(e => e.id), [7997, 7998, 8000, 8002, 8003])
  assert.equal(reads.indexed, 8002)
})

test('long tool runs neither displace prose nor transfer tool payloads, process pages preserve pairs and scope', async () => {
  const body = '字'.repeat(24_000)
  const history = [inputE(1, body), ...Array.from({ length: 600 }, (_, i) => toolRound(2 * i + 2)).flat(), asstE(1202, body)]
  const { service, reads } = makeTurnService(history)
  const page = await service.getConversationDetail(15, { view: 'dialogue', turns: 1, aroundEntryId: 451 })
  assert.deepEqual(page.entries.map(e => e.kind), ['helmx.input', 'helmx.process', 'pi.assistant'])
  assert.deepEqual(page.entries[1], { id: 2, readingTurnId: 1, kind: 'helmx.process', data: {
    throughEntryId: 1201, toolCount: 600, thinkingCount: 600, startedAt: 20, endedAt: 12005,
  } })
  assert.equal((page.entries[0]!.data as { text: string }).text, body)
  assert.deepEqual(page.entries[2]!.model, history.at(-1)!.model)
  assert.doesNotMatch(JSON.stringify(page), /large-private|thought|narration/)
  assert.equal(reads.loaded, 2)
  const range = { view: 'process', fromEntryId: 2, throughEntryId: 1201, limit: 3 } as const
  const tail = await service.getConversationDetail(15, range)
  assert.deepEqual(tail.entries.map(e => e.id), [1200, 1201])
  assert.equal(tail.newerCursor, undefined)
  const middle = await service.getConversationDetail(15, { ...range, aroundEntryId: 451 })
  assert.deepEqual(middle.entries.map(e => e.id), [450, 451])
  assert.match(JSON.stringify(middle), /large-private-result/)
  assert.doesNotMatch(JSON.stringify(middle), /signature/)
  for (const [cursor, expected] of [[middle.nextCursor, [448, 449]], [middle.newerCursor, [452, 453]]] as const) {
    const page = await service.getConversationDetail(15, { ...range, cursor })
    assert.deepEqual(page.entries.map(e => e.id), expected)
  }
  assert.equal(reads.indexed, history.length)
  await assertRejectsCode(() => service.getConversationDetail(15, { ...range, aroundEntryId: 1 }), 'validation_error', 400)
  await assertRejectsCode(() => service.getConversationDetail(15, { ...range, cursor: middle.nextCursor, fromEntryId: 900 }), 'validation_error', 400)
})

test('在途详情保留有界的过程尾部，摘要与明细分开，历史可继续翻页', async () => {
  const parallel = toolRound(4)
  const message = parallel[0]!.model![0] as { content: unknown[] }
  message.content.push({ type: 'toolCall', name: 'bash', id: 'peer', arguments: { command: 'peer' } })
  const receipt = parallel[1]!.model![0] as Record<string, unknown>
  parallel.push({ id: 6, kind: 'pi.tool-result', model: [{ ...receipt, toolCallId: 'peer' }] })
  const recentRounds = Array.from({ length: RECENT_PROCESS_ENTRIES / 2 - 1 }, (_, i) => toolRound(7 + 2 * i)).flat()
  const history = [inputE(1, 'go'), ...toolRound(2), ...parallel, ...recentRounds]
  const { service, reads, redact, run, summary } = makeTurnService(history)
  const latest = () => service.getConversationDetail(summary.id, { view: 'dialogue', turns: 1 })
  summary.status = 'working'
  run.firstEntryId = 1
  redact.text = value => value.replaceAll('large-private', '[redacted]')
  const detail = await latest()
  assert.deepEqual(detail.entries.slice(0, 2).map(entry => entry.kind), ['helmx.input', 'helmx.process'])
  assert.deepEqual(detail.entries[1]!.data, { throughEntryId: 3, toolCount: 1, thinkingCount: 1, startedAt: 20, endedAt: 25 })
  assert.deepEqual(detail.entries.slice(2).map(entry => entry.id), [4, 5, 6, ...recentRounds.map(entry => entry.id)])
  assert.ok(detail.entries.slice(2).every(entry => entry.readingTurnId === 1 && !entry.process))
  assert.doesNotMatch(JSON.stringify(detail), /large-private|thinkingSignature/)
  assert.equal(reads.loaded, recentRounds.length + parallel.length + 1)
  const process = await service.getConversationDetail(summary.id, { view: 'process', fromEntryId: 2, throughEntryId: 3 })
  assert.deepEqual(process.entries.map(entry => entry.id), [2, 3])

  summary.quiet = true
  assert.deepEqual((await latest()).entries.map(entry => entry.kind), ['helmx.input', 'helmx.process'])
  delete summary.quiet
  // A new run whose first record has yet to reach the reading index must not unroll the last turn.
  run.firstEntryId = history.at(-1)!.id + 1
  assert.deepEqual((await latest()).entries.map(entry => entry.kind), ['helmx.input', 'helmx.process'])
  run.firstEntryId = undefined
  summary.status = 'done'
  history.push(asstE(summary.lastEntryId! + 1, 'finished'))
  summary.lastEntryId = history.at(-1)!.id
  const settled = await latest()
  assert.deepEqual(settled.entries.map(entry => entry.kind), ['helmx.input', 'helmx.process', 'pi.assistant'])
  assert.equal((settled.entries[1]!.data as { toolCount: number }).toolCount, 8)
})

test('在途详情在字节预算耗尽时把整组调用和回执留在摘要里', async () => {
  const rounds = Array.from({ length: 8 }, (_, i) => toolRound(2 + 2 * i))
  for (const [, result] of rounds) {
    const receipt = result!.model![0] as Record<string, unknown>
    receipt.content = JSON.stringify({ value: 'x'.repeat(52_000) })
  }
  const { service, run, summary } = makeTurnService([inputE(1, 'go'), ...rounds.flat()])
  summary.status = 'working'
  run.firstEntryId = 1
  const detail = await service.getConversationDetail(summary.id, { view: 'dialogue', turns: 1 })
  const [, range, ...recent] = detail.entries
  assert.equal(range?.kind, 'helmx.process')
  assert.ok(recent.length > 0 && recent.length < RECENT_PROCESS_ENTRIES)
  assert.equal(recent.length % 2, 0)
  assert.ok(recent.every((entry, i) => entry.kind === (i % 2 === 0 ? 'pi.assistant' : 'pi.tool-result')))
  assert.equal((range!.data as { throughEntryId: number }).throughEntryId + 1, recent[0]!.id)
  assert.equal((range!.data as { toolCount: number }).toolCount + recent.length / 2, rounds.length)
})

test('outline searches redacted narration and full replies, skipping quiet and hidden records while retaining reset and failure', async () => {
  const report = { id: 5, kind: 'helmx.input', data: { origin: 'agent', text: 'handoff', meta: { renderer: 'test:report' } } }
  const history = [inputE(1, 'first'), ...toolRound(2), asstE(4, 'initial reply'), report, { id: 6, kind: 'pi.compaction' },
    asstE(7, '第一句。第二句\n## Internal SECRET'), { id: 8, kind: 'pi.reset' }, inputE(9, 'second'),
    { id: 10, kind: 'helmx.turn_failure', data: { reason: 'interrupted' } }, sysE(11), inputE(12, 'hidden'), rewindE(13, 12, 12),
    { id: 14, kind: 'helmx.input', data: { text: 'scheduled', origin: 'trigger' } },
    { id: 15, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'SECRET' }, { type: 'text', text: 'Done! Next.' }] }] },
  ]
  const { service, redact } = makeTurnService(history)
  const outline = await service.getConversationDetail(15, { view: 'outline' })
  assert.deepEqual(outline.entries, [])
  assert.deepEqual(outline.outline?.map(row => [row.entryId, row.answerEntryId, row.answer, row.hasChildren, row.origin]), [
    [1, 7, '第一句。', true, 'human'], [9, undefined, undefined, true, 'human'], [14, 15, 'Done!', true, 'trigger'],
  ])
  redact.text = text => text.replaceAll('SECRET', '[redacted]')
  for (const q of ['SECRET', 'hidden', 'large-private-result']) assert.deepEqual((await service.getConversationDetail(15, { view: 'outline', q })).outline, [])
  for (const [q, expected] of [['narration', 2], ['第二句', 7], ['handoff', 5]] as const) {
    const match = await service.getConversationDetail(15, { view: 'outline', q })
    assert.deepEqual(match.outline?.map(row => row.matchEntryId), [expected])
  }
  const around = await service.getConversationDetail(15, { view: 'dialogue', aroundEntryId: 3, turns: 1 })
  assert.equal(around.latestResetEntryId, 8)
  assert.deepEqual(around.entries.map(row => row.id), [1, 2, 4, 5, 6, 7])
  assert.doesNotMatch(JSON.stringify(around), /SECRET/)
  const mixed = await service.getConversationDetail(15, { view: 'dialogue', turns: 1 })
  assert.deepEqual(mixed.entries.at(-1)?.process, { throughEntryId: 15, toolCount: 0, thinkingCount: 1 })
  const trace = await service.getConversationDetail(15, { view: 'process', fromEntryId: 15, throughEntryId: 15 })
  assert.match(JSON.stringify(trace), /redacted/)
  for (const id of [11, 12]) {
    await assertRejectsCode(() => service.getConversationDetail(15, { view: 'outline', aroundEntryId: id }), 'not_found')
    await assertRejectsCode(() => service.getConversationDetail(15, { view: 'process', fromEntryId: id, throughEntryId: 15 }), 'not_found')
  }
})

test('dialogue uses active declarations, retains action routing and file stats, drops hidden and unpromoted inputs', async () => {
  const ui = [
    { toolNames: ['choose'], actionId: 'choose', line: [{ source: 'meta', outcome: 'decision' }] },
    { toolNames: ['publish'], actionId: 'publish', placement: 'after-answer' },
    { toolNames: ['record'], placement: 'record' },
  ].map(spec => ({ surface: 'tool.view', pluginId: 'test:demo', spec }))
  const history = [inputE(1, 'edit'), ...toolRound(2, 'edit', { path: 'file', newText: 'private change' }, {
    path: 'file', nodeId: 'node', replaced: true, diff: { addedLines: 2, removedLines: 1, rows: [{ text: 'private change' }] },
  }), ...toolRound(4, 'run_action', { actionId: 'test:demo.choose' }, { decision: 'chosen' }),
  ...toolRound(6, 'choose', { input: 'private unpromoted' }), ...toolRound(8, 'mcp__helmx__publish', { title: 'publish me' }),
  ...toolRound(10, 'record', { label: 'recorded' }), asstE(12, 'result')]
  const { service } = makeTurnService(history, 15, ui)
  const visible = async () => (await service.getConversationDetail(15, { view: 'dialogue' })).entries
  const entries = await visible()
  assert.deepEqual(entries.map(entry => entry.id), [1, 2, 3, 4, 5, 8, 9, 10, 11, 12])
  assert.equal(entries[1]!.process?.throughEntryId, 11)
  assert.equal(entries[1]!.process?.toolCount, 2)
  const json = JSON.stringify(entries)
  for (const text of ['test:demo.choose', 'chosen', 'publish me', 'recorded', 'addedLines']) assert.ok(json.includes(text))
  assert.doesNotMatch(json, /private change|private unpromoted|deep thought|narration/)
  ui.length = 0
  assert.deepEqual((await visible()).map(entry => entry.id), [1, 2, 3, 12])
})

test('dialogue keeps routable document receipts and loads original edits by result entry even when call IDs repeat', async () => {
  const pluginId = 'example:docs'
  const reference = { provider: pluginId, kind: 'doc', id: 'd1', label: 'One', target: 'screen:example:docs/library' }
  const document = { reference, path: 'one.md' }
  const create = { ...document, openInWorkbench: true }
  const stats = { addedLines: 1, removedLines: 0, firstChangedLine: 3, lineNumbersKnown: true }
  const edit = { ...document, replaced: true, hints: ['private hint'], diff: {
    ...stats, truncated: false, rows: [{ kind: 'add', newLine: 3, text: 'private row' }],
  } }
  const ui = ['create', 'edit'].map(change => ({ pluginId, surface: 'tool.view', spec: {
    id: change, actionId: change, toolNames: [`doc_${change}`], change,
  } }))
  const input = { path: 'private argument', text: 'private body'.repeat(1000) }
  const rounds = [
    { id: 2, name: 'run_action', actionId: `${pluginId}.create`, meta: create },
    { id: 4, name: 'mcp__helmx__helmx_action', actionId: `${pluginId}.edit`, meta: edit },
    { id: 6, name: 'doc_create', meta: create },
    { id: 8, name: 'mcp__helmx__doc_edit', meta: edit },
    { id: 10, name: 'helmx_action', actionId: `${pluginId}.edit`, meta: edit },
  ]
  const history = [inputE(1, 'update'), ...rounds.flatMap(({ id, name, actionId, meta }) =>
    toolRound(id, name, actionId ? { actionId, input } : input, meta)), asstE(12, 'done')]
  history[4]!.data = { diagnostics: [{ severity: 'warning', message: 'private diagnostic' }] }
  const { service } = makeTurnService(history, 15, ui)
  const { entries } = await service.getConversationDetail(15, { view: 'dialogue' })
  assert.deepEqual(entries.map(e => e.id), history.map(e => e.id))
  assert.equal(entries[1]!.process?.toolCount, 5)
  assert.equal(entries[1]!.process?.throughEntryId, 11)
  assert.doesNotMatch(JSON.stringify(entries), /private|narration|deep thought/)
  for (const { id, name, actionId, meta } of rounds) {
    const call = entries[id - 1]!, result = entries[id]!
    assert.deepEqual(call.data, { truncated: true })
    assert.deepEqual((call.model![0] as { content: unknown[] }).content, [{
      type: 'toolCall', name, id: 'call', arguments: { _truncated: true, ...(actionId && { actionId }) },
    }])
    assert.deepEqual(result.model, [{ role: 'toolResult', toolName: name, toolCallId: 'call', timestamp: id * 10 + 5,
      truncated: true, content: '', details: meta === create ? { ...document, openInWorkbench: false }
        : { ...document, replaced: true, diff: { ...stats, truncated: true, rows: [] } },
    }])
    assert.deepEqual(await service.getConversationEntry(15, result.id), history[id])
  }
  const process = await service.getConversationDetail(15, { view: 'process', fromEntryId: 2, throughEntryId: 11 })
  assert.deepEqual(process.entries.filter(e => e.kind === 'pi.tool-result'), history.filter(e => e.kind === 'pi.tool-result'))
  assert.match(JSON.stringify(process.entries[0]), /private body/)
})

test('dialogue attributes changes only to successful calls with a matching active view and provider', async () => {
  const pluginId = 'example:docs'
  const spec = { id: 'new', actionId: 'new', toolNames: ['add_doc'], placement: 'step', change: 'create' }
  const ui = [{ surface: 'tool.view', pluginId, spec }]
  const reference = { provider: pluginId, kind: 'doc', id: 'one', label: 'One' }
  const create = { reference, path: 'one.md', openInWorkbench: false }
  const args = { actionId: `${pluginId}.new` }
  const failure = toolRound(2, 'add_doc', {}, create)
  Object.assign(failure[1]!.model![0]!, { isError: true })
  const history = [inputE(1, 'create'), ...failure,
    ...toolRound(4, 'add_doc', {}, { ...create, reference: { ...reference, provider: 'another' } }),
    ...toolRound(6, 'run_action', { ...args, describe: true }, create),
    ...toolRound(8, 'run_action', { ...args, discover: true }, create),
    ...toolRound(10, 'run_action', args, { ...create, openInWorkbench: 'yes' }),
    ...toolRound(12, 'run_action', args, create), asstE(14, 'done')]
  const { service, reads } = makeTurnService(history, 15, ui)
  const ids = async () => (await service.getConversationDetail(15, { view: 'dialogue' })).entries.map(e => e.id)
  assert.deepEqual(await ids(), [1, 2, 12, 13, 14])
  ui.length = 0
  const before = reads.loaded
  assert.deepEqual(await ids(), [1, 2, 14])
  assert.equal(reads.loaded - before, 2)
})

test('byte limits keep the requested process anchor and stop dialogue at complete turn boundaries', async () => {
  const large = 'x'.repeat(60_000)
  const history = [inputE(1, 'one'), asstE(2, large.repeat(18)), inputE(3, 'two'), toolRound(4)[0]!,
    ...Array.from({ length: 45 }, (_, i) => ({ id: 5 + i, kind: 'pi.tool-result', model: [{
      role: 'toolResult', toolName: 'bash', toolCallId: `batch-${i}`, content: JSON.stringify({ value: large }),
    }] })), asstE(50, large.repeat(18))]
  const { service } = makeTurnService(history)
  const tail = await service.getConversationDetail(15, { view: 'dialogue', turns: 2 })
  assert.deepEqual(tail.entries.map(row => row.id), [3, 4, 50])
  const older = await service.getConversationDetail(15, { view: 'dialogue', turns: 2, cursor: tail.nextCursor })
  assert.deepEqual(older.entries.map(row => row.id), [1, 2])
  const range = { view: 'process', fromEntryId: 4, throughEntryId: 49, limit: 50 } as const
  const around = await service.getConversationDetail(15, { ...range, aroundEntryId: 47 })
  assert.ok(around.entries.some(entry => entry.id === 47))
  assert.ok(Buffer.byteLength(JSON.stringify(around)) <= FULL_DETAIL_MAX_BYTES)
  const seen: number[] = []
  let cursor: string | undefined
  do {
    const page = await service.getConversationDetail(15, { ...range, cursor })
    assert.ok(page.entries.length && Buffer.byteLength(JSON.stringify(page)) <= FULL_DETAIL_MAX_BYTES)
    seen.unshift(...page.entries.map(entry => entry.id))
    cursor = page.nextCursor
  } while (cursor)
  assert.deepEqual(seen, history.slice(3, -1).map(row => row.id))
})

test('an oversized visible turn has bidirectional cursors and never blocks older questions', async () => {
  const history = [inputE(1, 'first'), asstE(2, 'earlier'), inputE(3, 'big'),
    ...Array.from({ length: 50 }, (_, i) => asstE(4 + i, 'a'.repeat(50_000))), inputE(54, 'latest'), asstE(55, 'ok')]
  const { service } = makeTurnService(history)
  const read = (cursor?: string, aroundEntryId?: number) => service.getConversationDetail(15, { view: 'dialogue', turns: 1, cursor, aroundEntryId })
  const tail = await read()
  const last = await read(tail.nextCursor)
  const first = await read(last.nextCursor)
  assert.deepEqual([...first.entries, ...last.entries].map(row => row.id), history.slice(2, -2).map(row => row.id))
  assert.equal((await read(first.nextCursor)).entries[0]?.id, 1)
  assert.deepEqual((await read(first.newerCursor)).entries, last.entries)
  assert.deepEqual((await read(last.newerCursor)).entries, tail.entries)
  for (const id of [3, 53]) {
    const around = await read(undefined, id)
    assert.ok(around.entries.some(e => e.id === id) && Buffer.byteLength(JSON.stringify(around)) < FULL_DETAIL_MAX_BYTES)
  }
})

test('a parallel batch larger than one page can be opened at its last receipt', async () => {
  const { service } = makeTurnService([inputE(1, 'group'), toolRound(2)[0]!,
    ...Array.from({ length: 500 }, (_, i) => ({ id: i + 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', content: 'ok' }] }))])
  const range = { view: 'process', fromEntryId: 2, throughEntryId: 502 } as const
  const anchored = await service.getConversationDetail(15, { ...range, aroundEntryId: 502 })
  assert.equal(anchored.entries.at(-1)?.id, 502)
  assert.ok(anchored.entries.length <= 500 && anchored.nextCursor)
})

test('the most recently read index survives its own weight and is evicted on the next conversation', async () => {
  const cache = new ReadingCache(), tools = new ReadingTools([])
  const original = await cache.read(1, tools, async index => {
    index.rows = Array(128_000).fill({ id: 1, kind: 'pi.assistant' })
    return index
  })
  assert.ok(await cache.read(1, tools, async index => index === original))
  await cache.read(2, tools, async index => { index.rows.push({ id: 2, kind: 'helmx.input' }) })
  assert.ok(await cache.read(1, tools, async index => index !== original))
})

test('outline search uses batches and yields while scanning long histories', async () => {
  const { service, reads } = makeTurnService(Array.from({ length: 1500 }, (_, i) => [inputE(i * 2 + 1, 'question'), asstE(i * 2 + 2, 'reply')]).flat())
  await service.getConversationDetail(15, { view: 'outline', turns: 1 })
  const loaded = reads.loaded
  let yielded = false
  setImmediate(() => { yielded = true })
  const search = await service.getConversationDetail(15, { view: 'outline', q: 'absent' })
  assert.deepEqual(search.outline, [])
  assert.ok(yielded && reads.loaded === loaded && reads.indexed <= 6000)
})

test('a concurrent rewind invalidates a page being materialized and the next read rebuilds visibility', async () => {
  const history = [inputE(1, 'original'), asstE(2, 'old answer')]
  const { service, summary, redact } = makeTurnService(history)
  redact.text = text => {
    if (text === 'old answer' && summary.lastEntryId === 2) {
      history.push(inputE(3, 'new question'), rewindE(4, 1, 2), asstE(5, 'replacement'))
      summary.lastEntryId = 5
    }
    return text
  }
  await assertRejectsCode(() => service.getConversationDetail(15, { view: 'dialogue' }), 'conversation_history_changed', 409)
  const updated = await service.getConversationDetail(15, { view: 'outline' })
  assert.deepEqual(updated.outline?.map(row => [row.entryId, row.answerEntryId]), [[3, 5]])
})

test('公开的静默结果以答复本身分轮，前后翻页、增量、重试和大纲检索一致', async () => {
  const review = (id: number): FauxEntry => ({ id, kind: 'helmx.input', data: { id: `r${id}`, origin: 'agent', quiet: true, text: '内部回报', whenBusy: 'reject' } })
  const reply = (id: number, text: string, timestamp: number, durationMs: number, extra = {}): FauxEntry => ({
    id, kind: 'pi.assistant', model: [{ role: 'assistant', provider: 'demo', model: 'same', timestamp, durationMs, stopReason: 'stop', content: [{ type: 'text', text }], ...extra }],
  })
  const history = [inputE(305706, '独立会话修复吧'), reply(305711, '检查', 1798389904639, 100, { stopReason: 'toolUse' }),
    reply(305741, '已交给独立会话修复。', 1798389933565, 10948)]
  const { service, summary } = makeTurnService(history)
  const read = (aroundEntryId?: number, cursor?: string) => service.getConversationDetail(15, { view: 'dialogue', turns: 1, aroundEntryId, cursor })
  const first = (await read()).entries
  history.push(review(305818), reply(305820, '内部核查', 1798390001500, 100, { stopReason: 'toolUse', helmxQuiet: true }),
    { id: 305821, kind: 'pi.tool-result', model: [{ role: 'toolResult', content: '内部证据' }] },
    { id: 305822, kind: 'pi.compaction' }, reply(306008, '中断片段', 1798390103145, 0, { stopReason: 'aborted' }))
  summary.lastEntryId = 306008
  assert.deepEqual((await read()).entries, first)
  history.push(reply(306023, '另一项工作已完成。', 1798390117176, 13631))
  summary.lastEntryId = 306023
  const page = await read()
  assert.deepEqual(page.entries.map(e => [e.id, e.readingTurnId]), [[306023, 306023]])
  assert.ok(page.entries[0]?.replySource?.label)
  const older = await read(undefined, page.nextCursor)
  assert.deepEqual(older.entries, first)
  assert.deepEqual((await read(305706)).entries, first)
  assert.deepEqual((await read(undefined, older.newerCursor)).entries, page.entries)
  const outline = async (q?: string) => (await service.getConversationDetail(15, { view: 'outline', q })).outline
  assert.deepEqual((await outline())?.map(row => [row.entryId, row.answerEntryId, row.origin]), [[305706, 305741, 'human'], [306023, 306023, 'agent']])
  for (const q of ['内部', '中断片段']) assert.deepEqual(await outline(q), [])
  await assertRejectsCode(() => service.getConversationDetail(15, { view: 'process', fromEntryId: 305820, throughEntryId: 306008 }), 'not_found')
  for (const q of ['另一项', page.entries[0].replySource.label]) assert.deepEqual((await outline(q))?.map(row => row.matchEntryId), [306023])
  const cold = makeTurnService(history.filter(e => e.id !== 306008)).service
  assert.deepEqual((await cold.getConversationDetail(15, { view: 'dialogue', turns: 1 })).entries, page.entries)
  assert.deepEqual((await cold.getConversationEntry(15, 306023)).replySource, page.entries[0].replySource)
})

test('静默空回合不占位置，连续公开结果各自定位，普通后台消息仍随原问题展示', async () => {
  const hidden = (id: number) => ({ id, kind: 'helmx.input', data: { id: `r${id}`, origin: 'agent', quiet: true, text: '内部指令' } })
  const privateAnswer = (id: number) => ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', content: '静默回复', helmxQuiet: true, stopReason: 'stop' }] })
  const history: FauxEntry[] = [hidden(1), privateAnswer(2)]
  const { service, summary } = makeTurnService(history)
  const read = (cursor?: string) => service.getConversationDetail(15, { view: 'dialogue', turns: 1, cursor })
  assert.deepEqual((await read()).entries, [])
  assert.deepEqual((await service.getConversationDetail(15, { view: 'outline' })).outline, [])
  const ids = []
  for (let i = 3; i < 300; i += 4) {
    history.push(hidden(i), asstE(i + 1, `公开答复 ${i}`), hidden(i + 2), privateAnswer(i + 3))
    ids.push(i + 1)
  }
  summary.lastEntryId = history.at(-1)!.id
  const cold = makeTurnService(history).service
  let cursor: string | undefined
  for (const id of ids.toReversed()) {
    const page = await cold.getConversationDetail(15, { view: 'dialogue', turns: 1, cursor })
    assert.deepEqual(page.entries.map(e => [e.id, e.readingTurnId]), [[id, id]])
    cursor = page.nextCursor
  }
  assert.equal(cursor, undefined)
  const outline = (await service.getConversationDetail(15, { view: 'outline', turns: 50 })).outline!
  assert.deepEqual(outline.map(e => e.answerEntryId), ids.slice(-50))
  assert.equal(outline.at(-1)?.turnIndex, ids.length)
  const latest = await read()
  const [last] = latest.entries
  for (const view of ['compact', 'full'] as const) {
    const [hit] = (await cold.getConversationDetail(15, { view, limit: 1, aroundEntryId: last!.id })).entries
    assert.equal(hit?.readingTurnId, last?.id)
    assert.deepEqual(hit?.replySource, last?.replySource)
  }
  history.push(inputE(401, '下一问'), asstE(402, '第一段'), { id: 403, kind: 'helmx.input', data: { origin: 'agent', text: '后台进展', meta: { renderer: 'test:progress' } } }, asstE(404, '第二段'))
  summary.lastEntryId = 404
  assert.deepEqual((await read()).entries.map(e => e.readingTurnId), [401, 401, 401, 401])
})
