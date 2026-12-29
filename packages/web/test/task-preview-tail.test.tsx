import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { act } from 'react'
import { makeConversation, makeConversationDetail, makeAssistantEntry, makeTestStore } from './helpers/fixtures.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

ensureHappyDom()
const { withStoreRoot } = await import('./helpers/host-store.js')
const { useTaskPreviewTail } = await import('../src/shell/task-preview-tail.js')

afterEach(() => resetHappyDom())

function Tail() {
  const entries = useTaskPreviewTail(1)
  return <span>{entries.at(-1)?.id}</span>
}

test('assistant activity readers share a compact tail, preserve unread and cancel on last unmount', async () => {
  const { coreRpc } = await import('../src/lib/api.js')
  const call = vi.spyOn(coreRpc, 'call').mockImplementation(() => new Promise<never>(() => {}))
  const conversation = makeConversation(1, { lastEntryId: 12, unread: true })
  const store = makeTestStore({ conversations: [conversation] })
  try {
    await withStoreRoot(store, <><Tail /><Tail /></>, async () => {
      assert.equal(call.mock.calls.length, 1)
      assert.deepEqual(call.mock.calls[0]?.[1], { conversationId: 1, limit: 8, view: 'compact' })
      assert.equal(call.mock.calls[0]?.[2]?.signal?.aborted, false)
      assert.equal(store.zustand.getState().summaryById.get(1)?.unread, true)
      await act(async () => store.updateLive((state) => ({ ...state, conversations: [{ ...conversation, lastEntryId: 13 }] })))
      assert.equal(call.mock.calls[0]?.[2]?.signal?.aborted, true)
      assert.equal(call.mock.calls.length, 2)
    })
    assert.equal(call.mock.calls[1]?.[2]?.signal?.aborted, true)
  } finally {
    call.mockRestore()
    store.dispose()
  }
})

test('a quiet review longer than the compact window still locates the public result and rejects a stale page', async () => {
  const { coreRpc } = await import('../src/lib/api.js')
  const { resolveUnreadFinalResultTarget } = await import('../src/overview/overview-actions-model.js')
  const conversation = makeConversation(1, { lastEntryId: 53, status: 'done', unread: true, quiet: true })
  const detail = makeConversationDetail({ ...conversation, entries: [makeAssistantEntry('Public reply', { id: 5 })] })
  const call = vi.spyOn(coreRpc, 'call').mockResolvedValue(detail)
  const store = makeTestStore({ conversations: [conversation] })
  try {
    await withStoreRoot(store, <Tail />, async ({ container }) => {
      assert.deepEqual(call.mock.calls[0]?.[1], { conversationId: 1, view: 'dialogue', turns: 1 })
      assert.equal(container.textContent, '5')
      assert.equal(resolveUnreadFinalResultTarget(conversation, detail).highlightEntryId, 5)
      await act(async () => store.updateLive(s => ({ ...s, conversations: [{ ...conversation, lastEntryId: 54 }] })))
      assert.equal(container.textContent, '')
    })
  } finally { call.mockRestore(); store.dispose() }
})

test('after restart a compact window of quiet entries still resolves the previous public result', async () => {
  const { coreRpc } = await import('../src/lib/api.js')
  const { resultPreview } = await import('../src/assistant/result-preview.js')
  const conversation = makeConversation(1, { lastEntryId: 53, status: 'done', unread: true })
  const hidden = makeConversationDetail({ ...conversation, entries: Array.from({ length: 8 }, (_, i) => ({ ...makeAssistantEntry('Private', { id: 46 + i }), quiet: true as const })) })
  const reply = makeConversationDetail({ ...conversation, entries: [makeAssistantEntry('Public', { id: 5 })] })
  const call = vi.spyOn(coreRpc, 'call').mockResolvedValueOnce(hidden).mockResolvedValueOnce(reply)
  const store = makeTestStore({ conversations: [conversation], conversationDetails: { 1: hidden } })
  function Preview() {
    const result = resultPreview({ source: conversation }, useTaskPreviewTail(1))
    return <span>{result?.entryId} {result?.text}</span>
  }
  try {
    await withStoreRoot(store, <Preview />, async ({ container }) => {
      assert.deepEqual(call.mock.calls[1]?.[1], { conversationId: 1, view: 'dialogue', turns: 1 })
      assert.equal(container.textContent, '5 Public')
    })
  } finally { call.mockRestore(); store.dispose() }
})

test('compact replies stay local and a failed refresh clears stale entries', async () => {
  const { coreRpc } = await import('../src/lib/api.js')
  const conversation = makeConversation(1, { lastEntryId: 5, status: 'done' })
  const detail = makeConversationDetail({ ...conversation, entries: [makeAssistantEntry('Compact reply', { id: 5 })] })
  const call = vi.spyOn(coreRpc, 'call').mockResolvedValueOnce(detail).mockResolvedValueOnce(detail).mockRejectedValueOnce(new Error('offline'))
  const store = makeTestStore({ conversations: [conversation] })
  try {
    await withStoreRoot(store, <Tail />, async ({ container }) => {
      assert.equal(container.textContent, '5')
      assert.equal(store.zustand.getState().live.conversationDetails[1], undefined)
      for (const lastEntryId of [6, 7]) {
        await act(async () => store.updateLive(state => ({ ...state, conversations: [{ ...conversation, lastEntryId }] })))
        assert.equal(container.textContent, '')
      }
      assert.equal(call.mock.calls.length, 3)
    })
  } finally {
    call.mockRestore()
    store.dispose()
  }
})
