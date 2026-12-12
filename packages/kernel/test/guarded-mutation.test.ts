/**
 * Deterministic race tests for kernel guarded mutations (automated human-ownership hard rule):
 * - Deterministic barrier at `harness.conversation` / `harness.submission` await points for guarded
 *   abort / submit / reset / compact / update / withdraw / promote / delete + cascade delete;
 * - Rejection matrices, serial gate, `owned_by` SQLite persistence, stale metadata preservation,
 *   parent/source ownership inheritance, and HTTP process token parity & self-mutation guards.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError } from '@helmx/protocol'
import { createHubHandler, type KernelHttpTarget } from '@helmx/hub-http'
import type { KernelRuntime } from '../src/runtime/index.js'
import { assertRejectsCode, deferred, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

type ConversationFn = (id: never, ctx: unknown) => Promise<unknown>
type SubmissionFn = (id: never, ctx: unknown) => Promise<unknown>

/** Installs a deterministic barrier on `harness.conversation` and auto-releases on test teardown. */
function barrierConversationHandle(t: CleanupRegistrar, kernel: KernelRuntime): { release: () => void } {
  const harness = (kernel as unknown as { harness: { conversation: ConversationFn } }).harness
  const real = harness.conversation.bind(harness) as ConversationFn
  const gate = deferred<void>()
  t.onTestFinished(() => gate.resolve())
  harness.conversation = ((id: never, ctx: unknown) =>
    gate.promise.then(() => real(id, ctx))) as ConversationFn
  return { release: () => gate.resolve() }
}

/** Installs a one-shot barrier on `harness.submission` and auto-releases on test teardown. */
function barrierSubmissionOnce(t: CleanupRegistrar, kernel: KernelRuntime): { release: () => void } {
  const harness = (kernel as unknown as { harness: { submission: SubmissionFn } }).harness
  const real = harness.submission.bind(harness) as SubmissionFn
  const gate = deferred<void>()
  t.onTestFinished(() => gate.resolve())
  let pausedOnce = false
  harness.submission = ((id: never, ctx: unknown) => {
    if (pausedOnce) return real(id, ctx)
    pausedOnce = true
    return gate.promise.then(() => real(id, ctx))
  }) as SubmissionFn
  return { release: () => gate.resolve() }
}

async function flushToBarrier(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

function isHelmxError(code: string, status: number) {
  return (err: unknown): boolean => err instanceof HelmxError && err.code === code && err.status === status
}

// ---------------------------------------------------------------------------
// 1. Core race: ownership flips inside the await window
// ---------------------------------------------------------------------------

test('guarded abort: flipping ownership to human inside await window -> 409, SDK abort untouched', async (t) => {
  const kernel = await openTestRuntime(t)
  kernel.ownership.markOwnership(1, 'helmx')
  kernel.__faux.setResponses([
    fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 5 && echo done' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('unneeded second answer'),
  ])
  void kernel.conversations.submitInput(1, 'question whose abort will be rejected by guard').catch(() => {})
  await waitFor(() => kernel.conversations.getConversation(1).status === 'working')

  const barrier = barrierConversationHandle(t, kernel)
  const attempt = kernel.conversations.abortConversationGuarded(1, { expectedOwnership: 'helmx' })
  await flushToBarrier()
  kernel.ownership.markOwnership(1, 'human')
  barrier.release()
  await assert.rejects(attempt, isHelmxError('ownership_conflict', 409))

  assert.equal(kernel.conversations.getConversation(1).status, 'working', 'turn must not abort after rejection')

  await kernel.conversations.abortConversation(1)
  await kernel.conversations.waitForIdle(1).catch(() => {})
  assert.equal(kernel.conversations.getConversation(1).status, 'idle')
  assert.equal(kernel.conversations.getConversation(1).completionSeq, 1)
})

test('control group: same barrier hits legacy window; plain abortConversation still aborts', async (t) => {
  const kernel = await openTestRuntime(t)
  kernel.ownership.markOwnership(1, 'helmx')
  kernel.__faux.setResponses([
    fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 5 && echo done' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('unneeded second answer'),
  ])
  void kernel.conversations.submitInput(1, 'verify barrier lands inside legacy window').catch(() => {})
  await waitFor(() => kernel.conversations.getConversation(1).status === 'working')

  const barrier = barrierConversationHandle(t, kernel)
  const attempt = kernel.conversations.abortConversation(1)
  await flushToBarrier()
  kernel.ownership.markOwnership(1, 'human')
  barrier.release()
  await attempt
  await kernel.conversations.waitForIdle(1).catch(() => {})
  assert.equal(kernel.conversations.getConversation(1).status, 'idle')
})

test('guarded submit: flipping to human inside preparation window -> 409, zero commit side effects', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({})
  kernel.ownership.markOwnership(conv.id, 'helmx')
  kernel.__faux.setResponses([fauxAssistantMessage('must never appear')])

  const barrier = barrierConversationHandle(t, kernel)
  const attempt = kernel.conversations.submitInputGuarded(
    conv.id,
    'automated input',
    { origin: 'agent' },
    { expectedOwnership: 'helmx' },
  )
  await flushToBarrier()
  kernel.ownership.markOwnership(conv.id, 'human')
  barrier.release()
  await assert.rejects(attempt, isHelmxError('ownership_conflict', 409))

  const after = kernel.conversations.getConversation(conv.id)
  assert.equal(after.status, 'idle')
  assert.equal(after.title, '')
  const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
  assert.equal(detail.entries.filter((e) => e.kind === 'helmx.input').length, 0)
  assert.equal(kernel.__faux.getPendingResponseCount(), 1)
})

// ---------------------------------------------------------------------------
// 2. Success paths and deterministic rejections
// ---------------------------------------------------------------------------

test('guarded steer whenIdle=reject: idle conversation atomically rejects without starting turn', async (t) => {
  const kernel = await openTestRuntime(t)
  const conversation = await kernel.conversations.createConversation({ title: 'idle automated conversation' })
  kernel.ownership.markOwnership(conversation.id, 'helmx')
  kernel.__faux.setResponses([fauxAssistantMessage('must not execute')])
  await assertRejectsCode(
    () =>
      kernel.conversations.submitInputGuarded(
        conversation.id,
        'steer only in-flight task',
        { origin: 'agent', whenBusy: 'steer', whenIdle: 'reject' },
        {
          expectedOwnership: 'helmx',
          expectedStateSeq: kernel.conversations.getConversation(conversation.id).stateChangeSeq,
        },
      ),
    'conversation_idle',
    409,
  )
  const detail = await kernel.conversations.getConversationDetail(conversation.id)
  assert.equal(detail.entries.filter((entry) => entry.kind === 'helmx.input').length, 0)
  assert.equal(kernel.__faux.getPendingResponseCount(), 1)
  assert.equal(kernel.conversations.getConversation(conversation.id).status, 'idle')
})

test('guarded abort success path: helmx conversation in-flight turn aborts when authorized', async (t) => {
  const kernel = await openTestRuntime(t)
  kernel.ownership.markOwnership(1, 'helmx')
  kernel.__faux.setResponses([
    fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 5 && echo done' })], { stopReason: 'toolUse' }),
  ])
  void kernel.conversations.submitInput(1, 'question to authorize-abort').catch(() => {})
  await waitFor(() => kernel.conversations.getConversation(1).status === 'working')

  await kernel.conversations.abortConversationGuarded(1, { expectedOwnership: 'helmx' })
  await kernel.conversations.waitForIdle(1).catch(() => {})
  const conv = kernel.conversations.getConversation(1)
  assert.equal(conv.status, 'idle')
  assert.equal(conv.completionSeq, 1, 'aborted turn settles once')
})

test('guarded submit success path: helmx conversation submits agent input and completes turn', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({})
  kernel.ownership.markOwnership(conv.id, 'helmx')
  kernel.__faux.setResponses([fauxAssistantMessage('recovery done')])
  const { submissionId } = await kernel.conversations.submitInputGuarded(
    conv.id,
    'recovery prompt',
    { origin: 'agent', whenBusy: 'steer' },
    { expectedOwnership: 'helmx' },
  )
  assert.ok(submissionId)
  await kernel.conversations.waitForIdle(conv.id)
  assert.equal(kernel.conversations.getConversation(conv.id).status, 'done')
  const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 10 })
  assert.ok(detail.entries.find((e) => e.kind === 'helmx.input'))
  assert.equal(kernel.__faux.getPendingResponseCount(), 0)
})

test('guarded rejection matrix: human ownership / stale seq / missing target / invalid guard', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({})
  kernel.ownership.markOwnership(conv.id, 'human')
  await assertRejectsCode(() => kernel.conversations.abortConversationGuarded(conv.id, {}), 'ownership_conflict', 409)
  await assertRejectsCode(
    () => kernel.conversations.submitInputGuarded(conv.id, 'x', { origin: 'agent' }, {}),
    'ownership_conflict',
    409,
  )

  kernel.ownership.markOwnership(conv.id, 'helmx')
  const seq = kernel.conversations.getConversation(conv.id).stateChangeSeq
  const convs = kernel.conversations
  const cases: Array<[() => Promise<unknown>, string, number]> = [
    [() => convs.abortConversationGuarded(conv.id, { expectedStateSeq: seq + 100 }), 'state_seq_conflict', 409],
    [() => convs.abortConversationGuarded(999_999, {}), 'not_found', 404],
    [() => convs.submitInputGuarded(999_999, 'x', { origin: 'agent' }, {}), 'not_found', 404],
    [() => convs.abortConversationGuarded(conv.id, { expectedOwnership: 'human' as never }), 'validation_error', 400],
    [() => convs.abortConversationGuarded(conv.id, { expectedStateSeq: -1 }), 'validation_error', 400],
  ]
  for (const [fn, code, status] of cases) {
    await assertRejectsCode(fn, code, status)
  }
})

test('guarded submit rejects replaceFromEntryId (automation cannot rewrite history)', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({})
  kernel.ownership.markOwnership(conv.id, 'helmx')
  await assertRejectsCode(
    () => kernel.conversations.submitInputGuarded(conv.id, 'x', { origin: 'agent', replaceFromEntryId: 1 }, {}),
    'validation_error',
    400,
  )
})

// ---------------------------------------------------------------------------
// 3. Normal human APIs remain unaffected
// ---------------------------------------------------------------------------

test('normal API semantics unchanged: submitInput / abortConversation under human ownership', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({})
  kernel.__faux.setResponses([fauxAssistantMessage('human answer')])
  const { submissionId } = await kernel.conversations.submitInput(conv.id, 'human question', { origin: 'human' })
  assert.ok(submissionId)
  await kernel.conversations.waitForIdle(conv.id)
  assert.equal(await kernel.conversations.getLastAssistantText(conv.id), 'human answer')
  await kernel.conversations.abortConversation(conv.id)
  assert.equal(kernel.conversations.getConversation(conv.id).completionSeq, 1)
})

// ---------------------------------------------------------------------------
// 4. Per-conversation serial gate
// ---------------------------------------------------------------------------

test('guarded mutation serial gate: serialized per conversation; early failures never poison gate', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({})
  kernel.ownership.markOwnership(conv.id, 'helmx')
  kernel.__faux.setResponses([fauxAssistantMessage('answer 1'), fauxAssistantMessage('answer 2')])

  await assertRejectsCode(
    () => kernel.conversations.submitInputGuarded(conv.id, 'x', { origin: 'agent' }, { expectedStateSeq: 1_000_000 }),
    'state_seq_conflict',
    409,
  )
  const first = await kernel.conversations.submitInputGuarded(
    conv.id, 'a', { origin: 'agent', whenBusy: 'followUp' }, { expectedOwnership: 'helmx' },
  )
  const second = await kernel.conversations.submitInputGuarded(
    conv.id, 'second', { origin: 'agent', whenBusy: 'followUp' }, { expectedOwnership: 'helmx' },
  )
  assert.ok(first.submissionId)
  assert.ok(second.submissionId)
  await kernel.conversations.waitForIdle(conv.id)
  const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
  assert.equal(detail.entries.filter((e) => e.kind === 'helmx.input').length, 2)
})

// ---------------------------------------------------------------------------
// 5. Ownership persistence on helmx_conversations.owned_by column
// ---------------------------------------------------------------------------

test('conversation ownership persists on helmx_conversations.owned_by column across restarts', async (t) => {
  const dir = await useTempDir(t, 'helmx-owned-by-col-')
  let convId = 0
  const kernel = await openRuntime(dir)
  try {
    const conv = await kernel.conversations.createConversation({ title: 'owned-by-col' })
    convId = conv.id
    assert.equal(kernel.ownership.getOwnership(convId), 'human')
    assert.equal(kernel.conversations.listConversations().find((c) => c.id === convId)?.ownedBy, 'human')

    kernel.ownership.markOwnership(convId, 'helmx')
    assert.equal(kernel.ownership.getOwnership(convId), 'helmx')
    assert.equal(kernel.conversations.getConversation(convId).ownedBy, 'helmx')
    assert.equal(kernel.conversations.listConversations().find((c) => c.id === convId)?.ownedBy, 'helmx')
  } finally {
    await kernel.close()
  }

  const db = new DatabaseSync(join(dir, 'state.sqlite'), { readOnly: true })
  try {
    const row = db.prepare('SELECT owned_by FROM helmx_conversations WHERE id = ?').get(convId) as
      | { owned_by: string }
      | undefined
    assert.equal(row?.owned_by, 'helmx')
    assert.equal(
      db.prepare("SELECT name FROM helmx_plugin_docs WHERE name = 'conversation-ownership'").get(),
      undefined,
      'ownership must live on helmx_conversations.owned_by, not helmx_plugin_docs',
    )
  } finally {
    db.close()
  }

  const reopened = await openTestRuntime(t, { dir })
  assert.equal(reopened.ownership.getOwnership(convId), 'helmx')
  assert.equal(reopened.conversations.listConversations().find((c) => c.id === convId)?.ownedBy, 'helmx')
  reopened.ownership.markOwnership(convId, 'human')
  assert.equal(reopened.ownership.getOwnership(convId), 'human')
  assert.equal(reopened.conversations.listConversations().find((c) => c.id === convId)?.ownedBy, 'human')
})

// ---------------------------------------------------------------------------
// 6. Guarded context maintenance (reset / compact) + stale meta + ownership validation
// ---------------------------------------------------------------------------

test('guarded reset: flipping ownership to human inside await window -> 409, SDK reset untouched', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({ title: 'reset race' })
  kernel.ownership.markOwnership(conv.id, 'helmx')
  kernel.__faux.setResponses([fauxAssistantMessage('before reset')])
  await kernel.conversations.submitInput(conv.id, 'seed turn', { origin: 'agent' })
  await kernel.conversations.waitForIdle(conv.id)
  const seqBefore = kernel.conversations.getConversation(conv.id).stateChangeSeq

  const barrier = barrierConversationHandle(t, kernel)
  const attempt = kernel.conversations.resetConversationGuarded(
    conv.id,
    { handoff: 'must not land' },
    { expectedOwnership: 'helmx', expectedStateSeq: seqBefore },
  )
  await flushToBarrier()
  kernel.ownership.markOwnership(conv.id, 'human')
  barrier.release()

  await assert.rejects(attempt, isHelmxError('ownership_conflict', 409))
  assert.equal(kernel.conversations.getConversation(conv.id).stateChangeSeq, seqBefore)
  const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
  assert.ok(!JSON.stringify(detail.entries).includes('must not land'))
})

test('guarded compact: flipping ownership to human inside await window -> 409, never enqueued', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({ title: 'compact race' })
  kernel.ownership.markOwnership(conv.id, 'helmx')
  const seqBefore = kernel.conversations.getConversation(conv.id).stateChangeSeq

  const barrier = barrierConversationHandle(t, kernel)
  const attempt = kernel.conversations.compactConversationGuarded(
    conv.id,
    { instructions: 'keep concise' },
    { expectedOwnership: 'helmx', expectedStateSeq: seqBefore },
  )
  await flushToBarrier()
  kernel.ownership.markOwnership(conv.id, 'human')
  barrier.release()

  await assert.rejects(attempt, isHelmxError('ownership_conflict', 409))
  assert.equal(kernel.conversations.getConversation(conv.id).stateChangeSeq, seqBefore)
})

test('guarded reset/compact: rejection matrix, redaction, and success path (+1 seq)', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({ title: 'ctx matrix' })
  const seq0 = kernel.conversations.getConversation(conv.id).stateChangeSeq

  await assertRejectsCode(
    () => kernel.conversations.resetConversationGuarded(conv.id, { handoff: 'blocked' }),
    'ownership_conflict',
    409,
  )
  await assertRejectsCode(
    () => kernel.conversations.compactConversationGuarded(conv.id, { instructions: 'blocked' }),
    'ownership_conflict',
    409,
  )
  assert.equal(kernel.conversations.getConversation(conv.id).stateChangeSeq, seq0)

  kernel.ownership.markOwnership(conv.id, 'helmx')
  const convs = kernel.conversations
  const stale = { expectedStateSeq: seq0 + 99 }
  const rejections: Array<[() => Promise<unknown>, string, number]> = [
    [() => convs.resetConversationGuarded(conv.id, undefined, stale), 'state_seq_conflict', 409],
    [() => convs.compactConversationGuarded(conv.id, undefined, stale), 'state_seq_conflict', 409],
    [() => convs.resetConversationGuarded(999_999, undefined, {}), 'not_found', 404],
    [() => convs.compactConversationGuarded(999_999, undefined, {}), 'not_found', 404],
    [
      () => convs.resetConversationGuarded(conv.id, undefined, { expectedOwnership: 'bot' as never }),
      'validation_error',
      400,
    ],
    [() => convs.compactConversationGuarded(conv.id, undefined, { expectedStateSeq: -1 }), 'validation_error', 400],
    [() => convs.resetConversationGuarded(conv.id, { handoff: 123 as never }, {}), 'validation_error', 400],
    [() => convs.compactConversationGuarded(conv.id, { instructions: 456 as never }, {}), 'validation_error', 400],
  ]
  for (const [fn, code, status] of rejections) {
    await assertRejectsCode(fn, code, status)
  }

  kernel.stash.addRedaction('sk-reset-secret-999')
  const resetSummary = await kernel.conversations.resetConversationGuarded(
    conv.id,
    { handoff: 'resume with sk-reset-secret-999' },
    { expectedOwnership: 'helmx', expectedStateSeq: seq0 },
  )
  assert.equal(resetSummary.stateChangeSeq, seq0 + 1)
  assert.equal(resetSummary.ownedBy, 'helmx')
  const afterResetDetail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
  assert.ok(!JSON.stringify(afterResetDetail.entries).includes('sk-reset-secret-999'))

  const compactRes = await kernel.conversations.compactConversationGuarded(
    conv.id,
    { instructions: 'preserve key decisions' },
    { expectedOwnership: 'helmx', expectedStateSeq: seq0 + 1 },
  )
  assert.ok(Number.isSafeInteger(compactRes.taskId) && compactRes.taskId > 0)
  assert.equal(compactRes.conversation.stateChangeSeq, seq0 + 2)
  assert.equal(compactRes.conversation.ownedBy, 'helmx')
})

test('context ops preserve concurrent metadata updates during async SDK reset', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({ title: 'original title', tags: ['initial'] })
  const harness = (kernel as unknown as { harness: { conversation: ConversationFn } }).harness
  const realConvFn = harness.conversation.bind(harness) as ConversationFn
  let intercepted = false
  harness.conversation = (async (id: never, ctx: unknown) => {
    const handle = (await realConvFn(id, ctx)) as { reset: (...a: unknown[]) => Promise<unknown> } | undefined
    if (!handle || intercepted) return handle
    intercepted = true
    const realReset = handle.reset.bind(handle)
    handle.reset = async (...args: unknown[]) => {
      await kernel.conversations.updateConversation(conv.id, { title: 'concurrent title', tags: ['updated'] })
      return realReset(...args)
    }
    return handle
  }) as ConversationFn

  const summary = await kernel.conversations.resetConversation(conv.id, { handoff: 'fresh start' })
  assert.equal(summary.title, 'concurrent title', 'concurrent title update must survive reset')
  assert.deepEqual(summary.tags, ['updated'], 'concurrent tags update must survive reset')
  assert.equal(kernel.conversations.getConversation(conv.id).title, 'concurrent title')
})

test('markConversationOwnership rejects legacy/invalid owner values with 400 validation_error', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({ title: 'strict owner' })
  kernel.ownership.markOwnership(conv.id, 'helmx')
  assert.equal(kernel.ownership.getOwnership(conv.id), 'helmx')

  for (const fn of [
    () => kernel.ownership.markOwnership(conv.id, 'bot' as never),
    () => kernel.ownership.markOwnership(conv.id, '' as never),
    () => kernel.ownership.markOwnership(0, 'helmx'),
  ]) {
    assert.throws(fn, isHelmxError('validation_error', 400))
  }
  assert.equal(kernel.ownership.getOwnership(conv.id), 'helmx')
})

// ---------------------------------------------------------------------------
// 7. Guarded update / withdraw / delete mid-await races + untitled CAS + inheritance
// ---------------------------------------------------------------------------

test('guarded update: flipping ownership to human inside await window -> 409, zero mutation', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({ title: 'before update', ownedBy: 'helmx' })
  const seqBefore = conv.stateChangeSeq

  const barrier = barrierConversationHandle(t, kernel)
  const attempt = kernel.conversations.updateConversationGuarded(
    conv.id,
    { title: 'hijacked title', tags: ['bad'] },
    { expectedOwnership: 'helmx', expectedStateSeq: seqBefore },
  )
  await flushToBarrier()
  kernel.ownership.markOwnership(conv.id, 'human')
  barrier.release()

  await assert.rejects(attempt, isHelmxError('ownership_conflict', 409))
  const after = kernel.conversations.getConversation(conv.id)
  assert.equal(after.title, 'before update')
  assert.deepEqual(after.tags, [])
  assert.equal(after.stateChangeSeq, seqBefore)
})

test('guarded update: rejection matrix and success path (+1 seq, ownedBy preserved)', async (t) => {
  const kernel = await openTestRuntime(t)
  const humanConv = await kernel.conversations.createConversation({ title: 'human conv', ownedBy: 'human' })
  await assertRejectsCode(
    () => kernel.conversations.updateConversationGuarded(humanConv.id, { title: 'blocked' }),
    'ownership_conflict',
    409,
  )

  const helmxConv = await kernel.conversations.createConversation({ title: 'helmx conv', ownedBy: 'helmx' })
  const seq0 = helmxConv.stateChangeSeq
  await assertRejectsCode(
    () =>
      kernel.conversations.updateConversationGuarded(
        helmxConv.id,
        { title: 'stale' },
        { expectedOwnership: 'helmx', expectedStateSeq: seq0 + 5 },
      ),
    'state_seq_conflict',
    409,
  )

  const updated = await kernel.conversations.updateConversationGuarded(
    helmxConv.id,
    { title: 'helmx updated', pinned: true },
    { expectedOwnership: 'helmx', expectedStateSeq: seq0 },
  )
  assert.equal(updated.title, 'helmx updated')
  assert.equal(updated.pinned, true)
  assert.equal(updated.ownedBy, 'helmx')
  assert.equal(updated.stateChangeSeq, seq0 + 1)
})

test('guarded withdraw: flipping ownership to human inside await window -> 409, queued intact', async (t) => {
  const kernel = await openTestRuntime(t)
  const turnGate = deferred<void>()
  t.onTestFinished(() => turnGate.resolve())
  const conv = await kernel.conversations.createConversation({ title: 'withdraw race', ownedBy: 'helmx' })
  kernel.__faux.setResponses([
    (async () => { await turnGate.promise; return fauxAssistantMessage('first done') }) as never,
    fauxAssistantMessage('queued done'),
  ])
  await kernel.conversations.submitInput(conv.id, 'hold turn')
  await waitFor(() => kernel.conversations.getConversation(conv.id).status === 'working')

  const queued = await kernel.conversations.submitInput(conv.id, 'queued follow up', { whenBusy: 'followUp' })
  const subBarrier = barrierSubmissionOnce(t, kernel)

  const attempt = kernel.conversations.withdrawQueuedInputGuarded(
    conv.id,
    { submissionId: Number(queued.submissionId) },
    { expectedOwnership: 'helmx' },
  )
  await flushToBarrier()
  kernel.ownership.markOwnership(conv.id, 'human')
  subBarrier.release()

  await assert.rejects(attempt, isHelmxError('ownership_conflict', 409))
  turnGate.resolve()
  await kernel.conversations.waitForIdle(conv.id)
  assert.equal(await kernel.conversations.getLastAssistantText(conv.id), 'queued done')

  // Success path: helmx-owned conversation withdraws its own queued followUp cleanly.
  const conv2 = await kernel.conversations.createConversation({ title: 'withdraw ok', ownedBy: 'helmx' })
  const turnGate2 = deferred<void>()
  t.onTestFinished(() => turnGate2.resolve())
  kernel.__faux.setResponses([
    (async () => { await turnGate2.promise; return fauxAssistantMessage('first2 done') }) as never,
    fauxAssistantMessage('should never run'),
  ])
  await kernel.conversations.submitInput(conv2.id, 'hold turn 2')
  await waitFor(() => kernel.conversations.getConversation(conv2.id).status === 'working')
  const queued2 = await kernel.conversations.submitInput(conv2.id, 'cancel me', { whenBusy: 'followUp' })
  const withdrawRes = await kernel.conversations.withdrawQueuedInputGuarded(
    conv2.id,
    { submissionId: Number(queued2.submissionId) },
    { expectedOwnership: 'helmx' },
  )
  assert.equal(withdrawRes.status, 'withdrawn')

  turnGate2.resolve()
  await kernel.conversations.waitForIdle(conv2.id)
  assert.equal(await kernel.conversations.getLastAssistantText(conv2.id), 'first2 done')
})

test('guarded promote: flipping ownership to human inside submission barrier -> 409, then succeeds', async (t) => {
  const kernel = await openTestRuntime(t)
  const turnGate = deferred<void>()
  t.onTestFinished(() => turnGate.resolve())
  const conv = await kernel.conversations.createConversation({ title: 'promote race', ownedBy: 'helmx' })
  kernel.__faux.setResponses([
    (async () => { await turnGate.promise; return fauxAssistantMessage('first done') }) as never,
    fauxAssistantMessage('queued done'),
  ])
  await kernel.conversations.submitInput(conv.id, 'hold turn')
  await waitFor(() => kernel.conversations.getConversation(conv.id).status === 'working')

  const queued = await kernel.conversations.submitInput(conv.id, 'queued follow up', { whenBusy: 'followUp' })
  const queuedSubId = Number(queued.submissionId)
  const subBarrier = barrierSubmissionOnce(t, kernel)

  const attempt = kernel.conversations.promoteQueuedInputGuarded(
    conv.id,
    { submissionId: queuedSubId },
    { expectedOwnership: 'helmx' },
  )
  await flushToBarrier()
  kernel.ownership.markOwnership(conv.id, 'human')
  subBarrier.release()

  await assert.rejects(attempt, isHelmxError('ownership_conflict', 409))

  kernel.ownership.markOwnership(conv.id, 'helmx')
  const ok = await kernel.conversations.promoteQueuedInputGuarded(
    conv.id,
    { submissionId: queuedSubId },
    { expectedOwnership: 'helmx' },
  )
  assert.equal(ok.status, 'promoted')

  turnGate.resolve()
  await kernel.conversations.waitForIdle(conv.id)
  assert.equal(await kernel.conversations.getLastAssistantText(conv.id), 'queued done')
})

test('guarded delete: flipping ownership to human inside await window -> 409, survivor intact', async (t) => {
  const kernel = await openTestRuntime(t)
  const conv = await kernel.conversations.createConversation({ title: 'delete race', ownedBy: 'helmx' })
  const barrier = barrierConversationHandle(t, kernel)
  const attempt = kernel.conversations.deleteConversationGuarded(conv.id, {
    expectedOwnership: 'helmx',
    expectedStateSeq: conv.stateChangeSeq,
  })
  await flushToBarrier()
  kernel.ownership.markOwnership(conv.id, 'human')
  barrier.release()

  await assert.rejects(attempt, isHelmxError('ownership_conflict', 409))
  const survivor = kernel.conversations.getConversation(conv.id)
  assert.equal(survivor.id, conv.id)
  assert.equal(survivor.ownedBy, 'human')
})

test('guarded bulk delete: same-batch parent+descendant ids collapse; human/missing fail per item', async (t) => {
  const kernel = await openTestRuntime(t)
  const parent = await kernel.conversations.createConversation({ title: 'bulk parent', ownedBy: 'helmx' })
  const child = await kernel.conversations.createConversation({
    parentConversationId: parent.id,
    title: 'bulk child',
    ownedBy: 'helmx',
  })
  const grandchild = await kernel.conversations.createConversation({
    parentConversationId: child.id,
    title: 'bulk grandchild',
    ownedBy: 'helmx',
  })
  const human = await kernel.conversations.createConversation({ title: 'bulk human' })

  const result = await kernel.conversations.deleteConversationsGuarded(
    [parent.id, child.id, grandchild.id, human.id, 999999],
    { expectedOwnership: 'helmx' },
  )
  assert.deepEqual(
    [...result.deleted].sort((a, b) => a - b),
    [parent.id, child.id, grandchild.id].sort((a, b) => a - b),
  )
  assert.deepEqual(
    Object.fromEntries(result.failures.map((f) => [f.id, f.code])),
    { [human.id]: 'ownership_conflict', 999999: 'not_found' },
  )
  const remaining = new Set(kernel.conversations.listConversations().map((c) => c.id))
  assert.equal(remaining.has(parent.id) || remaining.has(child.id) || remaining.has(grandchild.id), false)
  assert.equal(remaining.has(human.id), true)
})

test('guarded submit with expectedStateSeq on untitled conversation derives title only on commit', async (t) => {
  const kernel = await openTestRuntime(t)
  const idleUntitled = await kernel.conversations.createConversation({ ownedBy: 'helmx' })
  assert.equal(idleUntitled.title, '')
  const seqIdle = idleUntitled.stateChangeSeq
  await assertRejectsCode(
    () =>
      kernel.conversations.submitInputGuarded(
        idleUntitled.id,
        'should reject when idle',
        { origin: 'agent', whenBusy: 'steer', whenIdle: 'reject' },
        { expectedOwnership: 'helmx', expectedStateSeq: seqIdle },
      ),
    'conversation_idle',
    409,
  )
  assert.equal(kernel.conversations.getConversation(idleUntitled.id).title, '')
  assert.equal(kernel.conversations.getConversation(idleUntitled.id).stateChangeSeq, seqIdle)

  kernel.__faux.setResponses([fauxAssistantMessage('untitled ok')])
  const { submissionId } = await kernel.conversations.submitInputGuarded(
    idleUntitled.id,
    'first automated task',
    { origin: 'agent' },
    { expectedOwnership: 'helmx', expectedStateSeq: seqIdle },
  )
  assert.ok(Number(submissionId) > 0)
  await kernel.conversations.waitForIdle(idleUntitled.id)
  assert.equal(kernel.conversations.getConversation(idleUntitled.id).title, 'first automated task')
  assert.equal(await kernel.conversations.getLastAssistantText(idleUntitled.id), 'untitled ok')
})

test('createConversation and forkConversation inherit parent/source ownership and honor explicit', async (t) => {
  const kernel = await openTestRuntime(t)
  const helmxParent = await kernel.conversations.createConversation({ title: 'helmx root', ownedBy: 'helmx' })
  assert.equal(helmxParent.ownedBy, 'helmx')

  const inheritedChild = await kernel.conversations.createConversation({
    title: 'inherited child',
    parentConversationId: helmxParent.id,
  })
  assert.equal(inheritedChild.ownedBy, 'helmx')
  assert.equal(kernel.ownership.getOwnership(inheritedChild.id), 'helmx')

  const explicitHumanChild = await kernel.conversations.createConversation({
    title: 'explicit human child',
    parentConversationId: helmxParent.id,
    ownedBy: 'human',
  })
  assert.equal(explicitHumanChild.ownedBy, 'human')
  assert.equal(kernel.ownership.getOwnership(explicitHumanChild.id), 'human')

  kernel.__faux.setResponses([
    fauxAssistantMessage('helmx seed answer'),
    fauxAssistantMessage('human seed answer'),
  ])
  await kernel.conversations.submitInput(helmxParent.id, 'helmx seed')
  await kernel.conversations.waitForIdle(helmxParent.id)
  const humanSource = await kernel.conversations.createConversation({ title: 'human root' })
  await kernel.conversations.submitInput(humanSource.id, 'human seed')
  await kernel.conversations.waitForIdle(humanSource.id)

  const forkOfHelmx = await kernel.conversations.forkConversation(helmxParent.id)
  assert.equal(forkOfHelmx.ownedBy, 'helmx')
  assert.equal(kernel.ownership.getOwnership(forkOfHelmx.id), 'helmx')

  const forkOfHuman = await kernel.conversations.forkConversation(humanSource.id)
  assert.equal(forkOfHuman.ownedBy, 'human')
  assert.equal(kernel.ownership.getOwnership(forkOfHuman.id), 'human')

  const forkHelmxAsHuman = await kernel.conversations.forkConversation(helmxParent.id, {
    title: 'promoted fork',
    ownedBy: 'human',
  })
  assert.equal(forkHelmxAsHuman.ownedBy, 'human')
  assert.equal(kernel.ownership.getOwnership(forkHelmxAsHuman.id), 'human')

  const forkHumanAsHelmx = await kernel.conversations.forkConversation(humanSource.id, {
    title: 'automated fork',
    ownedBy: 'helmx',
  })
  assert.equal(forkHumanAsHelmx.ownedBy, 'helmx')
  assert.equal(kernel.ownership.getOwnership(forkHumanAsHelmx.id), 'helmx')

  await assertRejectsCode(
    () => kernel.conversations.forkConversation(humanSource.id, { ownedBy: 'bot' as never }),
    'validation_error',
    400,
  )
})

test('createConversation validates parentConversationId (400 invalid, 404 missing/deleted)', async (t) => {
  const kernel = await openTestRuntime(t)
  for (const badParent of [0, -1, 1.5, '1' as never]) {
    await assertRejectsCode(
      () => kernel.conversations.createConversation({ parentConversationId: badParent }),
      'validation_error',
      400,
    )
  }
  await assertRejectsCode(
    () => kernel.conversations.createConversation({ parentConversationId: 999999 }),
    'not_found',
    404,
  )

  const parent = await kernel.conversations.createConversation({ title: 'temp parent' })
  await kernel.conversations.deleteConversation(parent.id)
  await assertRejectsCode(
    () => kernel.conversations.createConversation({ parentConversationId: parent.id }),
    'not_found',
    404,
  )
})

test('A1-Path 4: HTTP process token parity, agent origin, CAS, and self-mutation/approval guard', async (t) => {
  const kernel = await openTestRuntime(t)
  const proc = kernel.processTokens.createProcessToken()
  t.onTestFinished(() => proc.dispose())

  const { token: userToken } = await kernel.auth.setup('user-password-123456')
  const handler = createHubHandler(kernel as unknown as KernelHttpTarget)
  const req = async (bearer: string, method: string, path: string, body?: unknown) => {
    const response = await handler(
      new Request(`http://127.0.0.1:3202${path}`, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    )
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }

  const createdDefault = await req(proc.token, 'POST', '/api/conversations', { title: 'proc-default-human' })
  assert.equal(createdDefault.status, 201)
  assert.equal(createdDefault.body.ownedBy, 'human')
  const humanTargetId = Number(createdDefault.body.id)

  const createdHelmx = await req(proc.token, 'POST', '/api/conversations', {
    title: 'proc-explicit-helmx',
    ownedBy: 'helmx',
  })
  assert.equal(createdHelmx.status, 201)
  assert.equal(createdHelmx.body.ownedBy, 'helmx')
  const helmxId = Number(createdHelmx.body.id)

  assert.equal(kernel.ownership.getOwnership(humanTargetId), 'human')
  kernel.__faux.setResponses([fauxAssistantMessage('proc seed reply'), fauxAssistantMessage('action send reply')])
  const sentHuman = await req(proc.token, 'POST', `/api/conversations/${humanTargetId}/input`, {
    text: 'run on human target',
    origin: 'human',
  })
  assert.equal(sentHuman.status, 202)
  await kernel.conversations.waitForIdle(humanTargetId)
  const detail = await kernel.conversations.getConversationDetail(humanTargetId, { limit: 20 })
  const inputEntry = detail.entries.find((e) => e.kind === 'helmx.input')
  assert.equal((inputEntry?.data as { origin?: string } | undefined)?.origin, 'agent')

  const forkedHuman = await req(proc.token, 'POST', `/api/conversations/${humanTargetId}/fork`, {
    title: 'proc-fork-of-human',
  })
  assert.equal(forkedHuman.status, 201)
  assert.equal(forkedHuman.body.ownedBy, 'human')
  assert.equal(forkedHuman.body.parentConversationId, undefined)
  assert.equal(forkedHuman.body.forkedFrom?.conversationId, humanTargetId)
  const forkedId = Number(forkedHuman.body.id)

  const curSeq = kernel.conversations.getConversation(humanTargetId).stateChangeSeq
  const stalePatch = await req(proc.token, 'PATCH', `/api/conversations/${humanTargetId}`, {
    title: 'stale',
    expectedStateSeq: curSeq + 99,
  })
  assert.equal(stalePatch.status, 409)
  assert.equal(stalePatch.body.error.code, 'state_seq_conflict')

  const okPatch = await req(proc.token, 'PATCH', `/api/conversations/${humanTargetId}`, {
    title: 'proc-updated-human',
    expectedStateSeq: curSeq,
  })
  assert.equal(okPatch.status, 200)
  assert.equal(okPatch.body.title, 'proc-updated-human')

  assert.equal((await req(proc.token, 'POST', `/api/conversations/${humanTargetId}/reset`, {})).status, 200)
  assert.equal((await req(proc.token, 'POST', '/api/actions/core:plugins/list', { input: {} })).status, 200)
  const sendActionHuman = await req(proc.token, 'POST', '/api/actions/core:conversations/send', {
    input: { conversationId: humanTargetId, text: 'followup via action on human' },
  })
  assert.equal(sendActionHuman.status, 200)
  await kernel.conversations.waitForIdle(humanTargetId)

  const selfScoped = proc.tokenForScope({ nodeId: 'local', conversationId: humanTargetId })
  const otherScoped = proc.tokenForScope({ nodeId: 'local', conversationId: helmxId })

  for (const [method, path, body] of [
    ['POST', `/api/conversations/${humanTargetId}/continue`],
    ['POST', `/api/conversations/${humanTargetId}/abort`],
    ['POST', `/api/conversations/${humanTargetId}/reset`, {}],
    ['DELETE', `/api/conversations/${humanTargetId}`],
  ] as const) {
    const selfRes = await req(selfScoped, method, path, body)
    assert.equal(selfRes.status, 409, `${method} ${path} must reject self-mutation`)
    assert.equal(selfRes.body.error.code, 'self_mutation_forbidden')
  }

  const selfBulk = await req(selfScoped, 'POST', '/api/conversations/bulk-delete', {
    ids: [forkedId, humanTargetId],
  })
  assert.equal(selfBulk.status, 409)
  assert.equal(selfBulk.body.error.code, 'self_mutation_forbidden')
  assert.ok(kernel.conversations.getConversation(forkedId))

  const pendingAsk = kernel.asks.createAsk({
    id: 'ask-http-proc-self',
    conversationId: humanTargetId,
    title: 'Approve?',
    fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
  })
  const selfAnswer = await req(selfScoped, 'POST', '/api/asks/ask-http-proc-self/answer', {
    answers: { ok: 'true' },
  })
  assert.equal(selfAnswer.status, 409)
  assert.equal(selfAnswer.body.error.code, 'self_mutation_forbidden')

  const crossAnswer = await req(otherScoped, 'POST', '/api/asks/ask-http-proc-self/answer', {
    answers: { ok: 'true' },
  })
  assert.equal(crossAnswer.status, 200)
  assert.equal((await pendingAsk).status, 'answered')

  const bulkOk = await req(otherScoped, 'POST', '/api/conversations/bulk-delete', {
    ids: [forkedId, humanTargetId],
  })
  assert.equal(bulkOk.status, 200)
  assert.deepEqual(bulkOk.body.deleted, [forkedId, humanTargetId])
  assert.equal((await req(proc.token, 'DELETE', `/api/conversations/${helmxId}`)).status, 200)

  const userPatch = await req(userToken, 'PATCH', '/api/conversations/1', { title: 'Human Renamed' })
  assert.equal(userPatch.status, 200)
  assert.equal(userPatch.body.title, 'Human Renamed')
})

// ---------------------------------------------------------------------------
// 8. Cascade deletion admission barrier & active-child-abort deadlock immunity
// ---------------------------------------------------------------------------

test('cascade delete blocks concurrent child submitInput across await window (single & bulk)', async (t) => {
  for (const mode of ['single', 'bulk'] as const) {
    const kernel = await openTestRuntime(t)
    const parent = await kernel.conversations.createConversation({ title: `parent-${mode}` })
    const child = await kernel.conversations.createConversation({
      title: `child-${mode}`,
      parentConversationId: parent.id,
    })

    kernel.__faux.setResponses([fauxAssistantMessage('zombie reply must never run')])
    const barrier = barrierConversationHandle(t, kernel)
    const deleting =
      mode === 'single'
        ? kernel.conversations.deleteConversation(parent.id)
        : kernel.conversations.deleteConversations([parent.id]).then((res) => {
            assert.deepEqual(res.deleted, [parent.id])
            assert.deepEqual(res.failures, [])
          })
    await flushToBarrier()

    const childSubmit = kernel.conversations.submitInput(child.id, 'late child turn during parent delete')
    barrier.release()

    await Promise.all([deleting, assert.rejects(childSubmit, isHelmxError('not_found', 404))])
    assert.equal(kernel.__faux.getPendingResponseCount(), 1)
    assert.deepEqual(
      kernel.conversations.listConversations({ ownedBy: undefined }).filter(
        (c) => c.id === parent.id || c.id === child.id,
      ),
      [],
    )
  }
})

test('deleting active parent with live spawned child completes without deadlocking', async (t) => {
  const kernel = await openTestRuntime(t)
  await kernel.plugins.register({
    id: 'test:delegate-child',
    definePlugin(ctx) {
      ctx.tool({
        name: 'delegate_child',
        description: 'Spawn a live child turn tied to parent abort signal',
        inputSchema: { type: 'object', properties: {} },
        async execute(_args, context) {
          return await ctx.host.spawnAgent({
            parentConversationId: context.conversationId!,
            prompt: 'run long background command',
            title: 'Active Spawned Child',
            signal: context.signal,
          })
        },
      })
    },
  })
  kernel.refreshPluginTools()

  const parent = await kernel.conversations.createConversation({ title: 'Parent with spawned child' })
  kernel.__faux.setResponses([
    fauxAssistantMessage([fauxToolCall('delegate_child', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 10 && echo never' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('should not complete'),
  ])

  kernel.conversations.submitInput(parent.id, 'delegate to active child').catch(() => {})
  await waitFor(
    () =>
      kernel.conversations
        .listConversations({ parentConversationId: parent.id })
        .some((c) => c.status === 'working'),
    10_000,
  )
  const child = kernel.conversations.listConversations({ parentConversationId: parent.id })[0]!
  assert.equal(child.ownedBy, 'helmx')

  await kernel.conversations.deleteConversation(parent.id)
  assert.deepEqual(kernel.conversations.listConversations({ parentConversationId: parent.id }), [])
  assert.throws(() => kernel.conversations.getConversation(parent.id), isHelmxError('not_found', 404))
  assert.throws(() => kernel.conversations.getConversation(child.id), isHelmxError('not_found', 404))
})
