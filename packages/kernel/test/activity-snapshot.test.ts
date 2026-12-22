/**
 * Runtime activity snapshot semantics (`activitySnapshot` / `onActivityBusyEntered`) on real KernelRuntime.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { HelmxEventFrame } from '@helmx/protocol'
import { waitFor } from './helpers.js'
import { holdNextTurn } from './helpers/conv-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

const ZERO = { activeConversations: 0, activeCompactions: 0, queuedConversations: 0, settlingConversations: 0 }

describe('activity snapshot', () => {
  it('reports zero counts on an idle runtime', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-act-' })
    await kernel.start()
    assert.deepEqual(kernel.activitySnapshot(), ZERO)
  })

  it('counts an active run once and fires the busy listener exactly once per transition', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-act-' })
    const hold = holdNextTurn(kernel, t, 'answer one')
    let transitions = 0
    t.onTestFinished(kernel.onActivityBusyEntered(() => { transitions += 1 }))

    const submitted = kernel.conversations.submitInput(1, 'single turn')
    await waitFor(() => kernel.activitySnapshot().activeConversations === 1, 5_000)
    assert.equal(transitions, 1, 'busy entered fires exactly once for the run start')
    assert.equal(kernel.activitySnapshot().activeConversations, 1)

    hold.resolve('answer one')
    await submitted.catch(() => {})
    await kernel.conversations.waitForIdle(1).catch(() => {})
    await waitFor(() => kernel.activitySnapshot().activeConversations === 0, 5_000)
    assert.equal(transitions, 1, 'no further busy entries during the same turn')
  })

  it('settling counts while turn_settled dispatch is in flight (observed inside the event frame)', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-act-' })
    let settlingObserved: number | undefined
    t.onTestFinished(
      kernel.events.subscribe((frame: HelmxEventFrame) => {
        if (frame.event.type === 'turn.settled') settlingObserved = kernel.activitySnapshot().settlingConversations
      }),
    )
    kernel.__faux.setResponses([fauxAssistantMessage([{ type: 'text', text: 'done' }], { stopReason: 'stop' })])
    await kernel.conversations.submitInput(1, 'complete me')
    await kernel.conversations.waitForIdle(1).catch(() => {})
    await waitFor(() => settlingObserved !== undefined, 5_000)
    assert.ok(settlingObserved! >= 1, 'turn.settled dispatch must overlap the settling window')
    assert.equal(kernel.activitySnapshot().settlingConversations, 0, 'settling drains after dispatch')
  })

  it('a blocked run (pendingAsk with live run) stays counted; an orphaned ask does not', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-act-' })
    kernel.__faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 2' })], { stopReason: 'toolUse' }),
    ])
    void kernel.conversations.submitInput(1, 'prompt triggering approval').catch(() => {})
    await waitFor(() => kernel.conversations.getConversation(1).status === 'working', 5_000)
    assert.equal(kernel.activitySnapshot().activeConversations, 1)

    void kernel.asks
      .createAsk({ conversationId: 1, title: 'test approval', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { confirm: { type: 'boolean', title: 'confirm' } } } })
      .catch(() => {})
    await waitFor(() => kernel.conversations.getConversation(1).status === 'blocked', 5_000)
    assert.equal(kernel.activitySnapshot().activeConversations, 1, 'blocked-with-live-run is protected work')

    await kernel.conversations.abortConversation(1).catch(() => {})
    await kernel.conversations.waitForIdle(1).catch(() => {})
    await waitFor(() => kernel.activitySnapshot().activeConversations === 0, 5_000)
    assert.ok(kernel.conversations.getConversation(1).pendingAskCount > 0, 'the ask itself must still be pending')
    const pending = kernel.asks.listAsks('pending')
    if (pending.length > 0) await kernel.asks.answerAsk(pending[0]!.id, { answers: { confirm: true } }).catch(() => {})
  })

  it('queued followUp input counts its conversation before the run admits it', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-act-' })
    const hold = holdNextTurn(kernel, t, 'first answer')
    void kernel.conversations.submitInput(1, 'first turn').catch(() => {})
    await waitFor(() => kernel.activitySnapshot().activeConversations === 1, 5_000)
    void kernel.conversations.submitInput(1, 'queued follow up', { whenBusy: 'followUp' }).catch(() => {})
    await waitFor(() => kernel.activitySnapshot().queuedConversations === 1, 5_000)

    kernel.__faux.appendResponses([fauxAssistantMessage('second answer')])
    hold.resolve('first answer')
    await waitFor(() => {
      const s = kernel.activitySnapshot()
      return s.activeConversations === 0 && s.queuedConversations === 0 && s.settlingConversations === 0
    }, 15_000)
  })
})
