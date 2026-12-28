/**
 * Bounded conversation entry window at store and timeline level: un-trimmable heads rebase
 * through a latest-page reload triggered by the cache-retention controller, deep paging keeps
 * exact `nextCursor` values across head trims, entry links seek directly across window bounds, and the timeline offers both forward navigation and "Jump to latest".
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { act, createElement as e } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { jsonOk, withFetchJson, withFetchStub, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { actClick, flushMacrotask, mountDomRoot, resetHappyDom, type MountedDomRoot } from './helpers/dom-harness.js'
import { publishedReplyEntries, assistantEntry, toolCall, toolRes } from './helpers/timeline-entries.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { presentAssistantTurn, summarizeProcess } from '../src/conversation/turn-presentation.js'
import { makeAssistantEntry, makeConversation, makeUserEntry } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore, stubStoreActions } from './helpers/store.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { ENTRY_WINDOW_MAX_ENTRIES, readEntryWindow, type EntryWindowState, type WindowedConversationDetail } from '../src/conversation/entry-window-model.js'
import { applyConversationEntry, applyEventFrame, emptyLiveState, mergeConversationDetail, type LiveState } from '../src/lib/live-state.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'


const conv = (id = 1, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: '条目窗口会话', cwd: '/tmp', model: 'faux/model', createdAt: 1, updatedAt: 1, stateChangeSeq: 1, ...overrides })
const turns = (from: number, count: number): ConversationEntry[] => {
  const out: ConversationEntry[] = []
  for (let t = 0; t < count; t += 1) {
    const u = from + t * 2
    out.push(makeUserEntry(`q${u}`, { id: u, createdAt: u }))
    out.push(makeAssistantEntry(`a${u + 1}`, { id: u + 1, createdAt: u + 1 }))
  }
  return out
}
const cursorOf = (call: RecordedFetchCall): string | null => new URLSearchParams(call.search).get('cursor')
const detailPath = 'GET /api/conversations/1'
const detailOf = (store: HelmxExternalStore, id = 1) => store.getLiveState().conversationDetails[id]!
const appendLive = (store: HelmxExternalStore, id: number): void =>
  store.updateLive((s: LiveState) => applyConversationEntry(s, 1, { id: id, kind: 'pi.assistant' }))

describe('conversation-entry-window', () => {
  let mounted: MountedDomRoot | undefined
  afterEach(() => { mounted?.unmount(); mounted = undefined; resetHappyDom() })

  test('a long native run releases sealed steps before it settles and preserves decisions and the question', () => {
    const q = makeUserEntry('keep this', { id: 1 })
    let state = mergeConversationDetail(emptyLiveState(), { ...conv(), entries: [q] })
    for (let i = 1; i <= 10_000; i++) {
      const name = i === 101 ? 'ask_user' : 'read'
      const id = `call${i}`
      state = applyConversationEntry(state, 1, { id: 2 * i, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse',
        content: [{ type: 'thinking', thinking: `thought ${i}` }, { type: 'toolCall', name, id, arguments: {} }] }] })
      state = applyConversationEntry(state, 1, { id: 2 * i + 1, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: name, toolCallId: id, content: `result ${i}` }] })
    }
    const history = state.conversationDetails[1]!
    assert.ok(history.entries.length < 85 && !readEntryWindow(history).overflow)
    assert.ok(history.entries[0] === q && history.entries.some(entry => entry.id === 202))
    const summaries = history.entries.filter(e => e.kind === 'helmx.process')
    assert.equal(summaries.length, 2)
    const count = summaries.reduce((n, e) => n + (e.data as { toolCount: number }).toolCount, 0)
    assert.equal(count + history.entries.filter(e => e.kind === 'pi.tool-result').length, 10_000)
    assert.equal(history.entries.at(-1)?.id, 20_001)
  })

  test('公开结果在 SSE、迟到的历史页与重连后保持同一条，未读状态跟随服务端摘要', () => {
    const entries = publishedReplyEntries()
    const result = entries.at(-1)!
    const initial = { ...conv(), entries: entries.slice(0, -1), unread: false }
    const start = mergeConversationDetail({ ...emptyLiveState(), seq: 0 }, initial)
    const published = applyEventFrame(start, { seq: 1, event: { type: 'conversation.entry', conversationId: 1, entry: result } })
    assert.equal(published.conversationDetails[1]!.unread, false)
    const summary = conv(1, { status: 'done', unread: true })
    const settled = applyEventFrame(published, { seq: 2, event: { type: 'conversation.upsert', conversation: summary } })
    const late = mergeConversationDetail(settled, initial, { requestTailId: 305741 })
    const refresh = mergeConversationDetail(late, { ...summary, entries })
    const replay = applyConversationEntry(refresh, 1, { ...result })
    for (const state of [settled, late, refresh, replay]) {
      const detail = state.conversationDetails[1]!
      assert.ok(detail.unread)
      const turns = buildTimelineItems(detail.entries).filter(item => item.kind === 'assistant')
      assert.deepEqual(turns.map(turn => [turn.entryIds, turn.durationMs]), [[[305711, 305741], 39874], [[306023], 13631]])
    }
  })

  test('实时过程仅压缩独立结果后的工具轮，阅读窗口按结果自身的 readingTurnId 计数', () => {
    const report = makeAssistantEntry('done', { id: 3, readingTurnId: 3, replySource: { label: '检查完成' } })
    const before = [assistantEntry(1, [toolCall('a', 'read', {})]), toolRes(2, 'a', 'read'), report]
    let state = mergeConversationDetail(emptyLiveState(), { ...conv(), entries: before })
    for (let id = 4; id < 100; id += 2) {
      state = applyConversationEntry(state, 1, assistantEntry(id, [toolCall(String(id), 'read', {})]))
      state = applyConversationEntry(state, 1, toolRes(id + 1, String(id), 'read'))
    }
    const { entries } = state.conversationDetails[1]!
    assert.deepEqual(entries.slice(0, 3), before)
    assert.equal(entries[3]?.kind, 'helmx.process')
    const results = Array.from({ length: 30 }, (_, i) => ({ ...report, id: i + 1, readingTurnId: i + 1 }))
    const full = mergeConversationDetail(emptyLiveState(), { ...conv(), entries: results })
    const next = applyConversationEntry(full, 1, { ...report, id: 31, readingTurnId: 31 }, { reading: true })
    assert.ok(readEntryWindow(next.conversationDetails[1]).newerTrimmed)
    assert.deepEqual(next.conversationDetails[1]!.entries, results)
  })

  test('dialogue refresh replaces compacted ranges atomically without replaying individual SSE events', () => {
    const entries = [makeUserEntry('start', { id: 1 }), { id: 2, kind: 'pi.assistant' }, { id: 6, kind: 'pi.tool-result' }, makeAssistantEntry('answer', { id: 9 })]
    const detail = { ...conv(), entries, nextCursor: 'before' }
    const history = mergeConversationDetail(emptyLiveState(), detail)
    const range = { id: 2, kind: 'helmx.process', data: { throughEntryId: 6, toolCount: 1, thinkingCount: 0 } }
    const fresh = mergeConversationDetail(history, { ...detail, entries: [entries[0]!, range, entries[3]!] })
    assert.deepEqual(fresh.conversationDetails[1]!.entries.map(e => e.kind), ['helmx.input', 'helmx.process', 'pi.assistant'])
    assert.ok(applyConversationEntry(fresh, 1, entries[2]!) === fresh)
  })

  test('a refresh cannot split a newer local process summary or lose the following live entries', () => {
    const question = makeUserEntry('start', { id: 1 })
    const range = (end: number) => ({ id: 2, kind: 'helmx.process', data: { throughEntryId: end, toolCount: (end - 1) / 2, thinkingCount: 0 } })
    const entries = [question, range(65), ...turns(66, 6)]
    const current = mergeConversationDetail(emptyLiveState(), { ...conv(), entries })
    const refreshed = mergeConversationDetail(current, { ...conv(), entries: [question, range(63)] }, { requestTailId: 63 })
    assert.deepEqual(refreshed.conversationDetails[1]!.entries, entries)
  })

  test('刷新期间的实时压缩不会让过程范围重叠并重复计数', async () => {
    const question = makeUserEntry('go', { id: 1 })
    const entries = Array.from({ length: 60 }, (_, i) => {
      const id = 2 + i * 2
      return [assistantEntry(id, [toolCall(`call${id}`, 'read', {})]), toolRes(id + 1, `call${id}`, 'read')]
    }).flat()
    const first = entries[0]!
    // The server summarizes this round, while the live compactor keeps multi-message entries.
    entries[0] = { ...first, model: [...first.model!, { role: 'assistant', content: [] }] }
    const working = conv(1, { status: 'working' })
    const store = makeTestStore({ conversations: [working] })
    store.updateLive(s => mergeConversationDetail({ ...s, seq: 0 }, { ...working, entries: [question, ...entries.slice(0, 40)] }))
    const gate = deferred<Response>()
    await withFetchStub(() => gate.promise, async () => {
      const request = store.actions.loadConversationDetail(1, true, { silent: true })
      for (const entry of entries.slice(40)) {
        store.updateLive(s => applyEventFrame(s, { seq: s.seq + 1, event: { type: 'conversation.entry', conversationId: 1, entry } },
          { pendingDetailIds: store.requests.loadingDetailIds }))
      }
      const range = { id: 2, kind: 'helmx.process', data: { throughEntryId: 29, toolCount: 14, thinkingCount: 0 } }
      gate.resolve(jsonOk({ ...working, entries: [question, range, ...entries.slice(28, 40)] }))
      await request
      const current = detailOf(store).entries
      const turn = buildTimelineItems(current, { working: true }).findLast(item => item.kind === 'assistant')!
      assert.equal(summarizeProcess(presentAssistantTurn(turn).process).toolCount, 60)
      assert.equal(current.at(-1)?.id, 121)
    })
  })

  test('a refresh that would trim the reading position keeps the current window and marks the gap', async () => {
    const rows = turns(1, 31).map(e => ({ ...e, readingTurnId: e.id % 2 === 0 ? e.id - 1 : e.id }))
    const entries = rows.slice(0, 60)
    const store = makeTestStore({ conversations: [conv()], conversationDetails: { 1: { ...conv(), entries } } })
    const stop = store.watchTimeline(1, () => true)
    await withFetchJson({ [detailPath]: { ...conv(), entries: rows.slice(-20), nextCursor: 'older' } }, async () => {
      await store.actions.loadConversationDetail(1, true, { silent: true })
      assert.ok(detailOf(store).entries === entries && readEntryWindow(detailOf(store)).newerTrimmed)
    })
    stop()
  })

  test('loading the last forward page reconciles SSE received while waiting for HTTP', async () => {
    const store = makeTestStore({ conversations: [conv()] })
    store.updateLive(s => mergeConversationDetail({ ...s, seq: 0 }, { ...conv(), entries: turns(1, 5), newerCursor: 'forward' }))
    const gate = deferred<Response>()
    const receive = (id: number) => store.updateLive(s => applyEventFrame(s, { seq: s.seq + 1, event: {
      type: 'conversation.entry', conversationId: 1, entry: { id, kind: 'pi.assistant' },
    } }, { pendingDetailIds: store.requests.loadingDetailIds }))
    await withFetchStub(() => gate.promise, async () => {
      const request = store.actions.loadNewerEntries(1)
      receive(21)
      gate.resolve(jsonOk({ ...conv(), entries: turns(11, 5), nextCursor: 'older' }))
      await request
      receive(22)
      assert.deepEqual(detailOf(store).entries.map(e => e.id), Array.from({ length: 22 }, (_, i) => i + 1))
      assert.ok(!readEntryWindow(detailOf(store)).newerTrimmed && !store.getLiveState().pendingEntries[1])
    })
  })

  test('a reset or rewrite that reloads the latest window invalidates a delayed entry jump', async () => {
    const store = makeTestStore({ conversations: [conv()], conversationDetails: { 1: { ...conv(), entries: turns(1, 3) } } })
    const gate = deferred<Response>()
    const rewritten = [...turns(1, 1), makeUserEntry('rewritten', { id: 8 })]
    await withFetchStub(input => String(input).includes('aroundEntryId') ? gate.promise : Promise.resolve(jsonOk({ ...conv(), entries: rewritten })), async () => {
      const jump = store.actions.loadConversationAroundEntry(1, 4)
      await store.actions.loadConversationDetail(1, true, { latest: true })
      gate.resolve(jsonOk({ ...conv(), entries: turns(1, 3) }))
      assert.equal(await jump, 'unavailable')
      assert.deepEqual(detailOf(store).entries, rewritten)
    })
  })

  test('turn limit protects the reading window and keeps forward paging available', () => {
    const rows = turns(1, 30).map(e => ({ ...e, readingTurnId: e.id % 2 === 0 ? e.id - 1 : e.id }))
    const start = mergeConversationDetail(emptyLiveState(), { ...conv(), entries: rows })
    const next = applyConversationEntry(start, 1, { ...makeUserEntry('more', { id: 61 }), readingTurnId: 61 }, { reading: true })
    assert.ok(next.conversationDetails[1]!.entries === start.conversationDetails[1]!.entries)
    assert.ok(readEntryWindow(next.conversationDetails[1]).newerTrimmed)
  })

  test('un-trimmable head overflows and the retention controller rebases onto the latest page', async () => {
    const half = ENTRY_WINDOW_MAX_ENTRIES / 2
    const store = makeTestStore({ conversations: [conv()], conversationDetails: { 1: { ...conv(), entries: turns(1, half), nextCursor: 'c1' } } })
    await withFetchJson({
      [detailPath]: { ...conv(), entries: turns(ENTRY_WINDOW_MAX_ENTRIES - 18, 10), nextCursor: 'c9' },
    }, async ({ calls }) => {
      // A stalled reload must not leave the window growing indefinitely.
      act(() => appendLive(store, ENTRY_WINDOW_MAX_ENTRIES + 1))
      assert.deepEqual([detailOf(store).entries.length, readEntryWindow(detailOf(store)).overflow], [ENTRY_WINDOW_MAX_ENTRIES, true])
      await flushMacrotask(0)
      assert.deepEqual(calls.map(cursorOf), [null])
      assert.deepEqual([detailOf(store).entries[0]!.id, detailOf(store).entries.length, detailOf(store).nextCursor, readEntryWindow(detailOf(store)).overflow], [ENTRY_WINDOW_MAX_ENTRIES - 18, 20, 'c9', false])
      assert.equal(store.getLoadErrorsMap()['conversation:1'], undefined)
    })
  })

  test('a stalled reload cannot grow the window or displace someone who started reading', async () => {
    const entries = turns(1, ENTRY_WINDOW_MAX_ENTRIES / 2)
    const store = makeTestStore({ conversations: [conv()], conversationDetails: { 1: { ...conv(), entries } } })
    const gate = deferred<Response>()
    await withFetchStub(() => gate.promise, async () => {
      appendLive(store, 2001)
      const stop = store.watchTimeline(1, () => true)
      for (let id = 2002; id <= 5000; id++) appendLive(store, id)
      assert.ok(detailOf(store).entries === entries && readEntryWindow(detailOf(store)).newerTrimmed)
      gate.resolve(jsonOk({ ...conv(), entries: turns(4981, 10), nextCursor: 'older' }))
      await flushMacrotask(0)
      assert.ok(detailOf(store).entries === entries)
      stop()
    })
  })

  test('deep paging keeps exact cursors across head trims and failed rebases stay silent', async () => {
    let failLatest = false
    const store = makeTestStore({ conversations: [conv()], conversationDetails: { 1: { ...conv(), entries: turns(5001, 10), nextCursor: 'c1' } } })
    const page = (call: RecordedFetchCall) => {
      const cursor = cursorOf(call)
      if (cursor === 'c1') return { ...conv(), entries: turns(1001, 700), nextCursor: 'c2' }
      if (cursor === 'c2') return { ...conv(), entries: turns(1, 500), nextCursor: null }
      if (failLatest) return jsonOk({ error: { message: 'boom' } }, 500)
      return { ...conv(), entries: turns(5001, 10), nextCursor: 'c1' }
    }
    await withFetchJson({ [detailPath]: page }, async ({ calls }) => {
      await act(async () => { await store.actions.loadEarlierEntries(1) })
      assert.deepEqual([detailOf(store).entries[0]!.id, detailOf(store).nextCursor, readEntryWindow(detailOf(store)).newerTrimmed], [1001, 'c2', false])
      // Live growth trims into the cursor-fetched page; "Load earlier" then re-requests exactly the cursor that fetched it.
      act(() => { for (let id = 6001; id <= 6081; id += 1) appendLive(store, id) })
      assert.deepEqual([detailOf(store).entries[0]!.id, detailOf(store).nextCursor], [1377, 'c1'])
      await act(async () => { await store.actions.loadEarlierEntries(1) })
      assert.deepEqual(calls.map(cursorOf), ['c1', 'c1'])
      assert.deepEqual([detailOf(store).entries[0]!.id, detailOf(store).nextCursor, readEntryWindow(detailOf(store)).newerTrimmed, readEntryWindow(detailOf(store)).overflow], [1001, 'c2', true, false])
      // Deep paging beyond the budget trimmed the live end: the next older page keeps trimming the tail, never the head.
      await act(async () => { await store.actions.loadEarlierEntries(1) })
      assert.deepEqual([calls.map(cursorOf), detailOf(store).entries[0]!.id, detailOf(store).nextCursor, readEntryWindow(detailOf(store)).newerTrimmed, detailOf(store).entries.length <= ENTRY_WINDOW_MAX_ENTRIES], [['c1', 'c1', 'c2'], 1, null, true, true])
      // A silent latest-page reload that fails leaves the window untouched and reports no load error.
      failLatest = true
      await act(async () => { await store.actions.loadConversationDetail(1, true, { silent: true, latest: true }) })
      assert.deepEqual([detailOf(store).entries[0]!.id, readEntryWindow(detailOf(store)).newerTrimmed, store.getLoadErrorsMap()['conversation:1']], [1, true, undefined])
    })
  })

  test.each([
    { first: 1, entryId: 50, entries: turns(41, 5), nextCursor: 'c0' },
    { first: 100001, entryId: 99999, entries: [], nextCursor: null },
  ])('highlighted entry $entryId seeks directly outside the window starting at $first', async ({ first, entryId, entries, nextCursor }) => {
    const highlightedEntry = { conversationId: 1, entryId }
    const detail: WindowedConversationDetail = {
      ...conv(), entries: turns(first, 5), nextCursor: 'c1',
      entryWindow: { anchors: [{ first, before: undefined, after: 'c1' }], bytes: 10, newerTrimmed: true, overflow: false },
    }
    const store = makeTestStore({ highlightedEntry, conversations: [conv()], conversationDetails: { 1: detail } })
    await withFetchJson({ [detailPath]: { ...conv(), entries, nextCursor } }, async ({ calls }) => {
      act(() => store.navActions.stepHighlightedEntry())
      await flushMacrotask(0)
      assert.deepEqual(calls.map(call => new URLSearchParams(call.search).get('aroundEntryId')), [String(entryId)])
      if (!entries.length) return
      assert.deepEqual([readEntryWindow(detailOf(store)).newerTrimmed, detailOf(store).nextCursor], [false, nextCursor])
      // The watcher consumes the entry once the anchored page lands.
      act(() => store.navActions.stepHighlightedEntry())
      assert.deepEqual([calls.length, store.getNavSlice().highlightedEntry], [1, highlightedEntry])
    })
  })

  test('滚轮打断窗口外搜索后，迟到的定位页不能覆盖当前历史', async () => {
    const entries = turns(51, 4)
    const highlightedEntry = { conversationId: 1, entryId: 15 }
    const store = makeTestStore({ highlightedEntry, conversations: [conv()], conversationDetails: { 1: { ...conv(), entries } } })
    const lookup = deferred<Response>()
    let calls = 0
    await withFetchStub(() => { calls++; return lookup.promise }, async () => {
      mounted = await mountDomRoot(<HostStoreProviders value={store}>
        <ConversationTimeline conversation={conv()} detailEntries={entries} onRequestEdit={() => {}} />
      </HostStoreProviders>)
      act(() => store.navActions.stepHighlightedEntry())
      assert.equal(calls, 1)
      act(() => { mounted!.host.querySelector('.timeline-scroll')!.dispatchEvent(new WheelEvent('wheel', { deltaY: -60 })) })
      await act(async () => { lookup.resolve(jsonOk({ ...conv(), entries: turns(13, 3), newerCursor: 'fwd' })); await flushMacrotask(0) })
      assert.deepEqual(detailOf(store).entries.map(e => e.id), entries.map(e => e.id))
      assert.ok(!store.getNavSlice().highlightedEntry)
    })
  })

  test('a late latest refresh leaves an anchored window in place and newer paging reaches the live end', async () => {
    const store = makeTestStore({ conversations: [conv()], conversationDetails: { 1: { ...conv(), entries: turns(51, 4) } } })
    const latest = deferred<Response>()
    const lookup = deferred<Response>()
    await withFetchStub((input) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.searchParams.has('aroundEntryId')) return lookup.promise
      if (url.searchParams.get('cursor') === 'fwd') return Promise.resolve(jsonOk({ ...conv(), entries: turns(19, 3), nextCursor: 'older' }))
      return latest.promise
    }, async () => {
      const refresh = store.actions.loadConversationDetail(1, true, { silent: true })
      const jump = store.actions.loadConversationAroundEntry(1, 15)
      await act(async () => {
        lookup.resolve(jsonOk({ ...conv(), entries: turns(13, 3), nextCursor: 'older', newerCursor: 'fwd' }))
        assert.equal(await jump, 'ready')
        latest.resolve(jsonOk({ ...conv(), entries: turns(51, 4) }))
        await refresh
      })
      assert.equal(readEntryWindow(detailOf(store)).newerTrimmed, true)
      assert.deepEqual(detailOf(store).entries.map((entry) => entry.id), [13, 14, 15, 16, 17, 18])
      await act(async () => { await store.actions.loadNewerEntries(1) })
      assert.equal(readEntryWindow(detailOf(store)).newerTrimmed, false)
      assert.deepEqual(detailOf(store).entries.map((entry) => entry.id), [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24])
    })
  })

  test('a reset newer than the saved checkpoint prevents opening the old window', async () => {
    const store = makeTestStore({ conversations: [conv()], conversationDetails: { 1: { ...conv(), entries: turns(51, 4) } } })
    await withFetchStub(async () => jsonOk({ ...conv(), entries: turns(13, 3), newerCursor: 'fwd', latestResetEntryId: 50 }), async () => {
      const result = await store.actions.loadConversationAroundEntry(1, 15, { savedAtEntryId: 41 })
      assert.equal(result, 'missing')
      assert.equal(detailOf(store).entries[0]?.id, 51)
    })
  })

  test('timeline renders the newer-gap notice instead of live-tail affordances and "Jump to latest" reloads', async () => {
    const conv1 = conv(1, { status: 'error' })
    const live: ConversationLive = { conversationId: 1, text: 'streaming tail', tools: [], updatedAt: 5 }
    const trimmed: EntryWindowState = { anchors: [], bytes: 10, newerTrimmed: true, overflow: false }
    const trimmedDetail: WindowedConversationDetail = { ...conv1, entries: turns(1, 2), nextCursor: 'c1', entryWindow: trimmed }
    const store = makeTestStore({ conversations: [conv1], conversationDetails: { 1: trimmedDetail } })
    const loads: Array<[number, boolean, unknown]> = []
    const restoreActions = stubStoreActions(store, { loadConversationDetail: async (id, force, opts) => { loads.push([id, force === true, opts]); return detailOf(store) } })
    function TrimmedTimeline() { return e(ConversationTimeline, { conversation: conv1, detailEntries: detailOf(store).entries, live, sendingPending: true, onRequestEdit: () => {} }) }
    mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(TrimmedTimeline)))
    const host = mounted.host
    const gap = host.querySelector<HTMLElement>('[data-timeline-newer-gap="true"]')
    assert.ok(gap !== null && gap.textContent!.includes('Newer messages are not loaded'))
    assert.equal(host.querySelectorAll('.timeline-error-notice-wrap, .msg-live-waiting').length, 0)
    assert.equal(host.textContent!.includes('streaming tail'), false)
    assert.ok(host.querySelector('button[aria-label="Regenerate response"]') === null)
    const [newer, jump] = gap.querySelectorAll<HTMLButtonElement>('button')
    assert.equal(newer!.textContent, 'Load newer messages')
    assert.equal(jump!.textContent, 'Jump to latest')
    await actClick(jump!)
    assert.deepEqual(loads, [[1, true, { silent: true, latest: true }]])
    // Once the latest page lands the gap notice disappears and the live tail renders again.
    act(() => { store.updateLive((s) => ({ ...s, conversationDetails: { ...s.conversationDetails, 1: { ...detailOf(store), entryWindow: { ...trimmed, newerTrimmed: false } } } })) })
    assert.ok(host.querySelector('[data-timeline-newer-gap="true"]') === null)
    assert.equal(host.textContent!.includes('streaming tail'), true)
    restoreActions()
  })
})
