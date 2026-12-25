/**
 * End-to-end tests for `queuedInputs` (steer / followUp pending-input pills):
 * 1. Pure `deriveConversationLive` projection from `pi.inbox`;
 * 2. Real SDK `ConversationTracker` queuing & draining;
 * 3. `KernelRuntime` SSE snapshot recovery, default `whenBusy`, `onAbort: 'keep'`, withdraw, promote, and report meta.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { HelmxError, type ConversationLive } from '@helmx/protocol'
import { MAX_INPUT_BYTES, MAX_INPUT_ENTRY_BYTES, MAX_QUEUED_INPUT_BYTES, MAX_QUEUED_INPUTS, submitDurableInput } from '../src/runtime/conversation-service/input-rewind.js'
import type { ConversationTracker } from '../src/runtime/conversations.js'
import { deriveConversationLive, type InboxItemLike } from '../src/runtime/entries.js'
import type { KernelRuntime } from '../src/runtime/index.js'
import { assertRejectsCode, deferred, makeFauxModels, useTempDir, waitFor } from './helpers.js'
import { findLive, holdNextTurn, makeConvMeta, registerHoldTool, openTrackerHarness } from './helpers/conv-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

const mirrorOf = (k: KernelRuntime, cid: number) => {
  const tracker = (k as unknown as { tracker: ConversationTracker }).tracker
  return { tracker, mirror: tracker.core.mirrors.get(cid) }
}
const waitQueued = (k: KernelRuntime, cid: number, n: number) =>
  waitFor(() => (findLive(k, cid)?.queuedInputs?.length ?? 0) === n, 5_000)

describe('deriveConversationLive queuedInputs', () => {
  it('orders steer ahead of followUp, skips invalid items, handles attachments & plain-object meta', () => {
    const ordered = deriveConversationLive(7, undefined, 999, [
      { id: 11, mode: 'followUp', entry: { kind: 'helmx.input', data: { id: 'fu-1', text: 'queued follow-up', origin: 'human', createdAt: 200 } } },
      { id: 12, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'st-1', text: 'steer instruction', origin: 'agent', createdAt: 100 } } },
      { id: 13, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'st-2', text: 'second steer', origin: 'trigger', createdAt: 150 } } },
    ]).queuedInputs!
    assert.deepEqual(ordered.map((q) => [q.id, q.submissionId, q.mode, q.origin, q.createdAt]), [
      ['st-1', 12, 'steer', 'agent', 100], ['st-2', 13, 'steer', 'trigger', 150], ['fu-1', 11, 'followUp', 'human', 200],
    ])

    const filtered = deriveConversationLive(1, undefined, 50, [
      { id: 1, mode: 'write', entry: { kind: 'helmx.note', data: { id: 'w', text: 'write' } } },
      { id: 2, mode: 'steer', entry: { kind: 'pi.user', data: { id: 'x', text: 'non-helmx.input' } } },
      { id: 3, mode: 'followUp', entry: { kind: 'helmx.input', data: { text: 'missing id' } } },
      { id: 4, mode: 'followUp', entry: { kind: 'helmx.input', data: { id: 'no-text' } } },
      { id: 5, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'ok-1', text: 'valid item' } } },
    ] satisfies InboxItemLike[]).queuedInputs!
    assert.deepEqual(filtered.map((q) => [q.id, q.origin, q.createdAt]), [['ok-1', 'human', 50]])

    const att = [{ id: 'art_1', name: 'a.png', mimeType: 'image/png', size: 5 }]
    assert.equal(deriveConversationLive(1, undefined, 10, [{ id: 9, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'q-1', text: 'a', attachments: att } } }]).queuedInputs?.[0]?.attachments?.length, 1)
    assert.equal(deriveConversationLive(1, undefined, 10, [{ id: 9, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'q-2', text: 'b', attachments: [] } } }]).queuedInputs?.[0]?.attachments, undefined)
    assert.equal(deriveConversationLive(1, undefined, 10, []).queuedInputs, undefined)

    const meta = { renderer: 'workflow:background-report', backgroundRunId: 'wf_9', report: { runId: 'wf_9', status: 'completed' } }
    const withMeta = deriveConversationLive(1, undefined, 200, [
      { id: 21, mode: 'steer', entry: { kind: 'helmx.input', data: { id: 'q-ok', text: 'report', origin: 'agent', createdAt: 100, meta } } },
      { id: 22, mode: 'followUp', entry: { kind: 'helmx.input', data: { id: 'q-arr', text: 'bad', origin: 'agent', createdAt: 101, meta: ['not', 'plain'] } } },
    ]).queuedInputs!
    assert.deepEqual(withMeta[0]?.meta, meta)
    assert.equal(withMeta[1]?.meta, undefined)
  })
})

describe('ConversationTracker & KernelRuntime queuedInputs', () => {
  it('ConversationTracker emits queued steer/followUp in live (steer first) and clears once consumed', async (t) => {
    const dir = useTempDir(t, 'helmx-queued-')
    const { database: db, store, harness, faux, makeTracker } = await openTrackerHarness(dir, {
      settings: { followUpMode: 'all', steeringMode: 'all' },
    })
    const lives: ConversationLive[] = []
    const tracker = makeTracker({ onLiveChanged: (live) => { lives.push(live) } })
    const conv = await harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } }, BACKGROUND_CONTEXT)
    const id = conv.id as number
    t.onTestFinished(async () => {
      tracker.stopObserving(id)
      await harness.close(BACKGROUND_CONTEXT)
      const err = await store.close()
      await db.close()
      if (err !== undefined) throw new HelmxError('store_flush_failed', String(err), 500)
    })
    store.upsertConv(makeConvMeta(id))
    await tracker.observe(id)

    faux.setResponses([fauxAssistantMessage('first turn answer')])
    const send = (reqId: string, text: string, createdAt: number, whenBusy?: 'steer' | 'followUp') =>
      conv.submit({ type: 'input', content: text, ...(whenBusy ? { whenBusy } : {}), entry: { kind: 'helmx.input', data: { id: reqId, text, origin: 'human', createdAt } }, requestId: reqId }, BACKGROUND_CONTEXT)
    await send('base-1', 'first turn question', 1)
    await waitFor(() => lives.length >= 1 || tracker.hasLiveWork(id), 5_000)
    await send('q-fu', 'queued follow-up input', 2, 'followUp')
    await send('q-st', 'steer supplement input', 3, 'steer')

    await waitFor(() => lives.some((l) => (l.queuedInputs?.length ?? 0) >= 2), 5_000)
    assert.deepEqual(lives.findLast((l) => (l.queuedInputs?.length ?? 0) >= 2)!.queuedInputs!.map((q) => [q.id, q.mode]), [['q-st', 'steer'], ['q-fu', 'followUp']])

    faux.appendResponses([fauxAssistantMessage('second turn answer')])
    await conv.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => (lives.at(-1)?.queuedInputs ?? []).every((q) => q.id !== 'q-st' && q.id !== 'q-fu'), 5_000)
    assert.equal((lives.at(-1)?.queuedInputs ?? []).some((q) => q.id === 'q-st' || q.id === 'q-fu'), false)
  })

  it('readQueuedInput returns the untruncated queued input, null once it leaves the queue, and 404 for foreign submissions', async (t) => {
    const k = await openTestRuntime(t, { prefix: 'helmx-queued-read-' })
    const turn = holdNextTurn(k, t)
    const conv = await k.conversations.createConversation({ title: 'read queued' })
    await k.conversations.submitInput(conv.id, 'first turn question')
    await turn.started
    const original = '大草稿'.repeat(5000)
    const meta = { renderer: 'ext:custom-report', seq: 7, nested: { ok: true } }
    const admission = await k.conversations.submitInput(conv.id, original, { whenBusy: 'steer', meta })
    assert.equal(admission.status, 'accepted')
    if (admission.status !== 'accepted') return
    await waitQueued(k, conv.id, 1)

    // 实时预览被裁剪且显式标记；完整读取不受传输预算影响，元数据原样返回。
    const preview = findLive(k, conv.id)!.queuedInputs![0]!
    assert.ok(preview.truncated === true && preview.text.length < original.length)
    const queued = await k.conversations.readQueuedInput(conv.id, admission.submissionId)
    assert.ok(queued !== undefined)
    assert.deepEqual([queued!.conversationId, queued!.submissionId, queued!.mode], [conv.id, admission.submissionId, 'steer'])
    assert.equal(queued!.input.text, original)
    assert.deepEqual(queued!.input.meta, meta)
    assert.equal(queued!.input.origin, 'human')
    assert.equal('whenBusy' in queued!.input, false)

    const other = await k.conversations.createConversation({ title: 'other conversation' })
    await assertRejectsCode(() => k.conversations.readQueuedInput(other.id, admission.submissionId), 'not_found', 404)
    await assertRejectsCode(() => k.conversations.readQueuedInput(conv.id, 0), 'validation_error', 400)

    // 消费后离开队列：返回 undefined，调用方改读落地条目，排队快照绝不覆盖历史。
    turn.resolve('first turn answer')
    k.__faux.appendResponses([fauxAssistantMessage('steer consumed')])
    await k.conversations.waitForIdle(conv.id)
    await waitFor(() => (findLive(k, conv.id)?.queuedInputs?.length ?? 0) === 0, 5_000)
    assert.equal(await k.conversations.readQueuedInput(conv.id, admission.submissionId), undefined)
  })

  it('counts raw SDK inputs and admits only one concurrent input into the last queue slot', async (t) => {
    const k = await openTestRuntime(t, { prefix: 'helmx-queue-count-' })
    const turn = holdNextTurn(k, t)
    const { id } = await k.conversations.createConversation({ title: 'queue budget' })
    await k.conversations.submitInput(id, 'running')
    await turn.started
    const harness = (k as unknown as { harness: Harness }).harness
    const conversation = (await harness.conversation(id as never, BACKGROUND_CONTEXT))!
    const send = (requestId: string, whenBusy: 'steer' | 'followUp') => submitDurableInput({
      harness, conversation, conversationId: id, whenBusy, content: requestId,
      input: { id: requestId, text: requestId, origin: 'agent', createdAt: 1 },
    })
    for (let n = 0; n < MAX_QUEUED_INPUTS - 2; n++) await send(`queued-${n}`, 'followUp')
    const raw = conversation.submit({ type: 'input', content: 'direct SDK item', whenBusy: 'steer' }, BACKGROUND_CONTEXT)
    const results = await Promise.allSettled([send('first', 'steer'), send('second', 'followUp')])
    assert.equal((await (await raw).status(BACKGROUND_CONTEXT)).status, 'queued')
    const accepted = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
    assert.equal(accepted.length, 1)
    const rejection = results.find((result) => result.status === 'rejected')
    assert.ok(rejection?.reason instanceof HelmxError && rejection.reason.code === 'conversation_queue_full' && rejection.reason.status === 429)
    assert.equal((rejection.reason.details as { queuedCount?: number })?.queuedCount, MAX_QUEUED_INPUTS)
    const acceptedId = (await accepted[0]!.submission.status(BACKGROUND_CONTEXT)).requestId!
    assert.equal((await send(acceptedId, 'steer')).submissionId, accepted[0]!.submissionId)
    assert.equal(await accepted[0]!.submission.abort(BACKGROUND_CONTEXT), 'aborted')
    await send('after-withdrawal', 'steer')
    await k.conversations.abortConversation(id)
  })

  it('enforces UTF-8 message limits and counts expanded content against the shared byte budget', async (t) => {
    const { models, faux } = makeFauxModels()
    const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, BACKGROUND_CONTEXT)
    const started = deferred<void>()
    const release = deferred<void>()
    t.onTestFinished(async () => { release.resolve(); await harness.close(BACKGROUND_CONTEXT) })
    faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('done') }])
    const conversation = await harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } }, BACKGROUND_CONTEXT)
    const conversationId = Number(conversation.id)
    const send = (requestId: string, content: string, text = 'visible input') => submitDurableInput({
      harness, conversation, conversationId, whenBusy: 'followUp', content,
      input: { id: requestId, text, origin: 'human', createdAt: 1 },
    })
    await assertRejectsCode(() => send('visible-over-limit', 'small', '字'.repeat(Math.ceil(MAX_INPUT_ENTRY_BYTES / 3))), 'conversation_input_too_large', 413)
    await assertRejectsCode(() => send('expanded-over-limit', 'x'.repeat(MAX_INPUT_BYTES)), 'conversation_input_too_large', 413)
    await send('running', 'first input')
    await started.promise
    const half = 'a'.repeat(MAX_QUEUED_INPUT_BYTES / 2)
    const queued = await send('large-queued', half)
    assert.equal((await queued.submission.status(BACKGROUND_CONTEXT)).status, 'queued')
    await assertRejectsCode(() => send('too-many-bytes', half), 'conversation_queue_full', 429)
    assert.deepEqual((await harness.inspect(BACKGROUND_CONTEXT)).submissions.map((sub) => sub.requestId), ['running', 'large-queued'])
    await queued.submission.abort(BACKGROUND_CONTEXT)
    const retry = await send('too-many-bytes', half)
    assert.equal((await retry.submission.status(BACKGROUND_CONTEXT)).status, 'queued')
    await retry.submission.abort(BACKGROUND_CONTEXT)
    release.resolve()
    await conversation.waitForIdle(BACKGROUND_CONTEXT)
  })

  it('snapshot preserves queuedInputs, default whenBusy=steer, explicit followUp queues, reject 409, idle omits live', async (t) => {
    const k = await openTestRuntime(t, { prefix: 'helmx-queued-snap-' })
    const turn = holdNextTurn(k, t)
    const conv = await k.conversations.createConversation({ title: 'default steer & snapshot' })
    const s1 = k.conversations.submitInput(conv.id, 'first turn question')
    await turn.started

    // Omitted whenBusy defaults to steer.
    await k.conversations.submitInput(conv.id, 'omitted whenBusy supplement')
    await waitQueued(k, conv.id, 1)
    assert.deepEqual(findLive(k, conv.id)!.queuedInputs!.map((q) => [q.mode, q.text]), [['steer', 'omitted whenBusy supplement']])

    await k.conversations.submitInput(conv.id, 'explicit queued follow-up', { whenBusy: 'followUp' })
    await waitQueued(k, conv.id, 2)
    const queued = findLive(k, conv.id)!.queuedInputs!
    const byText = new Map(queued.map((q) => [q.text, q]))
    assert.ok(byText.get('omitted whenBusy supplement')?.mode === 'steer' && byText.get('explicit queued follow-up')?.mode === 'followUp')
    assert.ok(queued.every((q) => q.id !== '' && q.submissionId > 0 && q.origin === 'human'))
    await assertRejectsCode(() => k.conversations.submitInput(conv.id, 'rejected', { whenBusy: 'reject' }), 'conversation_busy', 409)

    turn.resolve('first turn answer')
    k.__faux.appendResponses([fauxAssistantMessage('follow-up answer')])
    await s1
    await k.conversations.waitForIdle(conv.id)
    await waitQueued(k, conv.id, 0)
    assert.equal(findLive(k, conv.id), undefined)

    const detail = await k.conversations.getConversationDetail(conv.id, { limit: 50 })
    const stored = detail.entries.filter((e) => e.kind === 'helmx.input').map((e) => (e.data ?? {}) as { text?: string; whenBusy?: string }).find((d) => d.text === 'omitted whenBusy supplement')
    assert.equal(stored?.whenBusy, 'steer')
  })

  it('onAbort keep: human/agent-report/trigger survive abort and drain on continue or fresh submit', async (t) => {
    const k = await openTestRuntime(t, { prefix: 'helmx-queued-keep-' })
    const turn1 = holdNextTurn(k, t, 'unused aborted reply')
    const settledEvents: Array<{ conversationId: number; outcome: string; texts: string[] }> = []
    t.onTestFinished(k.events.subscribe((f) => {
      if (f.event.type !== 'turn.settled') return
      const p = f.event.payload as { conversation?: { id?: number }; outcome?: string; inputs?: Array<{ text?: string }> }
      if (typeof p.conversation?.id === 'number') settledEvents.push({ conversationId: p.conversation.id, outcome: String(p.outcome ?? ''), texts: (p.inputs ?? []).map((i) => i.text ?? '') })
    }))

    const conv = await k.conversations.createConversation({ title: 'keep-on-abort' })
    const s1 = k.conversations.submitInput(conv.id, 'first turn question').catch(() => {})
    await turn1.started
    await waitFor(() => k.conversations.getConversation(conv.id).status === 'working', 5_000)

    await k.conversations.submitInput(conv.id, 'human steer kept', { origin: 'human', whenBusy: 'steer' })
    await k.conversations.deliverAgentReport(conv.id, 'subagent report kept', {
      requestId: 'rep-keep-1',
      whenBusy: 'steer',
      meta: { renderer: 'workflow:background-report', kind: 'subagent_report', report: { runId: 'wf_1', name: 'worker', status: 'completed', otherRunningTasks: [] } },
    })
    await k.conversations.submitInput(conv.id, 'trigger followup kept', { origin: 'trigger', whenBusy: 'followUp' })
    await waitQueued(k, conv.id, 3)

    await k.conversations.abortConversation(conv.id)
    await k.conversations.waitForIdle(conv.id)
    await s1
    assert.equal(k.conversations.getConversation(conv.id).status, 'idle')
    assert.deepEqual(settledEvents.find((e) => e.conversationId === conv.id && e.outcome === 'aborted')?.texts, ['first turn question'])
    assert.deepEqual((findLive(k, conv.id)?.queuedInputs ?? []).map((q) => [q.origin, q.text]), [
      ['human', 'human steer kept'], ['agent', 'subagent report kept'], ['trigger', 'trigger followup kept'],
    ])
    assert.deepEqual(k.activitySnapshot(), { activeConversations: 0, activeCompactions: 0, queuedConversations: 0, settlingConversations: 0 })
    const { tracker, mirror } = mirrorOf(k, conv.id)
    assert.equal(tracker.isConversationBusy(conv.id), false)
    assert.equal(tracker.hasRunnableWork(conv.id), false)
    assert.equal(mirror?.trackedInputs.size, 3)
    assert.equal(mirror?.submissionIndex.size, 3)

    // Draining via continueConversation commits all 3 kept inputs in order and cleans tracking.
    k.__faux.setResponses([fauxAssistantMessage('continued answer')])
    await k.conversations.continueConversation(conv.id)
    await k.conversations.waitForIdle(conv.id)
    await waitQueued(k, conv.id, 0)
    assert.deepEqual(
      (await k.conversations.getConversationDetail(conv.id, { limit: 50 })).entries.filter((e) => e.kind === 'helmx.input').map((e) => [(e.data as { origin?: string }).origin, (e.data as { text?: string }).text]),
      [['human', 'first turn question'], ['human', 'human steer kept'], ['agent', 'subagent report kept'], ['trigger', 'trigger followup kept']],
    )
    assert.equal(mirror?.trackedInputs.size ?? 0, 0)
    assert.equal(mirror?.submissionIndex.size ?? 0, 0)

    // Fresh submit while a kept item is dormant drains both.
    const turn2 = holdNextTurn(k, t)
    const s2 = k.conversations.submitInput(conv.id, 'turn before second abort').catch(() => {})
    await turn2.started
    await k.conversations.submitInput(conv.id, 'kept before new submit', { origin: 'human', whenBusy: 'followUp' })
    await waitQueued(k, conv.id, 1)
    await k.conversations.abortConversation(conv.id)
    await k.conversations.waitForIdle(conv.id)
    await s2

    k.__faux.setResponses([fauxAssistantMessage('drained with new submit')])
    await k.conversations.submitInput(conv.id, 'fresh message after abort')
    await k.conversations.waitForIdle(conv.id)
    await waitQueued(k, conv.id, 0)
    const texts2 = (await k.conversations.getConversationDetail(conv.id, { limit: 50 })).entries.filter((e) => e.kind === 'helmx.input').map((e) => (e.data as { text?: string }).text)
    assert.ok(texts2.includes('kept before new submit') && texts2.includes('fresh message after abort'))
    assert.equal(mirror?.trackedInputs.size ?? 0, 0)
    assert.equal(mirror?.submissionIndex.size ?? 0, 0)
  })

  it('withdrawQueuedInput discards kept items while idle; whenIdle=reject withdraws on guarded abort', async (t) => {
    const k = await openTestRuntime(t, { prefix: 'helmx-queued-discard-' })
    const turn = holdNextTurn(k, t)
    const conv = await k.conversations.createConversation({ title: 'discard-kept' })
    const s1 = k.conversations.submitInput(conv.id, 'initial turn').catch(() => {})
    await turn.started
    const original = '大草稿'.repeat(5000)
    const q1 = await k.conversations.submitInput(conv.id, original, { whenBusy: 'steer' })
    assert.equal(q1.status, 'accepted')
    const q2 = await k.conversations.submitInput(conv.id, 'kept two', { whenBusy: 'followUp' })
    assert.equal(q2.status, 'accepted')
    await waitQueued(k, conv.id, 2)
    await k.conversations.abortConversation(conv.id)
    await k.conversations.waitForIdle(conv.id)
    await s1

    assert.ok((findLive(k, conv.id)?.queuedInputs?.[0]?.text.length ?? 0) < original.length)
    const withdrawn = await k.conversations.withdrawQueuedInput(conv.id, { submissionId: Number(q1.submissionId) })
    assert.equal(withdrawn.status, 'withdrawn')
    assert.equal(withdrawn.input?.text, original)
    await waitQueued(k, conv.id, 1)
    assert.equal(findLive(k, conv.id)!.queuedInputs![0]!.text, 'kept two')
    const { mirror } = mirrorOf(k, conv.id)
    assert.equal(mirror?.trackedInputs.size, 1)
    assert.equal(mirror?.submissionIndex.size, 1)

    assert.equal((await k.conversations.withdrawQueuedInput(conv.id, { submissionId: Number(q2.submissionId) })).status, 'withdrawn')
    await waitQueued(k, conv.id, 0)
    assert.equal(mirror?.trackedInputs.size ?? 0, 0)
    assert.equal(mirror?.submissionIndex.size ?? 0, 0)

    const turn2 = holdNextTurn(k, t)
    const hConv = await k.conversations.createConversation({ title: 'helmx-steer' })
    k.ownership.markOwnership(hConv.id, 'helmx')
    const hs = k.conversations.submitInputGuarded(hConv.id, 'initial automated turn', { origin: 'agent' }, { expectedOwnership: 'helmx' }).catch(() => {})
    await turn2.started
    await k.conversations.submitInputGuarded(hConv.id, 'live-only steer', { origin: 'agent', whenBusy: 'steer', whenIdle: 'reject' }, { expectedOwnership: 'helmx' })
    await waitQueued(k, hConv.id, 1)
    await k.conversations.abortConversationGuarded(hConv.id, { expectedOwnership: 'helmx' })
    await k.conversations.waitForIdle(hConv.id)
    await hs
    await waitQueued(k, hConv.id, 0)
    const { mirror: hm } = mirrorOf(k, hConv.id)
    assert.ok((hm?.trackedInputs.size ?? 0) === 0 && (hm?.submissionIndex.size ?? 0) === 0)
  })

  it('promoteQueuedInput flips followUp->steer at postTools boundary & deliverAgentReport preserves meta', async (t) => {
    const k = await openTestRuntime(t, { prefix: 'helmx-queued-promote-' })
    const hold = await registerHoldTool(k, t, 'ext:hold-step', 'hold_step')
    let mixedSubmission: number | undefined = -1
    k.__faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall('hold_step', {})], { stopReason: 'toolUse' }),
      () => { mixedSubmission = k.conversations.getConversation(conv.id).runSubmissionId; return fauxAssistantMessage('after steer postTools boundary') },
    ])
    const conv = await k.conversations.createConversation({ title: 'promote-test' })
    const other = await k.conversations.createConversation({ title: 'other-conv' })

    const first = await k.conversations.submitInput(conv.id, 'start multi-step turn', { whenBusy: 'steer' })
    await hold.started
    assert.equal(first.status, 'accepted')
    assert.equal(k.conversations.getConversation(conv.id).runSubmissionId, first.submissionId)
    const qFollow = await k.conversations.submitInput(conv.id, 'agent progress report', { origin: 'agent', whenBusy: 'followUp', meta: { renderer: 'ext:custom-report', seq: 7 } })
    assert.equal(qFollow.status, 'accepted')
    await waitFor(() => findLive(k, conv.id)?.queuedInputs?.[0]?.mode === 'followUp', 5_000)

    await assertRejectsCode(() => k.conversations.promoteQueuedInput(other.id, { submissionId: Number(qFollow.submissionId) }), 'not_found', 404)
    assert.deepEqual(await k.conversations.promoteQueuedInput(conv.id, { submissionId: Number(qFollow.submissionId) }), { status: 'promoted' })
    await waitFor(() => findLive(k, conv.id)?.queuedInputs?.[0]?.mode === 'steer', 5_000)
    const live = findLive(k, conv.id)!.queuedInputs![0]!
    assert.ok(live.mode === 'steer' && live.origin === 'agent' && live.text === 'agent progress report')
    assert.deepEqual(live.meta, { renderer: 'ext:custom-report', seq: 7 })
    assert.deepEqual(await k.conversations.promoteQueuedInput(conv.id, { submissionId: Number(qFollow.submissionId) }), { status: 'already_steer' })

    // Also deliverAgentReport while busy on same tool hold and verify meta.renderer & meta.report in live.
    const reportMeta = { renderer: 'workflow:background-report', backgroundRunId: 'wf_queued_1', kind: 'subagent_report', report: { runId: 'wf_queued_1', status: 'completed', result: 'all checks passed', otherRunningTasks: [] } }
    await k.conversations.deliverAgentReport(conv.id, '后台子代理任务已结算', { whenBusy: 'steer', requestId: 'helmx:subagent-report:wf_queued_1', meta: reportMeta })
    await waitQueued(k, conv.id, 2)
    const repLive = findLive(k, conv.id)!.queuedInputs!.find((q) => q.id === 'helmx:subagent-report:wf_queued_1')!
    assert.ok(repLive.mode === 'steer' && repLive.origin === 'agent')
    assert.deepEqual(repLive.meta, reportMeta)

    hold.release()
    await k.conversations.waitForIdle(conv.id)
    assert.equal(mixedSubmission, undefined)
    assert.equal(k.conversations.getConversation(conv.id).runSubmissionId, undefined)
    const detail = await k.conversations.getConversationDetail(conv.id, { limit: 30 })
    const aIdx = detail.entries.findIndex((e) => e.kind === 'helmx.input' && (e.data as { text?: string })?.text === 'agent progress report')
    const bIdx = detail.entries.findIndex((e) => e.kind === 'pi.assistant' && JSON.stringify(e.model ?? []).includes('after steer postTools boundary'))
    assert.ok(aIdx >= 0 && bIdx > aIdx)
    const data = detail.entries[aIdx]!.data as Record<string, unknown>
    assert.equal(data.origin, 'agent')
    assert.deepEqual(data.meta, { renderer: 'ext:custom-report', seq: 7 })

    const res3 = await k.conversations.promoteQueuedInput(conv.id, { submissionId: Number(qFollow.submissionId) })
    assert.ok((res3.status === 'already_placed' || res3.status === 'settled') && typeof res3.entryId === 'number')
  })
})
