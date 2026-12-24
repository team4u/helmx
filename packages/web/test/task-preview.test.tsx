import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { act } from 'react'
import type { ScreenSpec } from '@helmx/protocol/browser'
import type { QualifiedUiSpec } from '../src/lib/types.js'
import { makeConversation, makeConversationDetail, makeAssistantEntry, makeTestStore, makeUserEntry } from './helpers/fixtures.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { resolveTaskPreview } from '../src/shell/task-preview-model.js'

ensureHappyDom()
const { withStoreRoot } = await import('./helpers/host-store.js')
const { TaskPreview } = await import('../src/shell/TaskPreview.js')

afterEach(() => resetHappyDom())

test('task preview capabilities follow the declared screen item and workbench panel', () => {
  const screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>> = [{
    pluginId: 'custom:tasks', spec: {
      id: 'queue', label: { en: 'Queue' }, client: { module: 'queue.tsx', export: 'Queue' },
      activityPreview: { export: 'QueuePreview', screenParam: 'job', workbenchPanel: 'running' },
    },
  }]
  const queue = { kind: 'screen', pluginId: 'custom:tasks', screenId: 'queue' } as const
  assert.equal(Boolean(resolveTaskPreview(queue, screens)), false)
  assert.equal(Boolean(resolveTaskPreview({ ...queue, pluginId: 'other', params: { job: '7' } }, screens)), false)
  assert.equal(Boolean(resolveTaskPreview({ ...queue, params: { job: '7' } }, screens)), true)
  assert.equal(Boolean(resolveTaskPreview({ kind: 'workbench', tab: 'artifacts' }, screens)), false)
  assert.deepEqual(resolveTaskPreview({ kind: 'workbench', tab: 'plugin:custom:tasks/running', params: { job: '7' } }, screens), {
    pluginId: 'custom:tasks', clientRef: { module: 'queue.tsx', export: 'QueuePreview' }, props: { surface: 'workbench', params: { job: '7' } },
  })
})

test('conversation preview follows streamed text, real tool counts, waiting, completion, and errors', async () => {
  const working = makeConversation(1, { status: 'working', lastEntryId: 1, runStartedAt: Date.now() - 5000 })
  const input = makeUserEntry('Do the work', { id: 1 })
  const store = makeTestStore({ conversations: [working], conversationDetails: { 1: makeConversationDetail({ ...working, entries: [input] }) } })
  try {
    await withStoreRoot(store, <TaskPreview target={{ kind: 'conversation', conversationId: 1 }} />, async ({ container }) => {
      assert.match(container.textContent ?? '', /Running/)
      assert.doesNotMatch(container.textContent ?? '', /Tool calls finished/)
      await act(async () => store.updateLive((state) => ({ ...state, conversationLives: { 1: {
        conversationId: 1, text: 'Streamed reply', updatedAt: Date.now(), tools: [{ callId: 'read', toolName: 'read', status: 'done' }],
      } } })))
      assert.match(container.querySelector('[aria-label="Latest reply"]')?.textContent ?? '', /Streamed reply/)
      assert.match(container.textContent ?? '', /Tool calls finished 1\/1/)
      assert.ok(container.querySelector('[aria-label="Elapsed"]'))
      await act(async () => store.updateLive((state) => ({ ...state, conversations: [{ ...working, status: 'blocked', pendingAskCount: 1 }] })))
      assert.match(container.textContent ?? '', /Waiting for approval/)
      const done = { ...working, status: 'done' as const, lastEntryId: 2, completionSeq: 1 }
      await act(async () => store.updateLive((state) => ({
        ...state, conversations: [done], conversationLives: {},
        conversationDetails: { 1: makeConversationDetail({ ...done, entries: [input, makeAssistantEntry('Final reply', { id: 2 })] }) },
      })))
      assert.match(container.textContent ?? '', /Completed.*Final reply/)
      assert.doesNotMatch(container.textContent ?? '', /Streamed reply|Tool calls finished/)
      await act(async () => store.updateLive((state) => ({ ...state, conversations: [{ ...done, status: 'error', lastError: 'Network unavailable' }] })))
      assert.match(container.textContent ?? '', /Failed.*Network unavailable/)
    })
  } finally { store.dispose() }
})

test('page previews are inert and use the supplied summary without opening the page', async () => {
  const store = makeTestStore()
  try {
    const target = { kind: 'screen', pluginId: 'custom:tasks', screenId: 'queue' } as const
    await withStoreRoot(store, <TaskPreview target={target} summary="Three jobs pending" />, ({ container }) => {
      assert.equal(container.querySelector('[inert]')?.textContent, 'Three jobs pending')
    })
  } finally { store.dispose() }
})

test('visible cards share a compact tail, preserve unread and cancel on last unmount', async () => {
  const { coreRpc } = await import('../src/lib/api.js')
  const call = vi.spyOn(coreRpc, 'call').mockImplementation(() => new Promise<never>(() => {}))
  const conversation = makeConversation(1, { lastEntryId: 12, unread: true })
  const store = makeTestStore({ conversations: [conversation] })
  const target = { kind: 'conversation', conversationId: 1 } as const
  try {
    await withStoreRoot(store, <><TaskPreview target={target} /><TaskPreview target={target} /></>, async () => {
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

test('compact replies stay local to previews and a failed refresh falls back to the summary', async () => {
  const { coreRpc } = await import('../src/lib/api.js')
  const conversation = makeConversation(1, { lastEntryId: 5, status: 'done' })
  const detail = makeConversationDetail({ ...conversation, entries: [makeAssistantEntry('Compact reply', { id: 5 })] })
  const call = vi.spyOn(coreRpc, 'call').mockResolvedValueOnce(detail).mockRejectedValueOnce(new Error('offline'))
  const store = makeTestStore({ conversations: [conversation] })
  try {
    await withStoreRoot(store, <TaskPreview target={{ kind: 'conversation', conversationId: 1 }} summary="Review pending" />, async ({ container }) => {
      assert.match(container.textContent ?? '', /Compact reply/)
      assert.equal(store.zustand.getState().live.conversationDetails[1], undefined)
      await act(async () => store.updateLive((state) => ({ ...state, conversations: [{ ...conversation, lastEntryId: 6 }] })))
      assert.match(container.textContent ?? '', /Review pending/)
      assert.doesNotMatch(container.textContent ?? '', /Compact reply|offline/)
    })
  } finally {
    call.mockRestore()
    store.dispose()
  }
})
