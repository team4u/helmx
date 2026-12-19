/**
 * ConversationDetailService async decoupling, rewind cache, turn-based pagination,
 * descending entry classification, and TurnBoundaryTracker state machine unit tests.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError, MAX_CONVERSATION_DETAIL_TURNS, type ConversationSummary } from '@helmx/protocol'
import { COMPACT_DETAIL_MAX_BYTES, FULL_DETAIL_MAX_BYTES, ConversationDetailService } from '../src/runtime/conversation-detail.js'
import { classifyDescendingEntry, TURN_HARD_ENTRY_CAP, TURN_SOFT_ENTRY_BUDGET, TurnBoundaryTracker } from '../src/runtime/conversation-pagination.js'
import { assertRejectsCode, deferred, makeConversationSummary } from './helpers.js'

type FauxEntry = { id: number; kind: string; model?: unknown[]; data?: unknown }
const inputE = (id: number, text: string, inputId = `i${id}`): FauxEntry => ({ id, kind: 'helmx.input', data: { id: inputId, text } })
const asstE = (id: number, text: string): FauxEntry => ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text }] }] })
const sysE = (id: number): FauxEntry => ({ id, kind: 'pi.system', model: [{ role: 'system', content: '' }] })
const rewindE = (id: number, fromEntryId: number, throughEntryId: number): FauxEntry => ({ id, kind: 'helmx.rewind', data: { fromEntryId, throughEntryId } })
const summaryOf = (id: number, withUsage: boolean, extra: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversationSummary({ id, model: 'faux/model', lastEntryId: 2, ...(withUsage ? { contextUsage: { tokens: 1234 } as never } : {}), ...extra })

interface HostState {
  summary: ConversationSummary
  entries: FauxEntry[]
  refreshGate?: ReturnType<typeof deferred<void>>
  refreshError?: Error
  scheduleCalls: number
  ensureCalls: number
}

function makeService(state: HostState, opts: { useScheduleHost?: boolean; missingConversation?: boolean } = {}) {
  const fauxConv = { entries: async (_o: unknown, limit: number) => ({ items: state.entries.slice(0, limit) as never }) }
  return new ConversationDetailService({
    harness: { conversation: async () => (opts.missingConversation ? undefined : fauxConv) } as never,
    store: {} as never,
    stash: { redact: (text: string) => text } as never,
    getConversation: () => state.summary,
    collectHistoryBoundaries: async () => ({ cuts: [] }),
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

function makeTurnService(allAsc: FauxEntry[], id = 15) {
  const allDesc = [...allAsc].sort((a, b) => b.id - a.id)
  const scanLog: Array<{ limit: number; after?: number }> = []
  const summary = summaryOf(id, true, { lastEntryId: allDesc[0]?.id ?? 0 })
  const fauxConv = {
    entries: async (query: { minEntryId?: number; maxEntryId?: number; order?: string }, limit: number, cursor?: { after?: number }) => {
      if (query.minEntryId !== undefined && query.maxEntryId !== undefined) {
        const hit = allDesc.find((e) => e.id === query.minEntryId)
        return { items: hit ? [hit] : [] }
      }
      scanLog.push({ limit, ...(cursor?.after !== undefined ? { after: cursor.after } : {}) })
      const ascending = query.order === 'ascending'
      const ordered = ascending ? allAsc : allDesc
      const filtered = cursor?.after !== undefined ? ordered.filter((e) => ascending ? e.id > cursor.after! : e.id < cursor.after!) : ordered
      const slice = filtered.slice(0, limit)
      const last = slice.at(-1)
      return { items: slice, ...(slice.length < filtered.length && last ? { next: { after: last.id, order: ascending ? 'ascending' : 'descending' } } : {}) }
    },
  }
  const service = new ConversationDetailService({
    harness: { conversation: async () => fauxConv } as never,
    store: {} as never,
    stash: { redact: (text: string) => text } as never,
    getConversation: () => summary,
    collectHistoryBoundaries: async () => ({ latestResetEntryId: allAsc.findLast((e) => e.kind === 'pi.reset')?.id, cuts:
      allAsc.filter((e) => e.kind === 'helmx.rewind').map((e) => {
        const d = e.data as { fromEntryId: number; throughEntryId: number }
        return { from: d.fromEntryId, through: d.throughEntryId, marker: e.id }
      }),
    }),
  })
  return { service, scanLog }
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
  const allDesc: FauxEntry[] = [asstE(6, 'v2'), rewindE(5, 2, 4), asstE(4, 's4'), inputE(3, 's3'), asstE(2, 's2'), inputE(1, 'keep-1')]
  let summary = summaryOf(9, true, { stateChangeSeq: 3, lastEntryId: 6 })
  let collectCalls = 0
  const fauxConv = {
    entries: async (opts: { minEntryId?: number; maxEntryId?: number }, limit: number, cursor?: { after?: number }) => {
      if (opts.minEntryId !== undefined && opts.maxEntryId !== undefined) {
        const hit = allDesc.find((e) => e.id === opts.minEntryId)
        return { items: hit ? [hit] : [] }
      }
      const filtered = cursor?.after === undefined ? allDesc : allDesc.filter((entry) => entry.id < cursor.after!)
      const slice = filtered.slice(0, limit)
      return { items: slice, ...(slice.length < filtered.length ? { next: { after: slice.at(-1)!.id, order: 'descending' } } : {}) }
    },
  }
  const service = new ConversationDetailService({
    harness: { conversation: async () => fauxConv } as never,
    store: {} as never,
    stash: { redact: (text: string) => text } as never,
    getConversation: () => summary,
    collectHistoryBoundaries: async () => { collectCalls += 1; return { cuts: [{ from: 2, through: 4, marker: 5 }] } },
  })

  const page1 = await service.getConversationDetail(9, { limit: 2 })
  assert.equal(collectCalls, 0)
  assert.deepEqual(page1.entries.map((e) => e.id), [5, 6])
  assert.ok(page1.nextCursor !== undefined)

  const page2 = await service.getConversationDetail(9, { limit: 2, cursor: page1.nextCursor })
  assert.deepEqual([collectCalls, page2.entries.map((e) => e.id), page2.nextCursor], [1, [1], undefined])

  await assertRejectsCode(() => service.getConversationEntry(9, 3), 'not_found')
  assert.equal((await service.getConversationEntry(9, 6)).id, 6)
  assert.equal(collectCalls, 1)

  summary = { ...summary, lastEntryId: 7 }
  const full = await service.getConversationDetail(9, { limit: 10 })
  assert.deepEqual([collectCalls, full.entries.map((e) => e.id), full.nextCursor], [1, [1, 5, 6], undefined])
  await assertRejectsCode(() => service.getConversationEntry(9, 4), 'not_found')
  assert.equal(collectCalls, 1)

  summary = { ...summary, stateChangeSeq: 4 }
  await assertRejectsCode(() => service.getConversationEntry(9, 2), 'not_found')
  assert.equal(collectCalls, 2)
})

test('pageVisibleTurns: validates options, coalesces heads/dividers/trailing compaction, and preserves rewind markers', async () => {
  const { service: valSvc } = makeTurnService([inputE(1, 'hi')])
  for (const opts of [{ limit: 10, turns: 1 }, { turns: 0 }, { turns: -1 }, { turns: 1.5 }, { turns: MAX_CONVERSATION_DETAIL_TURNS + 1 }]) {
    await assertRejectsCode(() => valSvc.getConversationDetail(15, opts), 'validation_error', 400)
  }

  const { service: divSvc } = makeTurnService([
    inputE(1, 'q1'), { id: 2, kind: 'pi.user', model: [{ role: 'user', content: 'q1' }] }, asstE(3, 'a1'),
    { id: 4, kind: 'pi.reset', model: [{ role: 'user', content: 'handoff' }] },
    inputE(5, 'q2'), sysE(6), { id: 7, kind: 'pi.user', model: [{ role: 'user', content: 'q2' }] },
    { id: 8, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }] },
    { id: 9, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] }] },
    asstE(10, 'a2'), { id: 11, kind: 'pi.compaction', model: [{ role: 'user', content: 'summary' }] },
  ])
  const p1 = await divSvc.getConversationDetail(15, { turns: 1 })
  assert.deepEqual(p1.entries.map((e) => e.id), [4, 5, 7, 8, 9, 10, 11])
  const p2 = await divSvc.getConversationDetail(15, { turns: 1, cursor: p1.nextCursor })
  assert.deepEqual([p2.entries.map((e) => e.id), p2.nextCursor], [[1, 2, 3], undefined])

  const { service: rwSvc } = makeTurnService([
    inputE(1, 't1'), asstE(2, 'a1'), inputE(3, 'old'), asstE(4, 'o1'), asstE(5, 'o2'),
    rewindE(6, 3, 5), inputE(7, 't2'), asstE(8, 'a2'),
  ])
  const rw1 = await rwSvc.getConversationDetail(15, { turns: 1 })
  assert.deepEqual(rw1.entries.map((e) => e.id), [6, 7, 8])
  const rw2 = await rwSvc.getConversationDetail(15, { turns: 1, cursor: rw1.nextCursor })
  assert.deepEqual([rw2.entries.map((e) => e.id), rw2.nextCursor], [[1, 2], undefined])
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

  const runs: Array<[number, number, Array<[string, number, string, string, number]>]> = [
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
