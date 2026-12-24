import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act } from 'react'
import type { ScreenSpec } from '@helmx/protocol/browser'
import type { QualifiedUiSpec } from '../src/lib/types.js'
import { makeConversation, makeConversationDetail, makeAssistantEntry, makeTestStore, makeUserEntry } from './helpers/fixtures.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { supportsMiniTask, resolveMiniTaskPreview } from '../src/shell/mini-task-model.js'

ensureHappyDom()
const { withStoreRoot } = await import('./helpers/host-store.js')
const { MiniTaskContent } = await import('../src/shell/MiniTaskContent.js')

afterEach(() => resetHappyDom())

test('mini task capabilities follow the declared screen item and workbench panel', () => {
  const screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>> = [{
    pluginId: 'custom:tasks', spec: {
      id: 'queue', label: { en: 'Queue' }, client: { module: 'queue.tsx', export: 'Queue' },
      activityPreview: { export: 'QueuePreview', screenParam: 'job', workbenchPanel: 'running' },
    },
  }]
  const queue = { kind: 'screen', pluginId: 'custom:tasks', screenId: 'queue' } as const
  assert.equal(supportsMiniTask({ kind: 'conversation', conversationId: 3 }, []), true)
  assert.equal(supportsMiniTask(queue, screens), false)
  assert.equal(supportsMiniTask({ ...queue, pluginId: 'other', params: { job: '7' } }, screens), false)
  assert.equal(supportsMiniTask({ ...queue, params: { job: '7' } }, screens), true)
  assert.equal(supportsMiniTask({ kind: 'workbench', tab: 'artifacts' }, screens), false)
  assert.deepEqual(resolveMiniTaskPreview({ kind: 'workbench', tab: 'plugin:custom:tasks/running', params: { job: '7' } }, screens), {
    pluginId: 'custom:tasks', clientRef: { module: 'queue.tsx', export: 'QueuePreview' }, props: { surface: 'workbench', params: { job: '7' } },
  })
})

test('conversation preview follows streamed text, real tool counts, waiting, completion, and errors', async () => {
  const working = makeConversation(1, { status: 'working', lastEntryId: 1, runStartedAt: Date.now() - 5000 })
  const input = makeUserEntry('Do the work', { id: 1 })
  const store = makeTestStore({ conversations: [working], conversationDetails: { 1: makeConversationDetail({ ...working, entries: [input] }) } })
  try {
    await withStoreRoot(store, <MiniTaskContent target={{ kind: 'conversation', conversationId: 1 }} />, async ({ container }) => {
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
