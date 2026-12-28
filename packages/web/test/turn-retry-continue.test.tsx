import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act, createElement as e } from 'react'
import { TURN_FAILURE_ENTRY_KIND, type ConversationEntry, type ConversationSummary } from '@helmx/protocol'
import { buildTimelineItems, type AssistantTurn } from '../src/conversation/timeline-model.js'
import type { EditRequestTarget } from '../src/conversation/timeline-input.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { ApiClientError, conversationsApi } from '../src/lib/api.js'
import { actClick, flushMicrotasks, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'


const makeConv = (overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(1, { title: 'Retry Test Conversation', cwd: '/tmp/work', model: 'faux/faux-1', thinkingLevel: 'off', ...overrides })

const assistantEntry = (
  id: number, provider: string, model: string, blocks: unknown[],
  stopReason: 'stop' | 'toolUse' | 'error' | 'aborted' | 'deferred' = 'stop',
): ConversationEntry => ({
  id, kind: 'pi.assistant', createdAt: 2000,
  model: [{ role: 'assistant', provider, model, content: blocks, timestamp: 2000, stopReason }],
})

function collectTurn(turn: AssistantTurn) {
  const texts: string[] = [], thinking: string[] = [], toolNames: string[] = []
  for (const seg of turn.segments) {
    if (seg.kind === 'text') texts.push(seg.text)
    else if (seg.kind === 'tool') toolNames.push(seg.tool.toolName)
    else if (seg.kind === 'thinking') thinking.push(seg.thinking.text)
  }
  return { texts, thinking, toolNames }
}

const timelineEl = (conv: ConversationSummary, entries: ConversationEntry[], onRequestEdit: (t: EditRequestTarget) => void = () => {}) => {
  const store = makeTestStore({ conversations: [conv], conversationDetails: { 1: { ...conv, entries } }, locale: 'en' })
  return { store, element: e(HostStoreProviders, { value: store }, e(ConversationTimeline, { conversation: conv, detailEntries: entries, onRequestEdit })) }
}

afterEach(() => resetHappyDom())

test('TurnErrorNotice: continue/edit/regenerate + Ignore clearError CAS & rejection notice', async () => {
  const origContinue = conversationsApi.continue, origSubmit = conversationsApi.rewrite, origPatch = conversationsApi.patch
  const continueCalls: number[] = [], submitCalls: Array<{ id: number; body: unknown }> = [], patchCalls: Array<{ id: number; body: unknown }> = []
  conversationsApi.continue = (async (id: number) => { continueCalls.push(id); return { status: 'accepted', submissionId: 701 } }) as typeof conversationsApi.continue
  conversationsApi.rewrite = (async (id: number, body: unknown) => { submitCalls.push({ id, body }); return { status: 'accepted', submissionId: 702 } }) as typeof conversationsApi.rewrite

  const errorConv = makeConv({ status: 'error', lastError: 'model_error: network reset' })
  const entriesWithHuman: ConversationEntry[] = [
    { id: 10, kind: 'helmx.input', data: { text: 'Investigate bug', origin: 'human' } },
    assistantEntry(11, 'faux', 'm1', [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }], 'toolUse'),
    { id: 12, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'file.ts' }], isError: false }] },
  ]
  const editRequests: EditRequestTarget[] = []

  try {
    const view1 = timelineEl(errorConv, entriesWithHuman, (t) => editRequests.push(t))
    await withMountedRoot(view1.element, async ({ host, rerender }) => {
      const retryBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Continue retrying from the current progress"]')!
      const editBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Edit and resend the latest message"]')!
      assert.ok(retryBtn !== null && editBtn !== null)

      await actClick(retryBtn); await flushMicrotasks()
      assert.deepEqual(continueCalls, [1]); assert.deepEqual(submitCalls, [])

      await actClick(editBtn)
      assert.ok(editRequests.length === 1 && editRequests[0]!.entryId === 10 && editRequests[0]!.text === 'Investigate bug' && editRequests[0]!.expectedStateSeq === errorConv.stateChangeSeq && continueCalls.length === 1)

      const view2 = timelineEl(errorConv, [
        { id: 10, kind: 'helmx.input', data: { text: 'Old pre-compaction msg', origin: 'human' } },
        { id: 20, kind: 'pi.compaction', data: { summary: 'compacted' } },
        { id: 21, kind: 'helmx.input', data: { text: 'Agent trigger', origin: 'agent' } },
      ])
      await rerender(view2.element)
      const retryNoEdit = host.querySelector<HTMLButtonElement>('button[aria-label="Continue retrying from the current progress"]')!
      assert.ok(retryNoEdit !== null && host.querySelector('button[aria-label="Edit and resend the latest message"]') === null)
      await actClick(retryNoEdit); await flushMicrotasks()
      assert.deepEqual(continueCalls, [1, 1])

      conversationsApi.continue = (async () => { throw new Error('503 service unavailable') }) as typeof conversationsApi.continue
      await actClick(retryNoEdit); await flushMicrotasks()
      const n1 = view2.store.getNotices()[0]!
      assert.ok(n1.level === 'error' && n1.title === 'Retry failed' && n1.body?.includes('503 service unavailable'))

      const background = timelineEl({ ...errorConv, failureTaskId: 50 }, [
        { id: 21, kind: 'helmx.input', data: { text: 'Previous question', origin: 'human' } },
        assistantEntry(22, 'faux', 'm1', [{ type: 'text', text: 'Previous answer' }]),
      ])
      await rerender(background.element)
      assert.ok(host.querySelector('button[aria-label="Continue retrying from the current progress"]'))
      assert.ok(!host.querySelector('button[aria-label="Edit and resend the latest message"]'))
      assert.ok(!host.querySelector('button[aria-label="Regenerate response"]'))

      const withSteer = timelineEl(errorConv, [
        { ...entriesWithHuman[0]!, readingTurnId: 10 },
        { id: 13, kind: 'helmx.input', readingTurnId: 10, data: { text: 'Also check docs', origin: 'agent' } },
        { ...assistantEntry(14, 'faux', 'm1', [], 'error'), readingTurnId: 10 },
      ])
      await rerender(withSteer.element)
      assert.ok(host.querySelector('button[aria-label="Continue retrying from the current progress"]'))
      assert.ok(host.querySelector('button[aria-label="Edit and resend the latest message"]') === null)

      const view3 = timelineEl(makeConv({ status: 'done' }), [
        { id: 30, kind: 'helmx.input', data: { text: 'Summarize', origin: 'human' } },
        assistantEntry(31, 'faux', 'm1', [{ type: 'text', text: 'Done reply' }], 'stop'),
      ])
      await rerender(view3.element)
      await actClick(host.querySelector<HTMLButtonElement>('button[aria-label="Regenerate response"]')!)
      await flushMicrotasks()
      assert.deepEqual(submitCalls, [{ id: 1, body: { text: 'Summarize', entryId: 30, expectedStateSeq: 1 } }])
    })

    // Ignore button CAS clearError + pending state + 409 conflict notice
    const gate = deferred<void>()
    conversationsApi.patch = (async (id: number, body: unknown) => { patchCalls.push({ id, body }); await gate.promise; return makeConv({ status: 'idle' }) }) as typeof conversationsApi.patch
    const viewIgnore = timelineEl(makeConv({ status: 'error', lastError: 'model_error: subagent timeout', stateChangeSeq: 7 }), [{ id: 10, kind: 'helmx.input', data: { text: 'Investigate bug', origin: 'human' } }])
    await withMountedRoot(viewIgnore.element, async ({ host }) => {
      const callout = host.querySelector<HTMLElement>('.callout.callout-error')!
      assert.ok(callout !== null && callout.querySelectorAll('button.btn-primary').length === 0)
      const ignoreBtn = [...callout.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Ignore')!
      assert.equal(ignoreBtn.title, 'Clear the error status, sidebar status light and reminders for this conversation; the next failure shows up again')

      await actClick(ignoreBtn); await flushMicrotasks()
      assert.deepEqual(patchCalls, [{ id: 1, body: { clearError: true, expectedStateSeq: 7 } }])
      assert.ok(ignoreBtn.disabled && ignoreBtn.getAttribute('aria-busy') === 'true' && callout.querySelector<HTMLButtonElement>('button[aria-label="Continue retrying from the current progress"]')!.disabled)

      await act(async () => { gate.resolve(); await flushMicrotasks() })
      assert.equal(ignoreBtn.disabled, false)

      conversationsApi.patch = (async () => { throw new ApiClientError('state_seq_conflict', 'conversation 1 authoritative watermark 8 does not match expected 7', 409) }) as typeof conversationsApi.patch
      await actClick(ignoreBtn); await flushMicrotasks()
      const n2 = viewIgnore.store.getNotices()[0]!
      assert.ok(patchCalls.length === 1 && n2.level === 'error' && n2.title === 'Failed to dismiss the error' && n2.body?.includes('does not match expected 7') && !ignoreBtn.disabled)
    })
  } finally {
    conversationsApi.continue = origContinue
    conversationsApi.rewrite = origSubmit
    conversationsApi.patch = origPatch
  }
})

test('the active failure becomes an expandable history row at the same point during retry', async () => {
  const originalContinue = conversationsApi.continue
  conversationsApi.continue = (async () => ({ status: 'accepted', submissionId: 701 })) as typeof conversationsApi.continue
  const taskId = 42
  const appendError = (id: number, errorMessage: string, attemptTaskId: number): ConversationEntry => ({
    id, taskId: attemptTaskId, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'error', errorMessage, timestamp: Number(id) * 1000, durationMs: 500, content: [] }],
  })
  const quota = 'Compaction failed: provider quota exhausted'
  const failed: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: 'Inspect files', origin: 'human' } },
    assistantEntry(2, 'faux', 'm1', [{ type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'a.ts' } }], 'toolUse'),
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'read-1', toolName: 'read', content: [{ type: 'text', text: 'file read' }] }] },
    appendError(4, 'GPT 502: empty reply', 40), appendError(5, 'GPT 502: empty reply', 41),
    { id: 6, kind: TURN_FAILURE_ENTRY_KIND, data: { taskId, reason: 'model_error', detail: quota, createdAt: 6000 } },
  ]
  try {
    const active = timelineEl(makeConv({ status: 'error', failureTaskId: taskId, lastError: `model_error: ${quota}` }), failed)
    await withMountedRoot(active.element, async ({ host, rerender }) => {
      const getErrorRows = () => [...host.querySelectorAll<HTMLElement>('.helmx-timeline-row[data-error]')]
      const action = host.querySelector<HTMLButtonElement>('button[aria-label="Continue retrying from the current progress"]')!
      assert.ok(action && getErrorRows()[0]?.textContent?.includes('2 attempts'))
      assert.equal(host.querySelectorAll('[role="alert"]').length, 1)
      await actClick(host.querySelector('.turn-error-notice-wrap button[aria-haspopup="dialog"]'))
      assert.match(document.querySelector('.helmx-timeline-detail')?.textContent ?? '', /provider quota exhausted/)
      await actClick(document.querySelector('.helmx-timeline-detail button[aria-label="Close"]'))
      await actClick(action)
      await rerender(timelineEl(makeConv({ status: 'working' }), failed).element)
      assert.ok(host.querySelector('[role="alert"]') === null)
      assert.ok(host.querySelector('button[aria-label="Continue retrying from the current progress"]') === null)
      assert.ok(getErrorRows()[1]?.textContent?.includes(quota))
      await rerender(timelineEl(makeConv({ status: 'done' }), [...failed, assistantEntry(7, 'faux', 'm2', [{ type: 'text', text: 'Recovered successfully' }])]).element)
      const text = host.textContent ?? ''
      const order = ['GPT 502: empty reply', quota, 'Recovered successfully'].map((part) => text.indexOf(part))
      assert.ok(order.every((value, index) => value >= 0 && (index === 0 || value > order[index - 1]!)), text)
      const turns = buildTimelineItems(failed).filter((item): item is AssistantTurn => item.kind === 'assistant')
      assert.deepEqual(turns.flatMap((turn) => collectTurn(turn).toolNames), ['read'])
      await actClick(host.querySelector('[data-process-toggle]'))
      await actClick(getErrorRows()[0]!.querySelector('button')!)
      const detail = document.querySelector('.helmx-timeline-detail [role="region"][aria-label="Failure details"]')
      assert.deepEqual([...detail!.querySelectorAll('pre')].map((node) => node.textContent), ['GPT 502: empty reply', 'GPT 502: empty reply'])
    })
  } finally { conversationsApi.continue = originalContinue }
})

test('buildTimelineItems: suppresses un-executed toolCalls on failed messages and prunes superseded partial attempts', () => {
  const preRetry: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: 'Inspect files', origin: 'human' } },
    assistantEntry(2, 'faux', 'm1', [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } }], 'toolUse'),
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false }] },
    assistantEntry(4, 'faux', 'm1', [
      { type: 'thinking', thinking: 'truncated failed thinking' },
      { type: 'text', text: 'truncated partial answer' },
      { type: 'toolCall', id: 'c2-ghost', name: 'bash', arguments: { command: 'rm -rf' } },
    ], 'error'),
  ]
  const turns = (entries: ConversationEntry[], opts?: Parameters<typeof buildTimelineItems>[1]) =>
    buildTimelineItems(entries, opts).filter((i): i is AssistantTurn => i.kind === 'assistant')

  assert.deepEqual(collectTurn(turns(preRetry)[0]!), { toolNames: ['read'], texts: ['truncated partial answer'], thinking: ['truncated failed thinking'] })
  assert.deepEqual(collectTurn(turns(preRetry, { working: true })[0]!), { toolNames: ['read'], texts: [], thinking: [] })

  const recovered = turns([...preRetry, assistantEntry(5, 'faux', 'm1', [{ type: 'text', text: 'Final verified answer.' }], 'stop')])
  assert.equal(recovered.length, 1)
  assert.deepEqual(collectTurn(recovered[0]!), { toolNames: ['read'], texts: ['Final verified answer.'], thinking: [] })
  assert.deepEqual(recovered[0]!.model, { provider: 'faux', model: 'm1' })

  const switched = turns([
    { id: 1, kind: 'helmx.input', data: { text: 'Switch model', origin: 'human' } },
    assistantEntry(2, 'faux', 'model-A', [{ type: 'text', text: 'failed on A' }], 'aborted'),
    assistantEntry(3, 'faux', 'model-B', [{ type: 'text', text: 'succeeded on B' }], 'stop'),
  ])
  assert.ok(switched.length === 1 && switched[0]!.model?.model === 'model-B')
  assert.deepEqual(collectTurn(switched[0]!).texts, ['succeeded on B'])

  const doubleFail = turns([
    { id: 1, kind: 'helmx.input', data: { text: 'Double fail', origin: 'human' } },
    assistantEntry(2, 'faux', 'model-A', [{ type: 'text', text: 'first fail partial' }], 'deferred'),
    assistantEntry(3, 'faux', 'model-B', [{ type: 'text', text: 'second fail partial' }], 'error'),
  ])
  assert.equal(doubleFail.length, 1)
  assert.deepEqual(collectTurn(doubleFail[0]!).texts, ['second fail partial'])
})
