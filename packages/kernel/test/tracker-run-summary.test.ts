/**
 * Regression tests for real-time summary emission (`emitRunSummary`) during active
 * ConversationTracker runs: run-start working summary, semantic doing dedup, successive followUp
 * convergence, single terminal emission on failed/aborted, blocked non-regression, and pendingAskSince.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationSummary } from '@helmx/protocol'
import { deferred, sleep, waitFor, type CleanupRegistrar } from './helpers.js'
import { recordUpserts } from './helpers/conv-fixture.js'
import { openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'

const usageKeyOf = (c: ConversationSummary) => JSON.stringify(c.contextUsage ?? null)

async function openTracked(t: CleanupRegistrar, prefix: string) {
  const kernel = await openTestRuntime(t, { prefix })
  const rec = recordUpserts(kernel, 1)
  t.onTestFinished(rec.stop)
  return { kernel, frames: rec.frames }
}

const confirmAsk = (kernel: TestRuntime, id?: string, title = 'test approval') => {
  void kernel.asks
    .createAsk({ ...(id ? { id } : {}), conversationId: 1, title, kind: 'approval', inputSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } } })
    .catch(() => {})
}

describe('emitRunSummary: real-time summary on run start and doing semantic changes', { concurrent: true }, () => {
  it('emits working(doing=thinking...) on run start before first token; terminal completed emitted once', async (t) => {
    const { kernel, frames } = await openTracked(t, 'helmx-run-summary-start-')
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    kernel.__faux.setResponses([async () => { await gate.promise; return fauxAssistantMessage('answer one') }])

    const before = kernel.conversations.getConversation(1).stateChangeSeq
    const submitP = kernel.conversations.submitInput(1, 'prompt before first token')
    await waitFor(() => frames.some((f) => f.status === 'working'))
    assert.equal(kernel.conversations.getConversation(1).status, 'working')
    const working = frames.filter((f) => f.status === 'working')
    assert.ok(working.length >= 1 && working[0]!.doing === 'thinking...')

    gate.resolve()
    await submitP
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => frames.some((f) => f.status === 'done'))

    const doneSeqs = new Set(frames.filter((f) => f.status === 'done').map((f) => f.stateChangeSeq))
    assert.equal(doneSeqs.size, 1, 'completed terminal state must be emitted once')
    const seqs = frames.map((f) => f.stateChangeSeq)
    for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i]! >= seqs[i - 1]!)
    assert.ok(seqs[0]! > before)
  })

  it('deduplicates doing transitions: thinking -> tool -> thinking once each, no extra frames per token', async (t) => {
    const { kernel, frames } = await openTracked(t, 'helmx-run-summary-dedup-')
    kernel.__faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'echo hi' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('one two three four five six seven eight nine ten '.repeat(2).trim()),
    ])
    await kernel.conversations.submitInput(1, 'trigger tool round')
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => frames.some((f) => f.status === 'done'))

    const doingTransitions: Array<{ doing: string; seq: number; usageKey: string }> = []
    for (const f of frames.filter((c) => c.status === 'working')) {
      const prev = doingTransitions.at(-1)
      const usageKey = usageKeyOf(f)
      if (prev && f.stateChangeSeq === prev.seq) {
        assert.equal(f.doing ?? '', prev.doing)
        assert.notEqual(usageKey, prev.usageKey)
        prev.usageKey = usageKey
        continue
      }
      doingTransitions.push({ doing: f.doing ?? '', seq: f.stateChangeSeq, usageKey })
    }
    const doings = doingTransitions.map((d) => d.doing)
    for (let i = 1; i < doings.length; i += 1) assert.notEqual(doings[i], doings[i - 1])
    assert.ok(doings.includes('thinking...') && doings.some((d) => d.startsWith('bash:')))
    assert.equal(doings.filter((d) => d === 'thinking...').length, 2)
  })

  it('successive followUp runs emit working and completed updates and converge cleanly without stale run state', async (t) => {
    const { kernel, frames } = await openTracked(t, 'helmx-run-summary-switch-')
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    kernel.__faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'echo tool-round' })], { stopReason: 'toolUse' }),
      async () => { await gate.promise; return fauxAssistantMessage('run1 answer') },
      fauxAssistantMessage('run2 answer'),
    ])

    await kernel.conversations.submitInput(1, 'run1 prompt')
    await waitFor(() => frames.some((f) => (f.doing ?? '').startsWith('bash:')))
    assert.equal(kernel.conversations.getConversation(1).status, 'working')
    const followUpP = kernel.conversations.submitInput(1, 'run2 follow-up prompt', { whenBusy: 'followUp' }).catch(() => {})
    gate.resolve()
    await followUpP
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => kernel.conversations.getConversation(1).status === 'done' && frames.some((f) => f.status === 'done'))

    await sleep(60)
    assert.equal(kernel.conversations.getConversation(1).status, 'done')
    assert.ok(['done', 'idle'].includes(frames.at(-1)!.status))
    const lastWorking = frames.map((f) => f.status).lastIndexOf('working')
    assert.ok(frames.slice(lastWorking + 1).some((f) => f.status === 'done' || f.status === 'idle'))
  })

  it('failed / aborted terminal states: emitSettled emits once, adopt does not recompute', async (t) => {
    const { kernel, frames } = await openTracked(t, 'helmx-run-summary-term-')
    kernel.__faux.setResponses([fauxAssistantMessage('x', { errorMessage: 'boom', stopReason: 'error' })])
    await kernel.conversations.submitInput(1, 'failing prompt').catch(() => {})
    await kernel.conversations.waitForIdle(1).catch(() => {})
    await waitFor(() => frames.some((f) => f.status === 'error'))
    assert.equal(frames.filter((f) => f.status === 'error').length, 1)

    const frozenAt = frames.length
    const frozenLast = frames[frozenAt - 1]!
    await sleep(60)
    for (const late of frames.slice(frozenAt)) {
      assert.equal(late.status, frozenLast.status)
      assert.equal(late.stateChangeSeq, frozenLast.stateChangeSeq)
    }

    const rec2 = recordUpserts(kernel, 1)
    t.onTestFinished(rec2.stop)
    kernel.__faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 5 && echo done' })], { stopReason: 'toolUse' }),
    ])
    void kernel.conversations.submitInput(1, 'prompt to be aborted').catch(() => {})
    await waitFor(() => kernel.conversations.getConversation(1).status === 'working')
    await kernel.conversations.abortConversation(1)
    await kernel.conversations.waitForIdle(1).catch(() => {})
    await waitFor(() => rec2.frames.some((f) => f.status === 'idle'))
    assert.ok(rec2.frames.some((f) => f.status === 'working'))
    assert.equal(rec2.frames.filter((f) => f.status === 'idle').length, 1)
    const afterAbort = kernel.conversations.getConversation(1)
    assert.equal(afterAbort.runStartedAt, undefined)
    assert.ok(typeof afterAbort.runDurationMs === 'number' && afterAbort.runDurationMs >= 0)
  })

  it('blocked overrides working: pendingAsk summary is not regressed by emitRunSummary', async (t) => {
    const { kernel, frames } = await openTracked(t, 'helmx-run-summary-blocked-')
    kernel.__faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 3' })], { stopReason: 'toolUse' })])
    void kernel.conversations.submitInput(1, 'prompt triggering approval').catch(() => {})
    await waitFor(() => kernel.conversations.getConversation(1).status === 'working')
    confirmAsk(kernel)
    await waitFor(() => kernel.conversations.getConversation(1).status === 'blocked')
    await sleep(200)
    assert.equal(kernel.conversations.getConversation(1).status, 'blocked')

    const blockedIdx = frames.findIndex((f) => f.status === 'blocked')
    assert.ok(blockedIdx >= 0 && !frames.slice(blockedIdx).some((f) => f.status === 'working'))

    for (const a of kernel.asks.listAsks('pending')) await kernel.asks.answerAsk(a.id, { answers: { confirm: true } }).catch(() => {})
    await kernel.conversations.abortConversation(1).catch(() => {})
    await kernel.conversations.waitForIdle(1).catch(() => {})
  })

  it('pendingAskSince tracks earliest AskDoc, advances when earliest settles, handles concurrent swap, and clears', async (t) => {
    const { kernel, frames } = await openTracked(t, 'helmx-run-summary-ask-since-')
    const conv = () => kernel.conversations.getConversation(1)
    const pendingById = (id: string) => kernel.asks.listAsks('pending').find((a) => a.id === id)!

    assert.equal(conv().pendingAskSince, undefined)
    confirmAsk(kernel, 'ask-first', 'first approval')
    await waitFor(() => conv().pendingAskCount === 1)
    const ask1 = pendingById('ask-first')
    assert.equal(conv().status, 'blocked')
    assert.equal(conv().pendingAskSince, ask1.createdAt)

    await sleep(15)
    confirmAsk(kernel, 'ask-second', 'second approval')
    await waitFor(() => conv().pendingAskCount === 2)
    const ask2 = pendingById('ask-second')
    assert.ok(ask2.createdAt > ask1.createdAt)
    assert.equal(conv().pendingAskSince, ask1.createdAt)

    await kernel.asks.answerAsk('ask-first', { answers: { confirm: true } })
    await waitFor(() => conv().pendingAskCount === 1)
    assert.equal(conv().pendingAskSince, ask2.createdAt)
    assert.ok(frames.some((u) => u.pendingAskCount === 1 && u.pendingAskSince === ask2.createdAt))

    await kernel.asks.answerAsk('ask-second', { answers: { confirm: true } })
    await waitFor(() => conv().pendingAskCount === 0)
    assert.equal(conv().pendingAskSince, undefined)
    assert.ok(frames.at(-1)!.pendingAskCount === 0 && frames.at(-1)!.pendingAskSince === undefined)

    // Concurrent settle + create (count stays 1 across flush window): pendingAskSince still advances & bumps seq.
    confirmAsk(kernel, 'ask-swap-old', 'old approval')
    await waitFor(() => conv().pendingAskCount === 1)
    const askOld = pendingById('ask-swap-old')
    assert.equal(conv().pendingAskSince, askOld.createdAt)
    const beforeSwap = frames.length
    const seqBefore = conv().stateChangeSeq

    await sleep(15)
    confirmAsk(kernel, 'ask-swap-new', 'new approval')
    await kernel.asks.answerAsk('ask-swap-old', { answers: { confirm: true } })
    await waitFor(() => kernel.asks.listAsks('pending').some((a) => a.id === 'ask-swap-new'))
    const askNew = pendingById('ask-swap-new')
    assert.ok(askNew.createdAt > askOld.createdAt)
    await waitFor(() => frames.slice(beforeSwap).some((u) => u.pendingAskCount === 1 && u.pendingAskSince === askNew.createdAt))
    assert.ok(conv().pendingAskCount === 1 && conv().pendingAskSince === askNew.createdAt && conv().stateChangeSeq > seqBefore)

    await kernel.asks.answerAsk('ask-swap-new', { answers: { confirm: true } })
    await waitFor(() => conv().pendingAskCount === 0)
  })
})
