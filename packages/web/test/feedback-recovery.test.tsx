/**
 * Direction 11 regression & behavior tests:
 * archive Undo, deletion impact scope, SSE GlobalNotices recovery,
 * ConversationPaneError & TurnErrorNotice recovery, timeline per-conversation locks,
 * and ToastOverlay keyboard / modal Drawer Dialog focus & Escape invariants.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { createPortal } from 'react-dom'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { ConfirmDialog, Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle, useIsomorphicLayoutEffect } from '@helmx/ui'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { diagnoseTurnError } from '../src/conversation/turn-error-recovery-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { patchSseClientTimings, resetSseClientTimings } from '../src/lib/live-state.js'
import { computeDeletionImpact } from '../src/shell/bulk-delete-ops.js'
import { actClick, actKey, buttonByText, ensureHappyDom, flushMacrotask, flushMicrotasks, mockMatchMedia, mustQuery, resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { actPointerDown, getByRole, openMenuAndClick } from './helpers/dom-interactions.js'
import { jsonOk, withApiStubs, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makeSnapshotFrame } from './helpers/fixtures.js'
import { controlledEventStream } from './helpers/sse-stream.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { withStoreRoot } = await import('./helpers/host-store.js')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { ToastOverlay } = await import('../src/shell/ToastOverlay.js')
const { GlobalNotices } = await import('../src/shell/GlobalNotices.js')
const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
const { useOverviewBatch } = await import('../src/overview/use-overview-batch.js')
const { usePagedOverview } = await import('../src/overview/use-paged-overview.js')
const { parseOverviewFilterParams } = await import('../src/overview/overview-model.js')
const { setOverviewBatchMode, withOverviewStoreRoot } = await import('./helpers/overview-harness.js')
const { ConversationRowActionsMenu } = await import('../src/ui/ConversationRowActionsMenu.js')
const { ConversationConfirmDialogs } = await import('../src/conversation/conversation-pane/ConversationConfirmDialogs.js')
const { ConversationPaneError } = await import('../src/conversation/conversation-pane/ConversationPaneStates.js')
const { TurnErrorNotice } = await import('../src/conversation/TimelineAuxRows.js')
const { ApiClientError, conversationsApi } = await import('../src/lib/api.js')
const { archiveBatchNotice, archiveUndo, archiveUndoContext, executeSingleArchiveWithUndo } = await import('../src/shell/archive-ops.js')
const { useTimelineEntryActions } = await import('../src/conversation/timeline-actions.js')

const e = React.createElement
const enT = createWebTranslator('en')

function useBatchProbe(archived: boolean) {
  const input = React.useMemo<Parameters<typeof usePagedOverview>[0]>(() => ({
    filters: parseOverviewFilterParams({ bucket: archived ? 'archived' : 'all', source: 'all' }), enabled: true,
    directories: [], collapsed: new Set(), locale: 'en', t: enT, profiles: [], background: new Map(), trackingDocs: {}, viewed: new Set(),
  }), [archived])
  return useOverviewBatch(usePagedOverview(input).selection, archived)
}

afterEach(() => { resetHappyDom(); resetSseClientTimings() })

const setConvs = (store: ReturnType<typeof makeTestStore>, conversations: ConversationSummary[]) =>
  act(async () => { store.updateLive((prev) => ({ ...prev, conversations })) })

async function openRowMenuAndClick(host: HTMLElement, itemText: string): Promise<void> {
  await openMenuAndClick(mustQuery<HTMLButtonElement>(host, 'button[aria-haspopup="menu"]'), itemText)
  await flushMicrotasks()
}

test('mobile toast queue preserves both bulk Undo actions and only times the visible notice', async () => {
  const mobile = mockMatchMedia((query) => query === '(max-width: 680px)')
  const store = makeTestStore({ notices: [] })
  const undone: number[] = []
  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  try {
    await withStoreRoot(store, e(ToastOverlay), async ({ host }) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      const body = () => mustQuery<HTMLElement>(host, '.toast-item')
      const archive = (id: number) => archiveBatchNotice(true, { attempted: 1, fulfilled: 1, rejected: 0 }, enT, {
        label: 'Undo',
        onAction: () => { undone.push(id) },
      })
      await act(async () => { store.pushNotice(archive(1)); store.pushNotice(archive(2)) })
      const ids = store.getNotices().map(({ id }) => id)
      assert.equal(ids.length, 2)
      assert.equal(body().dataset.noticeId, ids[1])
      assert.deepEqual([body().dataset.level, body().dataset.compact], ['success', 'true'])
      await act(async () => {
        visibility.mockReturnValue(true)
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await act(async () => vi.advanceTimersByTime(30_000))
      assert.equal(body().dataset.noticeId, ids[1])
      await act(async () => {
        visibility.mockReturnValue(false)
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await act(async () => vi.advanceTimersByTime(6000))
      const more = mustQuery<HTMLButtonElement>(host, '.toast-overflow-btn')
      assert.equal(more.textContent, '1 more')
      await actClick(more)
      assert.equal(body().dataset.noticeId, ids[0])
      await act(async () => vi.advanceTimersByTime(6000))
      await actClick(mustQuery<HTMLButtonElement>(host, '.toast-custom-action-btn'))
      assert.deepEqual(undone, [1])
      assert.equal(body().dataset.noticeId, ids[1])
      await actClick(mustQuery<HTMLButtonElement>(host, '.toast-custom-action-btn'))
      assert.deepEqual(undone, [1, 2])
      assert.ok(host.querySelector('.toast-overlay') === null)
    })
  } finally {
    vi.useRealTimers()
    visibility.mockRestore()
    store.dispose()
    mobile.restore()
  }
})

test('undo skips a later archive of the same conversation and still merges unrelated tags', async () => {
  const original = makeConversation(1, { tags: [], stateChangeSeq: 1 })
  const archived = makeConversation(1, { tags: [ARCHIVED_TAG], stateChangeSeq: 2 })
  const store = makeTestStore({ conversations: [original] })
  const history = store.archiveUndoHistory
  try {
    history.track(original)
    await setConvs(store, [archived])
    history.recordMutation(archived, store.getConversationSummary(1))

    const retagged = makeConversation(1, { tags: ['peer-tag', ARCHIVED_TAG], stateChangeSeq: 3 })
    await setConvs(store, [retagged])
    assert.equal(history.supersedes(archived), false)
    await setConvs(store, [])

    const restored = makeConversation(1, { tags: ['peer-tag'], stateChangeSeq: 4 })
    const archivedAgain = makeConversation(1, { tags: ['peer-tag', ARCHIVED_TAG], stateChangeSeq: 5 })
    store.runInBatch(() => {
      store.updateLive((state) => ({ ...state, conversations: [restored] }))
      store.updateLive((state) => ({ ...state, conversations: [] }))
      store.updateLive((state) => ({ ...state, conversations: [archivedAgain] }))
    })
    history.recordMutation(restored, store.getConversationSummary(1))
    assert.equal(history.supersedes(archived), true)
    assert.equal(history.supersedes(archivedAgain), false)
  } finally {
    store.dispose()
  }
})

test('batch undo verifies evicted summaries and only reverts the original archive', async () => {
  const first = makeConversation(11, { tags: [ARCHIVED_TAG], stateChangeSeq: 3 })
  const second = makeConversation(12, { tags: [ARCHIVED_TAG], stateChangeSeq: 5 })
  const store = makeTestStore({ conversations: [] })
  const watermark = { bootId: 'undo', seq: 1 }
  store.sseCursor = watermark
  store.observeConversationSnapshot({ ...watermark, conversationCoverage: 'sparse' }, [])
  const action = archiveUndo([first, second], { targetArchived: true, ...archiveUndoContext(store), pushNotice: store.actions.pushNotice, t: enT })
  const newer = { ...second, stateChangeSeq: 7 }
  store.updateLive(live => ({ ...live, conversations: [{ ...second, tags: [], stateChangeSeq: 6 }] }))
  store.updateLive(live => ({ ...live, conversations: [newer] }))
  store.updateLive(live => ({ ...live, conversations: [] }))
  const writes: unknown[] = []
  try {
    await withFetchStub(async (input, init) => {
      const path = String(input)
      if (path.startsWith('/api/conversations?')) {
        const params = new URL(path, 'http://localhost').searchParams
        assert.deepEqual(JSON.parse(params.get('conversationIds')!), [11, 12])
        return jsonOk({ conversations: [first, newer], watermark })
      }
      assert.equal(path, '/api/conversations/11')
      writes.push(JSON.parse(String(init?.body)))
      return jsonOk({ ...first, tags: [], stateChangeSeq: 4 })
    }, () => action.onAction())
    assert.deepEqual(writes, [{ tags: [], expectedStateSeq: 3 }])
    assert.deepEqual(store.getConversationWorkingSet(), [])
  } finally { store.dispose() }
})

test('single & batch archive Undo: live tag merge, CAS expectedStateSeq, no focus steal, double-click guard, and deleted/changed warnings', async () => {
  // 1) Single archive Undo with concurrent tag addition & double-click guard
  const calls1: Array<{ id: number; body: Record<string, unknown> }> = []
  const undoGate = deferred<ConversationSummary>()
  const conv1 = makeConversation(1, { title: 'Task 1', tags: ['important'], stateChangeSeq: 3 })
  await withApiStubs(conversationsApi, {
    patch: (async (id, body) => {
      calls1.push({ id, body: body as Record<string, unknown> })
      return calls1.length === 1 ? makeConversation(1, { title: 'Task 1', tags: ['important', ARCHIVED_TAG], stateChangeSeq: 4 }) : undoGate.promise
    }) as typeof conversationsApi.patch,
  }, async () => {
    const store = makeTestStore({ conversations: [conv1] })
    await withStoreRoot(store, e(React.Fragment, null, e(ConversationRowActionsMenu, { conversation: conv1 }), e(ToastOverlay)), async ({ host }) => {
      await openRowMenuAndClick(host, 'Archive conversation')
      assert.deepEqual(calls1[0], { id: 1, body: { tags: ['important', ARCHIVED_TAG], expectedStateSeq: 3 } })
      assert.notEqual(document.querySelector('.toast-overlay')?.contains(document.activeElement), true)

      await setConvs(store, [makeConversation(1, { title: 'Task 1', tags: ['important', ARCHIVED_TAG, 'peer-tag'], stateChangeSeq: 7 })])
      const undoBtn = mustQuery<HTMLButtonElement>(document, '.toast-custom-action-btn')
      assert.ok(undoBtn.textContent?.includes('Undo'))
      await actClick(undoBtn); await actClick(undoBtn); await flushMicrotasks()
      assert.ok(calls1.length === 2 && undoBtn.disabled)
      assert.deepEqual(calls1[1], { id: 1, body: { tags: ['important', 'peer-tag'], expectedStateSeq: 7 } })
      await act(async () => { undoGate.resolve(makeConversation(1, { title: 'Task 1', tags: ['important', 'peer-tag'], stateChangeSeq: 8 })); await flushMicrotasks() })
      assert.ok(store.getNotices().some((n) => n.level === 'success' && n.title === 'Undid archive of conversation #1'))
    })
  })

  // 2) Single Undo when concurrently deleted
  const calls2: Array<{ id: number; body: Record<string, unknown> }> = []
  const delConv = makeConversation(1, { tags: [] })
  await withApiStubs(conversationsApi, {
    patch: (async (id, body) => { calls2.push({ id, body: body as Record<string, unknown> }); return makeConversation(1, { tags: [ARCHIVED_TAG], stateChangeSeq: 2 }) }) as typeof conversationsApi.patch,
  }, async () => {
    const store = makeTestStore({ conversations: [delConv] })
    await withStoreRoot(store, e(React.Fragment, null, e(ConversationRowActionsMenu, { conversation: delConv }), e(ToastOverlay)), async ({ host }) => {
      await openRowMenuAndClick(host, 'Archive conversation')
      await setConvs(store, [])
      await actClick(mustQuery<HTMLButtonElement>(document, '.toast-custom-action-btn')); await flushMicrotasks()
      assert.ok(calls2.length === 1 && store.getNotices().some((n) => n.level === 'warning' && n.title === 'Cannot undo'))
    })
  })

  // 3) Batch archive Undo restores fulfilled surviving items only
  const calls3: Array<{ id: number; body: Record<string, unknown> }> = []
  await withApiStubs(conversationsApi, {
    patch: (async (id, body) => {
      calls3.push({ id, body: body as Record<string, unknown> })
      if (id === 2 && calls3.length <= 3) throw new Error('409 conflict on #2')
      return makeConversation(id, { tags: (body as { tags: string[] }).tags, stateChangeSeq: 10 + id })
    }) as typeof conversationsApi.patch,
  }, async () => {
    const roots = [makeConversation(1, { tags: ['a'], stateChangeSeq: 1 }), makeConversation(2, { tags: ['b'], stateChangeSeq: 1 }), makeConversation(3, { tags: ['c'], stateChangeSeq: 1 })]
    const store = makeTestStore({ conversations: roots })
    await withOverviewStoreRoot(store, e(React.Fragment, null, e(ConversationOverview), e(ToastOverlay)), async ({ host }) => {
      await setOverviewBatchMode(host, true)
      await actClick(buttonByText(host, 'Select all'))
      await actClick(buttonByText(host, 'Archive (3)')!); await flushMicrotasks()
      assert.equal(calls3.length, 3)
      await setConvs(store, [makeConversation(1, { tags: ['a', ARCHIVED_TAG, 'extra'], stateChangeSeq: 15 }), makeConversation(2, { tags: ['b'], stateChangeSeq: 1 })])
      await actClick(mustQuery<HTMLButtonElement>(document, '.toast-custom-action-btn')); await flushMicrotasks()
      assert.equal(calls3.length, 4)
      assert.deepEqual(calls3[3], { id: 1, body: { tags: ['a', 'extra'], expectedStateSeq: 15 } })
      assert.ok(store.getNotices().some((n) => n.body?.includes('1 already changed or deleted')))
    })
  })

  // 4) Late-SSE quick Undo (single & batch) + concurrent delete/revert guard
  const calls4: Array<{ id: number; body: Record<string, unknown> }> = []
  await withApiStubs(conversationsApi, {
    patch: (async (id, body) => { const seq = calls4.length + 10; calls4.push({ id, body: body as Record<string, unknown> }); return makeConversation(id, { title: `Task ${id}`, tags: (body as { tags?: string[] }).tags ?? [], stateChangeSeq: seq }) }) as typeof conversationsApi.patch,
  }, async () => {
    const c1 = makeConversation(1, { title: 'Task 1', tags: ['keep'], stateChangeSeq: 3 })
    const runSingle = async (mutate?: (s: ReturnType<typeof makeTestStore>) => void) => {
      const s = makeTestStore({ conversations: [c1] })
      await executeSingleArchiveWithUndo({ conversation: c1, targetArchived: true, getConversation: (id) => s.getConversationSummary(id), pushNotice: s.actions.pushNotice, t: enT })
      mutate?.(s)
      await s.getNotices().at(-1)!.action!.onAction()
      return s
    }
    await runSingle()
    assert.deepEqual(calls4.slice(0, 2), [{ id: 1, body: { tags: ['keep', ARCHIVED_TAG], expectedStateSeq: c1.stateChangeSeq } }, { id: 1, body: { tags: ['keep'], expectedStateSeq: 10 } }])

    const beforeDel = calls4.length
    const delStore = await runSingle((s) => s.updateLive((p) => ({ ...p, conversations: [] })))
    assert.ok(calls4.length === beforeDel + 1 && delStore.getNotices().at(-1)?.title === 'Cannot undo')

    const beforeFlip = calls4.length
    const flipStore = await runSingle((s) => s.updateLive((p) => ({ ...p, conversations: [makeConversation(1, { title: 'Task 1', tags: ['keep'], stateChangeSeq: 99 })] })))
    assert.ok(calls4.length === beforeFlip + 1 && flipStore.getNotices().at(-1)?.title === 'Archive state already changed')

    calls4.length = 0
    const [b1, b2] = [makeConversation(10, { title: 'Batch 10', tags: [], stateChangeSeq: 1 }), makeConversation(11, { title: 'Batch 11', tags: [], stateChangeSeq: 1 })]
    const bStore = makeTestStore({ conversations: [b1, b2] })
    let batch: ReturnType<typeof useBatchProbe>
    const Probe = () => { batch = useBatchProbe(false); return null }
    await withOverviewStoreRoot(bStore, e(Probe), async () => {
      act(() => batch.toggleBatchMode())
      act(() => batch.toggleSelect(10))
      act(() => batch.toggleSelect(11))
      await act(batch.executeBatchArchive)
      await setConvs(bStore, [b1])
      await act(async () => { await bStore.getNotices().find((n) => n.action !== undefined)!.action!.onAction() })
      assert.deepEqual(calls4.slice(2), [{ id: 10, body: { tags: [], expectedStateSeq: 10 } }])
    })
  })
})

test('批量删除确认绑定视图，过期回调不能提交，归档断线停止后续批次，普通混合来源仍可操作', async () => {
  const roots = Array.from({ length: 1001 }, (_, i) => makeConversation(i + 1, { tags: [ARCHIVED_TAG] }))
  const mixed = [makeConversation(1), makeConversation(2, { ownedBy: 'helmx' })]
  const store = makeTestStore({ conversations: roots })
  const requests: Array<{ ids: number[]; expectedArchived?: boolean }> = []
  let batch: ReturnType<typeof useBatchProbe>
  function Probe({ archived }: { archived: boolean }) {
    batch = useBatchProbe(archived)
    return null
  }
  await withFetchStub(async (_, init) => {
    const body = JSON.parse(String(init?.body))
    requests.push(body)
    store.setSseConnected(false)
    return jsonOk({ deleted: body.ids, failures: [] })
  }, () => withOverviewStoreRoot(store, e(Probe, { archived: true }), async ({ rerender }) => {
    act(() => batch.toggleBatchMode())
    act(() => batch.toggleSelect(1001))
    act(() => batch.toggleSelect(1000))
    act(() => batch.requestDeleteConfirm())
    const stale = batch.executeBatchDelete
    await setConvs(store, mixed)
    await rerender(e(Probe, { archived: false }))
    assert.ok(!batch.confirmOpen)
    await act(async () => batch.toggleSelectAll())
    act(() => batch.requestDeleteConfirm())
    assert.ok(batch.confirmOpen)
    await act(stale)
    assert.equal(requests.length, 0)
    await setConvs(store, roots)
    await rerender(e(Probe, { archived: true }))
    await act(async () => batch.toggleSelectAll())
    act(() => batch.requestDeleteConfirm())
    await act(batch.executeBatchDelete)
    assert.deepEqual(requests.map(r => [r.ids.length, r.expectedArchived]), [[1000, true]])
    assert.ok(batch.deleteDisabled)
    const notice = store.getNotices().at(-1)
    assert.equal(notice?.level, 'warning')
    assert.match(notice?.body ?? '', /1000 succeeded, 0 failed.*Not sent \(1\)/s)
    await setConvs(store, mixed)
    await rerender(e(Probe, { archived: false }))
    assert.ok(batch.deleteDisabled)
    await act(async () => store.setSseConnected(true))
    assert.ok(!batch.deleteDisabled)
    act(() => batch.toggleBatchMode())
    await act(async () => batch.toggleSelectAll())
    act(() => batch.requestDeleteConfirm())
    await act(batch.executeBatchDelete)
    assert.deepEqual(requests[1], { ids: [1, 2], expectedArchived: false, expectedSubtrees: [{ id: 1, revision: 'empty' }, { id: 2, revision: 'empty' }] })
  }))
})

test('computeDeletionImpact, ConversationConfirmDialogs, and ConversationRowActionsMenu delete confirmation', async () => {
  const convs = [
    makeConversation(1, { title: 'Root Alpha', status: 'working', pendingAskCount: 1 }),
    makeConversation(2, { title: 'Child 1', parentConversationId: 1, pendingAskCount: 0 }),
    makeConversation(3, { title: 'Grandchild', parentConversationId: 2, status: 'working', pendingAskCount: 1 }),
    makeConversation(4, { title: 'Forked Sibling', forkedFrom: { conversationId: 1 } }),
  ]
  assert.deepEqual(
    computeDeletionImpact([1, 2], convs, [{ conversationId: 1, status: 'pending' }, { conversationId: 3, status: 'pending' }], {
      1: [{ id: 'a1', conversationId: 1, kind: 'upload', name: 'x.txt', mimeType: 'text/plain', size: 10, createdAt: 1 }],
      3: [{ id: 'a2', conversationId: 3, kind: 'upload', name: 'y.txt', mimeType: 'text/plain', size: 10, createdAt: 1 }],
    }),
    { targetCount: 2, descendantCount: 1, totalConversationCount: 3, activeRunCount: 2, pendingAskCount: 2, knownArtifactCount: 2 },
  )

  await withStoreRoot(
    makeTestStore({ conversations: convs }),
    e(ConversationConfirmDialogs, { conversationId: 1, confirmAction: 'delete', onConfirmActionChange: () => {}, onConfirmReset: () => {}, onConfirmDelete: () => {} }),
    () => {
      const text = getByRole(document, 'alertdialog').textContent ?? ''
      for (const s of ['#1 Root Alpha', 'Cascade deletes 2 derived sub-conversation(s).', '2 active run(s) will be aborted.', '2 pending approval(s) will be cancelled.', 'workspace files on disk are kept']) assert.ok(text.includes(s))
    },
  )

  const [c1, c2] = [makeConversation(1, { title: 'Root task', status: 'working' }), makeConversation(2, { parentConversationId: 1, title: 'Child task' })]
  const store = makeTestStore({ conversations: [c1, c2] })
  const removeCalls: number[] = []
  const gate = deferred<{ ok: true }>()
  await withApiStubs(conversationsApi, { remove: ((id: number) => { removeCalls.push(id); return gate.promise }) as typeof conversationsApi.remove }, async () => {
    await withStoreRoot(store, e(React.Fragment, null, e(ConversationRowActionsMenu, { conversation: c1, enableDelete: true }), e(ToastOverlay)), async ({ host }) => {
      await openRowMenuAndClick(host, 'Delete conversation')
      const dialog = getByRole(document, 'alertdialog')
      const impact = mustQuery<HTMLElement>(dialog, '.delete-impact-summary').textContent ?? ''
      for (const s of ['Target: #1 Root task', 'Cascade deletes 1 derived sub-conversation(s)', '1 active run(s) will be aborted', 'workspace files on disk are kept']) assert.ok(impact.includes(s))
      await actClick(buttonByText(dialog, 'Delete conversation')!); await flushMicrotasks()
      assert.deepEqual(removeCalls, [1])
      await act(async () => { gate.resolve({ ok: true }); await flushMicrotasks() })
      const feedback = mustQuery<HTMLElement>(host, '.toast-item')
      assert.deepEqual([feedback.dataset.level, feedback.dataset.compact, feedback.textContent], ['success', 'true', 'Conversation #1 deleted'])
      assert.ok(feedback.querySelector('.lucide-check') && !feedback.querySelector('button'))
    })
  })
})

test('GlobalNotices shows offline/reconnecting/manual Reconnect now and leaves silently once resumed', async () => {
  patchSseClientTimings({ idleTimeoutMs: 30_000, reconnectBaseMs: 2_000, reconnectCapMs: 2_000, reconnectJitterMs: 0 })
  localStorage.setItem('helmx:token', 'tok-conn')
  let eventsCalls = 0
  const secondGate = deferred<void>()
  let firstStream: ReturnType<typeof controlledEventStream> | undefined
  try {
    await withFetchStub(async (input, init) => {
      const url = String(input)
      if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
      if (url.startsWith('/api/events')) {
        if (++eventsCalls === 1) {
          firstStream = controlledEventStream(init?.signal)
          firstStream.send(makeSnapshotFrame({ bootId: 'b1', seq: 1 }))
          return new Response(firstStream.stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        await secondGate.promise
        const s2 = controlledEventStream(init?.signal)
        s2.send(`event: resumed\ndata: ${JSON.stringify({ bootId: 'b1', seq: 1, headSeq: 1 })}\n\n`)
        return new Response(s2.stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return jsonOk([])
    }, async () => {
      await withMountedRoot(e(HelmxStoreProvider, null, e(GlobalNotices, { connectionDelayMs: 30 })), async ({ host }) => {
        await waitForCondition(() => eventsCalls === 1, 5_000, 10); await flushMacrotask(10)
        assert.ok(host.querySelector('[data-notice="reconnecting"]') === null)
        await act(async () => { firstStream?.end() })
        await waitForCondition(() => host.querySelector('[data-notice="reconnecting"]') !== null, 5_000, 10)
        const banner = mustQuery<HTMLElement>(host, '[data-notice="reconnecting"]')
        assert.equal(banner.getAttribute('data-notice'), 'reconnecting')
        await actClick(mustQuery<HTMLButtonElement>(banner, '.global-notice-actions button'))
        await waitForCondition(() => eventsCalls === 2, 5_000, 10)
        await act(async () => { secondGate.resolve() })
        await waitForCondition(() => host.querySelector('[data-notice="reconnecting"]') === null, 5_000, 10)
        await flushMacrotask(20)
        assert.ok(host.querySelector('[data-notice="reconnecting"]') === null && !host.textContent?.includes('restored'))
      })
    })
  } finally { localStorage.removeItem('helmx:token') }
})

test('ConversationPaneError, diagnoseTurnError & TurnErrorNotice, conversationsApi.continue CAS, and per-conversation timeline locks', async () => {
  const retryGate = deferred<void>()
  let retryCalls = 0
  const errStore = makeTestStore({ sseConnected: false, primaryTarget: { kind: 'conversation', conversationId: 9 } })
  await withStoreRoot(errStore, e(ConversationPaneError, { conversationId: 9, detailError: 'HTTP 404 not_found', onRetry: async () => { retryCalls += 1; await retryGate.promise } }), async ({ host }) => {
    assert.ok(host.textContent?.includes('This conversation may have been deleted.'))
    const [retryBtn, backBtn] = [buttonByText(host, 'Retry')!, buttonByText(host, 'Back to overview')!]
    await actClick(retryBtn); await actClick(retryBtn)
    assert.ok(retryCalls === 1 && retryBtn.disabled && backBtn.disabled)
    await act(async () => { retryGate.resolve(); await flushMicrotasks() })
    assert.equal(retryBtn.disabled, false)
    await actClick(backBtn)
    assert.deepEqual(errStore.getNavSlice().primaryTarget, { kind: 'overview' })
  })

  assert.equal(diagnoseTurnError({ lastError: '401 invalid_api_key', nodeId: 'local' }).suggestedAction?.kind, 'open_models')
  assert.equal(diagnoseTurnError({ lastError: 'context_length_exceeded', nodeId: 'local' }).suggestedAction?.kind, 'compact_context')
  assert.equal(diagnoseTurnError({ lastError: '429 rate_limit exceeded', nodeId: 'local' }).suggestedAction?.kind, 'switch_model')
  assert.deepEqual(diagnoseTurnError({ lastError: 'node_offline: remote down', nodeId: 'gpu-1' }).suggestedAction, { kind: 'inspect_node', nodeId: 'gpu-1' })

  const compactCalls: Array<{ id: number; instructions?: string; opts?: { expectedStateSeq?: number } }> = []
  const errConv = makeConversation(1, { status: 'error', lastError: 'context_length_exceeded: 200k tokens', stateChangeSeq: 7 })
  const noticeStore = makeTestStore()
  await withApiStubs(conversationsApi, { compact: (async (id: number, instructions?: string, opts?: { expectedStateSeq?: number }) => { compactCalls.push({ id, instructions, opts }); return { queued: true } }) as unknown as typeof conversationsApi.compact }, async () => {
    await withStoreRoot(noticeStore, e(TurnErrorNotice, { conversation: errConv, editTarget: undefined, onRequestEdit: () => {}, onContinueTurn: async () => {}, onClearTurnError: async () => {} }), async ({ host }) => {
      assert.ok(host.textContent?.includes('context_length_exceeded: 200k tokens') && host.textContent?.includes('Context exceeded the model window limit'))
      await actClick(buttonByText(host, 'Compact context')!); await flushMicrotasks()
      assert.deepEqual(compactCalls, [{ id: 1, instructions: undefined, opts: { expectedStateSeq: 7 } }])
      assert.ok(noticeStore.getNotices().some((n) => n.title === 'Compaction submitted'))
    })
  })

  const reqs: Array<{ url: string; method: string; body: string | undefined }> = []
  await withFetchStub(async (input, init) => {
    reqs.push({ url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined })
    return reqs.length === 3 ? jsonOk({ error: { code: 'state_seq_conflict', message: 'stale seq' } }, 409) : jsonOk({ status: 'accepted', submissionId: reqs.length }, 202)
  }, async () => {
    assert.deepEqual(await conversationsApi.continue(12, { wait: true, expectedStateSeq: 9 }), { status: 'accepted', submissionId: 1 })
    assert.deepEqual(await conversationsApi.continue(12), { status: 'accepted', submissionId: 2 })
    await assert.rejects(() => conversationsApi.continue(12, { expectedStateSeq: 4 }), (err: unknown) => err instanceof ApiClientError && err.status === 409 && err.code === 'state_seq_conflict')
  })
  assert.deepEqual(reqs, [
    { url: '/api/conversations/12/continue?wait=true', method: 'POST', body: JSON.stringify({ expectedStateSeq: 9 }) },
    { url: '/api/conversations/12/continue', method: 'POST', body: undefined },
    { url: '/api/conversations/12/continue', method: 'POST', body: JSON.stringify({ expectedStateSeq: 4 }) },
  ])

  const cGates = new Map<number, ReturnType<typeof deferred<{ status: 'accepted'; submissionId: number }>>>()
  const pGates = new Map<number, ReturnType<typeof deferred<ConversationSummary>>>()
  const cCalls: Array<{ id: number; seq?: number }> = []
  const pCalls: Array<{ id: number; body: Record<string, unknown> }> = []
  const [conv1, conv2] = [makeConversation(1, { status: 'error', stateChangeSeq: 3 }), makeConversation(2, { status: 'error', stateChangeSeq: 8 })]
  let actionsRef: ReturnType<typeof useTimelineEntryActions> | null = null
  const Probe = ({ conv }: { conv: ConversationSummary }) => { actionsRef = useTimelineEntryActions(conv, () => {}); return null }
  await withApiStubs(conversationsApi, {
    continue: ((id: number, opts?: { expectedStateSeq?: number }) => { cCalls.push({ id, seq: opts?.expectedStateSeq }); const g = deferred<{ status: 'accepted'; submissionId: number }>(); cGates.set(id, g); return g.promise }) as typeof conversationsApi.continue,
    patch: ((id: number, body: Record<string, unknown>) => { pCalls.push({ id, body }); const g = deferred<ConversationSummary>(); pGates.set(id, g); return g.promise }) as typeof conversationsApi.patch,
  }, async () => {
    await withStoreRoot(makeTestStore({ conversations: [conv1, conv2] }), e(Probe, { conv: conv1 }), async ({ rerender }) => {
      const [p1c, p1cD, p1e, p1eD] = [actionsRef!.continueTurn(), actionsRef!.continueTurn(), actionsRef!.clearTurnError(), actionsRef!.clearTurnError()]
      assert.deepEqual(cCalls, [{ id: 1, seq: 3 }])
      assert.deepEqual(pCalls, [{ id: 1, body: { clearError: true, expectedStateSeq: 3 } }])
      await rerender(e(Probe, { conv: conv2 }))
      const [p2c, p2e] = [actionsRef!.continueTurn(), actionsRef!.clearTurnError()]
      assert.deepEqual(cCalls, [{ id: 1, seq: 3 }, { id: 2, seq: 8 }])
      assert.deepEqual(pCalls, [{ id: 1, body: { clearError: true, expectedStateSeq: 3 } }, { id: 2, body: { clearError: true, expectedStateSeq: 8 } }])
      cGates.get(1)!.resolve({ status: 'accepted', submissionId: 1 }); cGates.get(2)!.resolve({ status: 'accepted', submissionId: 2 })
      pGates.get(1)!.resolve(conv1); pGates.get(2)!.resolve(conv2)
      await Promise.all([p1c, p1cD, p1e, p1eD, p2c, p2e])
    })
  })
})

test('ToastOverlay Escape, non-focus-stealing, custom action rejection, and modal Drawer Dialog integration', async () => {
  const store1 = makeTestStore({ notices: [] })
  const input = document.createElement('input'); document.body.appendChild(input); input.focus()
  try {
    await withStoreRoot(store1, e(ToastOverlay), async ({ host }) => {
      await act(async () => { store1.pushNotice({ type: 'notification', level: 'info', title: 'Archived', action: { label: 'Undo', onAction: () => {} } }) })
      assert.ok(document.activeElement === input && mustQuery(host, '.toast-item').getAttribute('data-swipe-ignore') === 'true')
      const closeBtn = mustQuery<HTMLButtonElement>(host, '.toast-close-btn')
      act(() => closeBtn.focus())
      await actKey(closeBtn, 'Escape')
      assert.equal(store1.getNotices().length, 0)
    })
  } finally { input.remove() }

  const store2 = makeTestStore({ notices: [] })
  await withStoreRoot(store2, e(ToastOverlay), async ({ host }) => {
    await act(async () => { store2.pushNotice({ type: 'notification', level: 'info', tag: 'custom-op', title: 'Archived', action: { label: 'Undo', onAction: async () => { throw new Error('upstream CAS mismatch') } } }) })
    await actClick(mustQuery<HTMLButtonElement>(host, '.toast-custom-action-btn')); await flushMicrotasks()
    const notices = store2.getNotices()
    assert.ok(notices.length === 1 && notices[0]?.level === 'error' && notices[0]?.title === '"Undo" failed' && notices[0]?.body === 'upstream CAS mismatch')
  })

  const store3 = makeTestStore({ notices: [] })
  let mountCount = 0; let undoCount = 0; let pendingUndoGate: ReturnType<typeof deferred<void>> | null = null
  function DrawerHarness() {
    const [open, setOpen] = React.useState(false)
    const [confirm, setConfirm] = React.useState(false)
    const [shellEl, setShellEl] = React.useState<HTMLDivElement | null>(null)
    const [drawerEl, setDrawerEl] = React.useState<HTMLElement | null>(null)
    const hostRef = React.useRef<HTMLDivElement | null>(null)
    if (!hostRef.current) { hostRef.current = document.createElement('div'); hostRef.current.className = 'helmx-toast-portal-host' }
    const toastHost = hostRef.current
    const assignDrawer = React.useCallback((element: HTMLElement | null) => {
      if (element) element.appendChild(toastHost)
      setDrawerEl(element)
    }, [toastHost])
    useIsomorphicLayoutEffect(() => {
      const target = open && drawerEl ? drawerEl : shellEl
      if (target && toastHost.parentElement !== target) target.appendChild(toastHost)
      return () => { if (open && shellEl && toastHost.parentElement !== shellEl) shellEl.appendChild(toastHost) }
    }, [open, drawerEl, shellEl, toastHost])
    React.useEffect(() => { mountCount += 1; return () => { toastHost.remove() } }, [toastHost])
    return e('div', { ref: setShellEl, className: 'test-drawer-shell' },
      e('main', { id: 'helmx-main', 'aria-hidden': open || undefined, inert: open || undefined }, e('button', { type: 'button', className: 'main-action-btn', onClick: () => setOpen(true) }, 'Open')),
      e(Dialog, { open, onOpenChange: setOpen }, e(DialogPortal, { container: shellEl ?? undefined }, e(DialogOverlay, { className: 'sidebar-backdrop' }),
        e(DialogContent, { asChild: true, 'aria-modal': true, onOpenAutoFocus: (ev: Event) => { ev.preventDefault(); drawerEl?.focus({ preventScroll: true }) } },
          e('aside', { ref: assignDrawer, className: 'helmx-sidebar', tabIndex: -1 },
            e(DialogTitle, { className: 'helmx-sr-only' }, 'Navigation'),
            e('button', { type: 'button', className: 'drawer-first-btn' }, 'First'),
            e('button', { type: 'button', className: 'drawer-confirm-btn', onClick: () => setConfirm(true) }, 'Review'),
            e('button', { type: 'button', className: 'drawer-close-btn', onClick: () => setOpen(false) }, 'Close'))))),
      e(ConfirmDialog, { open: confirm, onOpenChange: setConfirm, title: 'Confirm', description: 'Review', onConfirm: () => {} }),
      createPortal(e(ToastOverlay, { container: open ? drawerEl : shellEl }), toastHost))
  }

  await withStoreRoot(store3, e(DrawerHarness), async ({ host }) => {
    const mainEl = mustQuery<HTMLElement>(host, 'main#helmx-main')
    const openBtn = mustQuery<HTMLButtonElement>(host, '.main-action-btn')
    await act(async () => { store3.pushNotice({ type: 'notification', level: 'info', tag: 'pre-drawer', title: 'Archived conversation', action: { label: 'Undo', onAction: () => { undoCount += 1 } } }) })
    const overlayBefore = mustQuery<HTMLElement>(host, '[data-helmx-toast-overlay]')
    await actClick(openBtn); await flushMicrotasks()

    const overlay = mustQuery<HTMLElement>(host, '[data-helmx-toast-overlay]')
    const drawer = mustQuery<HTMLElement>(host, 'aside.helmx-sidebar')
    assert.ok(mountCount === 1 && host.querySelectorAll('[data-helmx-toast-overlay]').length === 1 && overlay === overlayBefore)
    assert.ok(drawer.getAttribute('role') === 'dialog' && drawer.getAttribute('aria-modal') === 'true' && mainEl.getAttribute('aria-hidden') === 'true' && mainEl.hasAttribute('inert'))
    assert.ok(overlay.getAttribute('aria-hidden') === null && !overlay.hasAttribute('inert') && overlay.getAttribute('aria-live') === 'polite' && document.body.style.pointerEvents === 'none')

    const [firstBtn, undoBtn, closeBtn] = [mustQuery<HTMLButtonElement>(drawer, '.drawer-first-btn'), mustQuery<HTMLButtonElement>(overlay, '.toast-custom-action-btn'), mustQuery<HTMLButtonElement>(overlay, '.toast-close-btn')]
    act(() => closeBtn.focus())
    assert.ok(document.activeElement === closeBtn)
    assert.equal((await actKey(closeBtn, 'Tab')).defaultPrevented, true); assert.ok(document.activeElement === firstBtn)
    assert.equal((await actKey(firstBtn, 'Tab', { shiftKey: true })).defaultPrevented, true); assert.ok(document.activeElement === closeBtn)

    await act(async () => { undoBtn.focus() })
    assert.equal((await actKey(undoBtn, 'Escape')).defaultPrevented, true)
    assert.ok(store3.getNotices().length === 0 && drawer.getAttribute('data-state') === 'open' && document.activeElement === drawer)
    assert.equal((await actKey(drawer, 'Escape')).defaultPrevented, true)
    assert.ok(host.querySelector('aside.helmx-sidebar') === null)

    await actClick(openBtn); await flushMicrotasks()
    await act(async () => { store3.pushNotice({ type: 'notification', level: 'info', tag: 'in-drawer', title: 'Archived in drawer', action: { label: 'Undo', onAction: () => { pendingUndoGate = deferred<void>(); undoCount += 1; return pendingUndoGate.promise } } }) })
    const [drawer2, undoBtn2] = [mustQuery<HTMLElement>(host, 'aside.helmx-sidebar'), mustQuery<HTMLButtonElement>(host, '.toast-custom-action-btn')]
    await act(async () => { undoBtn2.focus() }); await actClick(undoBtn2); assert.equal(undoCount, 1)
    assert.equal((await actKey(undoBtn2, 'Escape')).defaultPrevented, true)
    assert.ok(store3.getNotices().length === 1 && drawer2.getAttribute('data-state') === 'open')
    const review = mustQuery<HTMLButtonElement>(drawer2, '.drawer-confirm-btn')
    await act(async () => { review.focus() })
    await actClick(review)
    const confirm = mustQuery<HTMLElement>(document.body, '[role="alertdialog"]')
    const overlay2 = mustQuery<HTMLElement>(drawer2, '.toast-overlay')
    assert.ok(overlay2.hidden && undoBtn2.disabled && undoCount === 1)
    await actKey(confirm, 'Escape')
    assert.ok(!overlay2.hidden && undoBtn2.disabled && undoCount === 1)
    await waitForCondition(() => document.activeElement === review)
    await act(async () => { pendingUndoGate!.resolve(); await flushMicrotasks() })
    assert.ok(store3.getNotices().length === 0 && document.activeElement === review)

    const backdrop = mustQuery<HTMLElement>(host, '.sidebar-backdrop')
    await actPointerDown(backdrop)
    await actClick(backdrop)
    assert.ok(host.querySelector('aside.helmx-sidebar') === null && !mainEl.hasAttribute('inert') && mountCount === 1)
  })
})
