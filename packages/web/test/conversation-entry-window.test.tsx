/**
 * Bounded conversation entry window at store and timeline level: un-trimmable heads rebase
 * through a latest-page reload triggered by the cache-retention controller, deep paging keeps
 * exact `nextCursor` values across head trims, entry links seek directly across window bounds, and the timeline offers both forward navigation and "Jump to latest".
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { jsonOk, stubFetch, withFetchStub, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { actClick, mountDomRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { makeAssistantEntry, makeConversation, makeUserEntry } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore, stubStoreActions } from './helpers/store.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { ENTRY_WINDOW_MAX_ENTRIES, readEntryWindow, type EntryWindowState, type WindowedConversationDetail } from '../src/conversation/entry-window-model.js'
import { applyConversationEntry, type LiveState } from '../src/lib/live-state.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement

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
const detailGetCalls = (calls: RecordedFetchCall[]) => calls.filter((c) => /^\/api\/conversations\/\d+/.test(c.pathname))
const detailOf = (store: HelmxExternalStore, id = 1) => store.getLiveState().conversationDetails[id]!
const appendLive = (store: HelmxExternalStore, id: number): void =>
  store.updateLive((s: LiveState) => applyConversationEntry(s, 1, { id: id, kind: 'pi.assistant' }))

describe('conversation-entry-window', () => {
  let mounted: MountedDomRoot | undefined
  afterEach(() => { mounted?.unmount(); mounted = undefined; document.body.innerHTML = '' })

  test('un-trimmable head overflows and the retention controller rebases onto the latest page', async () => {
    const calls: RecordedFetchCall[] = []
    const half = ENTRY_WINDOW_MAX_ENTRIES / 2
    const store = makeTestStore({ conversations: [conv()], conversationDetails: { 1: { ...conv(), entries: turns(1, half), nextCursor: 'c1' } } })
    await withFetchStub(async (input) => {
      const url = new URL(String(input), 'http://localhost')
      calls.push({ pathname: url.pathname, search: url.search } as RecordedFetchCall)
      return jsonOk({ ...conv(), entries: turns(ENTRY_WINDOW_MAX_ENTRIES - 18, 10), nextCursor: 'c9' })
    }, async () => {
      // Growth behind a latest-page head cannot trim: the window keeps appending and flags overflow.
      act(() => { store.updateLive((s) => applyConversationEntry(s, 1, { id: ENTRY_WINDOW_MAX_ENTRIES + 1, kind: 'pi.assistant' })) })
      assert.deepEqual([detailOf(store).entries.length, readEntryWindow(detailOf(store)).overflow], [ENTRY_WINDOW_MAX_ENTRIES + 1, true])
      await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)) })
      assert.deepEqual([detailGetCalls(calls).length, cursorOf(detailGetCalls(calls)[0]!)], [1, null])
      assert.deepEqual([detailOf(store).entries[0]!.id, detailOf(store).entries.length, detailOf(store).nextCursor, readEntryWindow(detailOf(store)).overflow], [ENTRY_WINDOW_MAX_ENTRIES - 18, 20, 'c9', false])
      assert.equal(store.getLoadErrorsMap()['conversation:1'], undefined)
    })
    store.dispose()
  })

  test('deep paging keeps exact cursors across head trims and failed rebases stay silent', async () => {
    const calls: RecordedFetchCall[] = []
    let failLatest = false
    const store = makeTestStore({ conversations: [conv()], conversationDetails: { 1: { ...conv(), entries: turns(5001, 10), nextCursor: 'c1' } } })
    const restore = stubFetch(async (input) => {
      const url = new URL(String(input), 'http://localhost')
      calls.push({ pathname: url.pathname, search: url.search } as RecordedFetchCall)
      const cursor = url.searchParams.get('cursor')
      if (cursor === 'c1') return jsonOk({ ...conv(), entries: turns(1001, 700), nextCursor: 'c2' })
      if (cursor === 'c2') return jsonOk({ ...conv(), entries: turns(1, 500), nextCursor: null })
      if (failLatest) return jsonOk({ error: { message: 'boom' } }, 500)
      return jsonOk({ ...conv(), entries: turns(5001, 10), nextCursor: 'c1' })
    })
    try {
      await act(async () => { await store.actions.loadEarlierEntries(1) })
      assert.deepEqual([detailOf(store).entries[0]!.id, detailOf(store).nextCursor, readEntryWindow(detailOf(store)).newerTrimmed], [1001, 'c2', false])
      // Live growth trims into the cursor-fetched page; "Load earlier" then re-requests exactly the cursor that fetched it.
      act(() => { for (let id = 6001; id <= 6081; id += 1) appendLive(store, id) })
      assert.deepEqual([detailOf(store).entries[0]!.id, detailOf(store).nextCursor], [1377, 'c1'])
      await act(async () => { await store.actions.loadEarlierEntries(1) })
      const cursors = detailGetCalls(calls).map(cursorOf)
      assert.deepEqual(cursors, ['c1', 'c1'])
      assert.deepEqual([detailOf(store).entries[0]!.id, detailOf(store).nextCursor, readEntryWindow(detailOf(store)).newerTrimmed, readEntryWindow(detailOf(store)).overflow], [1001, 'c2', true, false])
      // Deep paging beyond the budget trimmed the live end: the next older page keeps trimming the tail, never the head.
      await act(async () => { await store.actions.loadEarlierEntries(1) })
      assert.deepEqual([detailGetCalls(calls).map(cursorOf), detailOf(store).entries[0]!.id, detailOf(store).nextCursor, readEntryWindow(detailOf(store)).newerTrimmed, detailOf(store).entries.length <= ENTRY_WINDOW_MAX_ENTRIES], [['c1', 'c1', 'c2'], 1, null, true, true])
      // A silent latest-page reload that fails leaves the window untouched and reports no load error.
      failLatest = true
      await act(async () => { await store.actions.loadConversationDetail(1, true, { silent: true, latest: true }) })
      assert.deepEqual([detailOf(store).entries[0]!.id, readEntryWindow(detailOf(store)).newerTrimmed, store.getLoadErrorsMap()['conversation:1']], [1, true, undefined])
    } finally {
      restore()
      store.dispose()
    }
  })

  test('highlighted entries outside the loaded window seek directly in either direction', async () => {
    const calls: RecordedFetchCall[] = []
    const trimmed: EntryWindowState = { anchors: [{ first: 1, before: undefined, after: 'c1' }], bytes: 10, newerTrimmed: true, overflow: false }
    const trimmedDetail: WindowedConversationDetail = { ...conv(), entries: turns(1, 5), nextCursor: 'c1', entryWindow: trimmed }
    const store = makeTestStore({ highlightedEntry: { conversationId: 1, entryId: 50 }, conversations: [conv()], conversationDetails: { 1: trimmedDetail } })
    const restore = stubFetch(async (input) => {
      const url = new URL(String(input), 'http://localhost')
      calls.push({ pathname: url.pathname, search: url.search } as RecordedFetchCall)
      return jsonOk({ ...conv(), entries: turns(41, 5), nextCursor: 'c0' })
    })
    try {
      act(() => { store.navActions.stepHighlightedEntry() })
      await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)) })
      assert.deepEqual([detailGetCalls(calls).map((call) => new URLSearchParams(call.search).get('aroundEntryId')), readEntryWindow(detailOf(store)).newerTrimmed, detailOf(store).nextCursor], [['50'], false, 'c0'])
      // The watcher consumes the entry once the anchored page lands.
      act(() => { store.navActions.stepHighlightedEntry() })
      assert.deepEqual([detailGetCalls(calls).length, store.getNavSlice().highlightedEntry], [1, { conversationId: 1, entryId: 50 }])
    } finally {
      restore()
      store.dispose()
    }
    // An older entry uses the same direct request.
    const olderCalls: RecordedFetchCall[] = []
    const olderDetail: WindowedConversationDetail = { ...trimmedDetail, entries: turns(100001, 5), entryWindow: { ...trimmed, anchors: [{ first: 100001, before: undefined, after: 'c1' }] } }
    const store2 = makeTestStore({ highlightedEntry: { conversationId: 1, entryId: 99999 }, conversations: [conv()], conversationDetails: { 1: olderDetail } })
    const restore2 = stubFetch(async (input) => { olderCalls.push({ search: new URL(String(input), 'http://localhost').search } as RecordedFetchCall); return jsonOk({ ...conv(), entries: [], nextCursor: null }) })
    try {
      act(() => { store2.navActions.stepHighlightedEntry() })
      await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)) })
      assert.deepEqual(olderCalls.map((call) => new URLSearchParams(call.search).get('aroundEntryId')), ['99999'])
    } finally {
      restore2()
      store2.dispose()
    }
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
    store.dispose()
  })

  test('a reset newer than the saved checkpoint prevents opening the old window', async () => {
    const store = makeTestStore({ conversations: [conv()], conversationDetails: { 1: { ...conv(), entries: turns(51, 4) } } })
    await withFetchStub(async () => jsonOk({ ...conv(), entries: turns(13, 3), newerCursor: 'fwd', latestResetEntryId: 50 }), async () => {
      const result = await store.actions.loadConversationAroundEntry(1, 15, { savedAtEntryId: 41 })
      assert.equal(result, 'missing')
      assert.equal(detailOf(store).entries[0]?.id, 51)
    })
    store.dispose()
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
    store.dispose()
  })
})
