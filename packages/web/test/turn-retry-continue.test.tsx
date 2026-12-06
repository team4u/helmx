/**
 * Frontend regression tests for in-place turn continuation retry ("立即重试"):
 * 1. TurnErrorNotice "Retry" button calls `conversationsApi.continue(convId)`, NOT `submitInput` (no rewind);
 * 2. Renders "Retry" even when `editTarget === undefined` (e.g. post-compaction or agent-originated failure)
 *    while hiding "Edit and resend"; clicking "Edit and resend" calls `onRequestEdit(editTarget)` cleanly;
 * 3. `AssistantTurn` "Regenerate response" still calls `conversationsApi.submitInput` with `replaceFromEntryId`;
 * 4. Errors from `conversationsApi.continue` surface via error notice (`store.pushNotice`);
 * 5. TurnErrorNotice "Ignore" calls `conversationsApi.patch(convId, { clearError: true, expectedStateSeq })` with the
 *    stateChangeSeq the user saw, shows pending/disabled while in flight, and surfaces a stale-watermark rejection
 *    (`409 state_seq_conflict`) via the generic error notice;
 * 6. `buildTimelineItems` hides un-executed `toolCall` blocks on `stopReason: 'error' | 'aborted' | 'deferred'`,
 *    keeps trailing partial text/thinking before retry, prunes superseded failed-attempt segments & tentative
 *    model locks once a subsequent attempt or `working: true` starts, and handles consecutive failures.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import type { AssistantTurn, EditRequestTarget } from '../src/conversation/timeline-model.js'
import { ensureHappyDom, flushMicrotasks, resetHappyDom } from './helpers/dom-harness.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createRoot } = await import('react-dom/client')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const { conversationsApi, ApiClientError } = await import('../src/lib/api.js')
const { buildTimelineItems } = await import('../src/conversation/timeline-model.js')

const e = React.createElement

function makeConv(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 1,
    title: 'Retry Test Conversation',
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp/work',
    model: 'faux/faux-1',
    thinkingLevel: 'off',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

function assistantEntry(
  id: string,
  provider: string,
  model: string,
  blocks: unknown[],
  stopReason: 'stop' | 'toolUse' | 'error' | 'aborted' | 'deferred' = 'stop',
): ConversationEntry {
  return {
    id,
    kind: 'pi.assistant',
    createdAt: 2000,
    model: [
      {
        role: 'assistant',
        provider,
        model,
        content: blocks,
        timestamp: 2000,
        stopReason,
      },
    ],
  }
}

function collectTurnTextAndTools(turn: AssistantTurn): {
  texts: string[]
  thinking: string[]
  toolNames: string[]
} {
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

afterEach(() => {
  resetHappyDom()
}, { timeout: 60_000 })

test('TurnErrorNotice clicks call conversationsApi.continue without rewind; editTarget optional; Regenerate keeps replaceFromEntryId', { timeout: 60_000 }, async () => {
  const origContinue = conversationsApi.continue
  const origSubmitInput = conversationsApi.submitInput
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

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    // 1. Error turn WITH editable human input: Retry calls continue, Edit calls onRequestEdit
    const errorConv = makeConv({ status: 'error', lastError: 'model_error: network reset' })
    const entriesWithHuman: ConversationEntry[] = [
      { id: '10', kind: 'helmx.input', data: { text: 'Investigate bug', origin: 'human' } },
      assistantEntry('11', 'faux', 'm1', [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }], 'toolUse'),
      { id: '12', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'file.ts' }], isError: false }] },
    ]
    const editRequests: EditRequestTarget[] = []
    const store1 = makeTestStore({
      conversations: [errorConv],
      conversationDetails: { 1: { ...errorConv, entries: entriesWithHuman } },
      locale: 'en',
    })

    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store1 },
          e(ConversationTimeline, {
            conversation: errorConv,
            detailEntries: entriesWithHuman,
            onRequestEdit: (target) => { editRequests.push(target) },
          }),
        ),
      )
    })

    const retryBtn = host.querySelector('button[aria-label="Continue retrying from the current progress"]') as HTMLButtonElement | null
    const editBtn = host.querySelector('button[aria-label="Edit and resend the latest message"]') as HTMLButtonElement | null
    assert.ok(retryBtn !== null, 'Retry button should render')
    assert.ok(editBtn !== null, 'Edit and resend button should render when editTarget exists')

    await act(async () => {
      retryBtn.click()
      await flushMicrotasks()
    })
    assert.deepEqual(continueCalls, [1])
    assert.deepEqual(submitCalls, [])

    await act(async () => {
      editBtn.click()
    })
    assert.equal(editRequests.length, 1)
    assert.equal(editRequests[0]!.entryId, 10)
    assert.equal(editRequests[0]!.text, 'Investigate bug')
    assert.deepEqual(continueCalls, [1])

    // 2. Error turn WITHOUT editable human input (post-compaction or agent-initiated): Retry still works!
    const compactErrorEntries: ConversationEntry[] = [
      { id: '10', kind: 'helmx.input', data: { text: 'Old pre-compaction msg', origin: 'human' } },
      { id: '20', kind: 'pi.compaction', data: { summary: 'compacted' } },
      { id: '21', kind: 'helmx.input', data: { text: 'Agent trigger', origin: 'agent' } },
    ]
    const store2 = makeTestStore({
      conversations: [errorConv],
      conversationDetails: { 1: { ...errorConv, entries: compactErrorEntries } },
      locale: 'en',
    })

    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store2 },
          e(ConversationTimeline, {
            conversation: errorConv,
            detailEntries: compactErrorEntries,
            onRequestEdit: () => {},
          }),
        ),
      )
    })

    const retryNoEdit = host.querySelector('button[aria-label="Continue retrying from the current progress"]') as HTMLButtonElement | null
    const editNoEdit = host.querySelector('button[aria-label="Edit and resend the latest message"]') as HTMLButtonElement | null
    assert.ok(retryNoEdit !== null, 'Retry button must render even without editTarget')
    assert.ok(editNoEdit === null, 'Edit and resend must stay hidden without editTarget')

    await act(async () => {
      retryNoEdit.click()
      await flushMicrotasks()
    })
    assert.deepEqual(continueCalls, [1, 1])

    // 3. Failure from conversationsApi.continue pushes an error notice
    conversationsApi.continue = (async () => {
      throw new Error('503 service unavailable')
    }) as typeof conversationsApi.continue

    await act(async () => {
      retryNoEdit.click()
      await flushMicrotasks()
    })
    assert.equal(store2.getNotices().length, 1)
    assert.equal(store2.getNotices()[0]!.level, 'error')
    assert.equal(store2.getNotices()[0]!.title, 'Retry failed')
    assert.ok(store2.getNotices()[0]!.body?.includes('503 service unavailable'))

    // 4. Completed assistant turn "Regenerate response" still uses submitInput with replaceFromEntryId
    const doneConv = makeConv({ status: 'done' })
    const doneEntries: ConversationEntry[] = [
      { id: '30', kind: 'helmx.input', data: { text: 'Summarize', origin: 'human' } },
      assistantEntry('31', 'faux', 'm1', [{ type: 'text', text: 'Done reply' }], 'stop'),
    ]
    const store3 = makeTestStore({
      conversations: [doneConv],
      conversationDetails: { 1: { ...doneConv, entries: doneEntries } },
      locale: 'en',
    })

    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store3 },
          e(ConversationTimeline, {
            conversation: doneConv,
            detailEntries: doneEntries,
            onRequestEdit: () => {},
          }),
        ),
      )
    })

    const regenBtn = host.querySelector('button[aria-label="Regenerate response"]') as HTMLButtonElement | null
    assert.ok(regenBtn !== null, 'Regenerate button should render on completed turn')
    await act(async () => {
      regenBtn.click()
      await flushMicrotasks()
    })
    assert.equal(submitCalls.length, 1)
    assert.deepEqual(submitCalls[0], {
      id: 1,
      body: {
        text: 'Summarize',
        origin: 'human',
        replaceFromEntryId: 30,
      },
    })
  } finally {
    act(() => root.unmount())
    host.remove()
    conversationsApi.continue = origContinue
    conversationsApi.submitInput = origSubmitInput
  }
})

test('TurnErrorNotice "Ignore" patches { clearError: true } with the seen stateChangeSeq, shows pending while in flight, and surfaces rejections via error notice', { timeout: 60_000 }, async () => {
  const origPatch = conversationsApi.patch
  const patchCalls: Array<{ id: number; body: unknown }> = []
  let releasePatch: (() => void) | undefined
  conversationsApi.patch = (async (id: number, body: unknown) => {
    patchCalls.push({ id, body })
    await new Promise<void>((resolve) => {
      releasePatch = resolve
    })
    return makeConv({ status: 'idle' })
  }) as typeof conversationsApi.patch

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    const errorConv = makeConv({ status: 'error', lastError: 'model_error: subagent timeout', stateChangeSeq: 7 })
    const entries: ConversationEntry[] = [
      { id: '10', kind: 'helmx.input', data: { text: 'Investigate bug', origin: 'human' } },
    ]
    const store = makeTestStore({
      conversations: [errorConv],
      conversationDetails: { 1: { ...errorConv, entries } },
      locale: 'en',
    })

    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation: errorConv,
            detailEntries: entries,
            onRequestEdit: () => {},
          }),
        ),
      )
    })

    const callout = host.querySelector('.callout.callout-error') as HTMLElement | null
    assert.ok(callout !== null, 'failure notice keeps the .callout.callout-error hook')
    assert.equal(callout.querySelectorAll('button.btn-primary').length, 0, 'failure notice must not use primary buttons')
    const ignoreBtn = [...callout.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Ignore')
    assert.ok(ignoreBtn !== undefined, 'Ignore button should render')
    assert.equal(
      ignoreBtn.title,
      'Clear the error status, sidebar status light and reminders for this conversation; the next failure shows up again',
    )

    await act(async () => {
      ignoreBtn.click()
      await flushMicrotasks()
    })
    // The request carries the watermark of the state the user saw, so the server can reject a late click.
    assert.deepEqual(patchCalls, [{ id: 1, body: { clearError: true, expectedStateSeq: 7 } }])
    // In flight: Ignore is pending/disabled and its sibling actions are disabled as well.
    assert.equal(ignoreBtn.disabled, true)
    assert.equal(ignoreBtn.getAttribute('aria-busy'), 'true')
    const retryBtn = callout.querySelector<HTMLButtonElement>('button[aria-label="Continue retrying from the current progress"]')
    assert.ok(retryBtn !== null)
    assert.equal(retryBtn.disabled, true, 'Retry must be disabled while Ignore is in flight')
    await act(async () => {
      releasePatch!()
      await flushMicrotasks()
    })
    assert.equal(ignoreBtn.disabled, false, 'Ignore re-enables once the patch settles')

    // A stale watermark (a newer failure bumped stateChangeSeq) is rejected by the server; the rejection
    // surfaces through the generic error notice and is never swallowed or special-cased.
    conversationsApi.patch = (async () => {
      throw new ApiClientError(
        'state_seq_conflict',
        'conversation 1 authoritative watermark 8 does not match expected 7',
        409,
      )
    }) as typeof conversationsApi.patch
    await act(async () => {
      ignoreBtn.click()
      await flushMicrotasks()
    })
    assert.equal(patchCalls.length, 1, 'the rejected attempt must not be recorded as a successful call')
    assert.equal(store.getNotices().length, 1)
    assert.equal(store.getNotices()[0]!.level, 'error')
    assert.equal(store.getNotices()[0]!.title, 'Failed to dismiss the error')
    assert.ok(store.getNotices()[0]!.body?.includes('does not match expected 7'))
    assert.equal(ignoreBtn.disabled, false, 'Ignore re-enables after the rejection')
  } finally {
    act(() => root.unmount())
    host.remove()
    conversationsApi.patch = origPatch
  }
})

test('buildTimelineItems: suppresses un-executed toolCalls on failed messages and prunes superseded partial attempts cleanly', { timeout: 60_000 }, () => {
  // 1. Mid-turn failure: completed step 1 tool preserved, failed step 2 keeps partial text but suppresses hallucinated toolCall
  const preRetryEntries: ConversationEntry[] = [
    { id: '1', kind: 'helmx.input', data: { text: 'Inspect files', origin: 'human' } },
    assistantEntry('2', 'faux', 'm1', [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } }], 'toolUse'),
    { id: '3', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false }] },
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

  const preRetryTurns = buildTimelineItems(preRetryEntries).filter((i): i is AssistantTurn => i.kind === 'assistant')
  assert.equal(preRetryTurns.length, 1)
  const pre = collectTurnTextAndTools(preRetryTurns[0]!)
  assert.deepEqual(pre.toolNames, ['read'], 'failed attempt toolCall must NOT appear as executed tool trace')
  assert.deepEqual(pre.texts, ['truncated partial answer'])
  assert.deepEqual(pre.thinking, ['truncated failed thinking'])

  // 2. While active retry is streaming (working: true), failed-attempt partial text/thinking is pruned immediately
  const workingRetryTurns = buildTimelineItems(preRetryEntries, { working: true }).filter(
    (i): i is AssistantTurn => i.kind === 'assistant',
  )
  assert.equal(workingRetryTurns.length, 1)
  const duringRetry = collectTurnTextAndTools(workingRetryTurns[0]!)
  assert.deepEqual(duringRetry.toolNames, ['read'])
  assert.deepEqual(duringRetry.texts, [])
  assert.deepEqual(duringRetry.thinking, [])

  // 3. After continue succeeds: completed tool stays intact; failed-attempt text/thinking is removed
  const recoveredEntries: ConversationEntry[] = [
    ...preRetryEntries,
    assistantEntry('5', 'faux', 'm1', [{ type: 'text', text: 'Final verified answer.' }], 'stop'),
  ]
  const recoveredTurns = buildTimelineItems(recoveredEntries).filter(
    (i): i is AssistantTurn => i.kind === 'assistant',
  )
  assert.equal(recoveredTurns.length, 1)
  const post = collectTurnTextAndTools(recoveredTurns[0]!)
  assert.deepEqual(post.toolNames, ['read'])
  assert.deepEqual(post.texts, ['Final verified answer.'])
  assert.deepEqual(post.thinking, [])
  assert.deepEqual(recoveredTurns[0]!.model, { provider: 'faux', model: 'm1' })

  // 4. First-attempt failure with model A followed by retry with model B: turn uses model B, no empty model-A split
  const switchedEntries: ConversationEntry[] = [
    { id: '1', kind: 'helmx.input', data: { text: 'Switch model on retry', origin: 'human' } },
    assistantEntry('2', 'faux', 'model-A', [{ type: 'text', text: 'failed on A' }], 'aborted'),
    assistantEntry('3', 'faux', 'model-B', [{ type: 'text', text: 'succeeded on B' }], 'stop'),
  ]
  const switchedTurns = buildTimelineItems(switchedEntries).filter(
    (i): i is AssistantTurn => i.kind === 'assistant',
  )
  assert.equal(switchedTurns.length, 1, 'failed model-A attempt must not split off an empty turn')
  assert.deepEqual(switchedTurns[0]!.model, { provider: 'faux', model: 'model-B' })
  assert.deepEqual(collectTurnTextAndTools(switchedTurns[0]!).texts, ['succeeded on B'])

  // 5. Consecutive failures across model change (fail on A, continue & fail on B): only latest failed attempt stays visible
  const doubleFailEntries: ConversationEntry[] = [
    { id: '1', kind: 'helmx.input', data: { text: 'Double fail', origin: 'human' } },
    assistantEntry('2', 'faux', 'model-A', [{ type: 'text', text: 'first fail partial' }], 'deferred'),
    assistantEntry('3', 'faux', 'model-B', [{ type: 'text', text: 'second fail partial' }], 'error'),
  ]
  const doubleFailTurns = buildTimelineItems(doubleFailEntries).filter(
    (i): i is AssistantTurn => i.kind === 'assistant',
  )
  assert.equal(doubleFailTurns.length, 1)
  assert.deepEqual(collectTurnTextAndTools(doubleFailTurns[0]!).texts, ['second fail partial'])
})
