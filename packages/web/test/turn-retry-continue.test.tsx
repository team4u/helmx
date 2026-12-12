/**
 * Frontend regression tests for in-place turn continuation retry ("立即重试") and TurnErrorNotice.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import type { AssistantTurn, EditRequestTarget } from '../src/conversation/timeline-model.js'
import { actClick, ensureHappyDom, flushMicrotasks, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const { conversationsApi, ApiClientError } = await import('../src/lib/api.js')
const { buildTimelineItems } = await import('../src/conversation/timeline-model.js')
const e = React.createElement

const makeConv = (overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(
    1,
    { title: 'Retry Test Conversation', cwd: '/tmp/work', model: 'faux/faux-1', thinkingLevel: 'off', ...overrides },
  )

const assistantEntry = (
  id: string,
  provider: string,
  model: string,
  blocks: unknown[],
  stopReason: 'stop' | 'toolUse' | 'error' | 'aborted' | 'deferred' = 'stop',
): ConversationEntry => ({
  id,
  kind: 'pi.assistant',
  createdAt: 2000,
  model: [{ role: 'assistant', provider, model, content: blocks, timestamp: 2000, stopReason }],
})

function collectTurnTextAndTools(turn: AssistantTurn) {
  const texts: string[] = []
  const thinking: string[] = []
  const toolNames: string[] = []
  for (const seg of turn.segments) {
    if (seg.kind === 'text') texts.push(seg.text)
    else if (seg.kind === 'tool') toolNames.push(seg.tool.toolName)
    else if (seg.kind === 'step-group') {
      for (const step of seg.steps) {
        if (step.kind === 'thinking') thinking.push(step.thinking.text)
        else if (step.kind === 'tool') toolNames.push(step.tool.toolName)
      }
    }
  }
  return { texts, thinking, toolNames }
}

const timelineEl = (
  conv: ConversationSummary,
  entries: ConversationEntry[],
  onRequestEdit: (target: EditRequestTarget) => void = () => {},
) => {
  const store = makeTestStore({
    conversations: [conv],
    conversationDetails: { 1: { ...conv, entries } },
    locale: 'en',
  })
  return {
    store,
    element: e(
      HostStoreProviders,
      { value: store },
      e(ConversationTimeline, { conversation: conv, detailEntries: entries, onRequestEdit }),
    ),
  }
}

afterEach(() => {
  resetHappyDom()
})

test('TurnErrorNotice clicks call conversationsApi.continue without rewind; editTarget optional; Regenerate keeps replaceFromEntryId', async () => {
  const origContinue = conversationsApi.continue
  const origSubmit = conversationsApi.submitInput
  const continueCalls: number[] = []
  const submitCalls: Array<{ id: number; body: unknown }> = []
  conversationsApi.continue = (async (id: number) => {
    continueCalls.push(id)
    return { submissionId: '701' }
  }) as typeof conversationsApi.continue
  conversationsApi.submitInput = (async (id: number, body: unknown) => {
    submitCalls.push({ id, body })
    return { submissionId: '702' }
  }) as typeof conversationsApi.submitInput

  const errorConv = makeConv({ status: 'error', lastError: 'model_error: network reset' })
  const entriesWithHuman: ConversationEntry[] = [
    { id: '10', kind: 'helmx.input', data: { text: 'Investigate bug', origin: 'human' } },
    assistantEntry(
      '11',
      'faux',
      'm1',
      [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }],
      'toolUse',
    ),
    {
      id: '12',
      kind: 'pi.tool-result',
      model: [{
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'file.ts' }],
        isError: false,
      }],
    },
  ]
  const editRequests: EditRequestTarget[] = []

  try {
    const view1 = timelineEl(errorConv, entriesWithHuman, (t) => editRequests.push(t))
    await withMountedRoot(view1.element, async ({ host, rerender }) => {
      const retryBtn =
        host.querySelector<HTMLButtonElement>('button[aria-label="Continue retrying from the current progress"]')!
      const editBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit and resend the latest message"]')!
      assert.ok(retryBtn !== null && editBtn !== null)

      await actClick(retryBtn)
      await flushMicrotasks()
      assert.deepEqual(continueCalls, [1])
      assert.deepEqual(submitCalls, [])

      await actClick(editBtn)
      assert.equal(editRequests.length, 1)
      assert.equal(editRequests[0]!.entryId, 10)
      assert.equal(editRequests[0]!.text, 'Investigate bug')
      assert.deepEqual(continueCalls, [1])

      const view2 = timelineEl(errorConv, [
        { id: '10', kind: 'helmx.input', data: { text: 'Old pre-compaction msg', origin: 'human' } },
        { id: '20', kind: 'pi.compaction', data: { summary: 'compacted' } },
        { id: '21', kind: 'helmx.input', data: { text: 'Agent trigger', origin: 'agent' } },
      ])
      await rerender(view2.element)
      const retryNoEdit =
        host.querySelector<HTMLButtonElement>('button[aria-label="Continue retrying from the current progress"]')!
      assert.ok(retryNoEdit !== null &&
        host.querySelector('button[aria-label="Edit and resend the latest message"]') === null)
      await actClick(retryNoEdit)
      await flushMicrotasks()
      assert.deepEqual(continueCalls, [1, 1])

      conversationsApi.continue = (async () => {
        throw new Error('503 service unavailable')
      }) as typeof conversationsApi.continue
      await actClick(retryNoEdit)
      await flushMicrotasks()
      assert.equal(view2.store.getNotices().length, 1)
      assert.equal(view2.store.getNotices()[0]!.level, 'error')
      assert.equal(view2.store.getNotices()[0]!.title, 'Retry failed')
      assert.ok(view2.store.getNotices()[0]!.body?.includes('503 service unavailable'))

      const view3 = timelineEl(makeConv({ status: 'done' }), [
        { id: '30', kind: 'helmx.input', data: { text: 'Summarize', origin: 'human' } },
        assistantEntry('31', 'faux', 'm1', [{ type: 'text', text: 'Done reply' }], 'stop'),
      ])
      await rerender(view3.element)
      await actClick(host.querySelector<HTMLButtonElement>('button[aria-label="Regenerate response"]')!)
      await flushMicrotasks()
      assert.deepEqual(submitCalls, [{ id: 1, body: { text: 'Summarize', origin: 'human', replaceFromEntryId: 30 } }])
    })
  } finally {
    conversationsApi.continue = origContinue
    conversationsApi.submitInput = origSubmit
  }
})

test('TurnErrorNotice "Ignore" patches { clearError: true } with the seen stateChangeSeq, shows pending while in flight, and surfaces rejections via error notice', async () => {
  const origPatch = conversationsApi.patch
  const patchCalls: Array<{ id: number; body: unknown }> = []
  const gate = deferred<void>()
  conversationsApi.patch = (async (id: number, body: unknown) => {
    patchCalls.push({ id, body })
    await gate.promise
    return makeConv({ status: 'idle' })
  }) as typeof conversationsApi.patch

  const view = timelineEl(
    makeConv({ status: 'error', lastError: 'model_error: subagent timeout', stateChangeSeq: 7 }),
    [{ id: '10', kind: 'helmx.input', data: { text: 'Investigate bug', origin: 'human' } }],
  )

  try {
    await withMountedRoot(view.element, async ({ host }) => {
      const callout = host.querySelector<HTMLElement>('.callout.callout-error')!
      assert.ok(callout !== null && callout.querySelectorAll('button.btn-primary').length === 0)
      const ignoreBtn =
        [...callout.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Ignore')!
      assert.ok(ignoreBtn !== undefined)
      assert.equal(
        ignoreBtn.title,
        'Clear the error status, sidebar status light and reminders for this conversation; the next failure shows up again',
      )

      await actClick(ignoreBtn)
      await flushMicrotasks()
      assert.deepEqual(patchCalls, [{ id: 1, body: { clearError: true, expectedStateSeq: 7 } }])
      assert.equal(ignoreBtn.disabled, true)
      assert.equal(ignoreBtn.getAttribute('aria-busy'), 'true')
      assert.equal(
        callout.querySelector<HTMLButtonElement>(
          'button[aria-label="Continue retrying from the current progress"]'
        )!.disabled,
        true,
      )

      await act(async () => {
        gate.resolve()
        await flushMicrotasks()
      })
      assert.equal(ignoreBtn.disabled, false)

      conversationsApi.patch = (async () => {
        throw new ApiClientError(
          'state_seq_conflict',
          'conversation 1 authoritative watermark 8 does not match expected 7',
          409,
        )
      }) as typeof conversationsApi.patch
      await actClick(ignoreBtn)
      await flushMicrotasks()
      assert.equal(patchCalls.length, 1)
      assert.equal(view.store.getNotices().length, 1)
      assert.equal(view.store.getNotices()[0]!.level, 'error')
      assert.equal(view.store.getNotices()[0]!.title, 'Failed to dismiss the error')
      assert.ok(view.store.getNotices()[0]!.body?.includes('does not match expected 7'))
      assert.equal(ignoreBtn.disabled, false)
    })
  } finally {
    conversationsApi.patch = origPatch
  }
})

test('buildTimelineItems: suppresses un-executed toolCalls on failed messages and prunes superseded partial attempts cleanly', () => {
  const preRetryEntries: ConversationEntry[] = [
    { id: '1', kind: 'helmx.input', data: { text: 'Inspect files', origin: 'human' } },
    assistantEntry(
      '2',
      'faux',
      'm1',
      [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } }],
      'toolUse',
    ),
    {
      id: '3',
      kind: 'pi.tool-result',
      model: [{
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      }],
    },
    assistantEntry(
      '4',
      'faux',
      'm1',
      [
        { type: 'thinking', thinking: 'truncated failed thinking' },
        { type: 'text', text: 'truncated partial answer' },
        { type: 'toolCall', id: 'c2-ghost', name: 'bash', arguments: { command: 'rm -rf' } },
      ],
      'error',
    ),
  ]

  const turns = (entries: ConversationEntry[], opts?: Parameters<typeof buildTimelineItems>[1]) =>
    buildTimelineItems(entries, opts).filter((i): i is AssistantTurn => i.kind === 'assistant')

  const pre = collectTurnTextAndTools(turns(preRetryEntries)[0]!)
  assert.deepEqual(
    pre,
    { toolNames: ['read'], texts: ['truncated partial answer'], thinking: ['truncated failed thinking'] },
  )

  assert.deepEqual(collectTurnTextAndTools(turns(preRetryEntries, { working: true })[0]!), {
    toolNames: ['read'],
    texts: [],
    thinking: [],
  })

  const recovered = turns([
    ...preRetryEntries,
    assistantEntry('5', 'faux', 'm1', [{ type: 'text', text: 'Final verified answer.' }], 'stop'),
  ])
  assert.equal(recovered.length, 1)
  assert.deepEqual(
    collectTurnTextAndTools(recovered[0]!),
    { toolNames: ['read'], texts: ['Final verified answer.'], thinking: [] },
  )
  assert.deepEqual(recovered[0]!.model, { provider: 'faux', model: 'm1' })

  const switched = turns([
    { id: '1', kind: 'helmx.input', data: { text: 'Switch model on retry', origin: 'human' } },
    assistantEntry('2', 'faux', 'model-A', [{ type: 'text', text: 'failed on A' }], 'aborted'),
    assistantEntry('3', 'faux', 'model-B', [{ type: 'text', text: 'succeeded on B' }], 'stop'),
  ])
  assert.equal(switched.length, 1)
  assert.deepEqual(switched[0]!.model, { provider: 'faux', model: 'model-B' })
  assert.deepEqual(collectTurnTextAndTools(switched[0]!).texts, ['succeeded on B'])

  const doubleFail = turns([
    { id: '1', kind: 'helmx.input', data: { text: 'Double fail', origin: 'human' } },
    assistantEntry('2', 'faux', 'model-A', [{ type: 'text', text: 'first fail partial' }], 'deferred'),
    assistantEntry('3', 'faux', 'model-B', [{ type: 'text', text: 'second fail partial' }], 'error'),
  ])
  assert.equal(doubleFail.length, 1)
  assert.deepEqual(collectTurnTextAndTools(doubleFail[0]!).texts, ['second fail partial'])
})
