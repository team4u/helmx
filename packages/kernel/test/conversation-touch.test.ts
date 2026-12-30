import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, vi } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { useTempDir, withResource } from './helpers.js'
import { collectSettled, holdNextTurn, openTrackerHarness, recordUpserts } from './helpers/conv-fixture.js'
import { openTestRuntime, submitAndWait } from './helpers/runtime-fixture.js'
import { withRawDb } from './helpers/store-fixture.js'

const answer = (text: string, timestamp: number, durationMs = 0) => Object.assign(fauxAssistantMessage(text, { timestamp }), { durationMs })

test('only placed human messages and formal answers advance the clock, once per SDK entry', async t => {
  const k = await openTestRuntime(t)
  const { conversations } = k
  const created = await conversations.createConversation({ title: 'clock' })
  const { id } = created
  const summary = () => conversations.getConversation(id)
  const { frames } = recordUpserts(k, id, t)
  assert.equal(created.touchedAt, created.createdAt)
  const gate = holdNextTurn(k, t)
  await conversations.submitInput(id, 'hello', { requestId: 'once' })
  await gate.started
  const input = (await conversations.getConversationDetail(id)).entries.find(e => e.kind === 'helmx.input')!
  assert.equal(summary().touchedAt, input.createdAt)
  assert.ok(frames.some(f => f.status === 'working' && f.touchedAt === input.createdAt))
  gate.resolve('first answer')
  await conversations.waitForIdle(id)
  const first = summary()
  await conversations.submitInput(id, 'hello', { requestId: 'once' })
  assert.equal(summary().touchedAt, first.touchedAt)
  assert.equal(summary().lastEntryId, first.lastEntryId)
  await conversations.updateConversation(id, { title: 'renamed', pinned: true, unread: false })
  await conversations.resetConversation(id, { handoff: 'administrative handoff' })
  assert.equal(summary().touchedAt, first.touchedAt)
  const future = Date.now() + 60_000
  k.__faux.setResponses([fauxAssistantMessage('failure', { timestamp: future, stopReason: 'error', errorMessage: 'failed' })])
  await submitAndWait(conversations, id, 'automated', { origin: 'trigger' })
  assert.equal(summary().status, 'error')
  assert.equal(summary().touchedAt, first.touchedAt)
  k.__faux.setResponses([answer('public response', future, 29)])
  await conversations.continueConversation(id)
  await conversations.waitForIdle(id)
  assert.equal(summary().touchedAt, future + 29)
  assert.equal(frames.at(-1)?.touchedAt, future + 29)
})

test('a human follow-up placed with an internal answer advances only the new turn', async t => {
  const k = await openTestRuntime(t)
  const settled = await collectSettled(k)
  const { id, createdAt } = await k.conversations.createConversation()
  const internal = holdNextTurn(k, t)
  await k.conversations.deliverAgentReport(id, 'task result', { quietCompletion: true, requestId: 'internal', meta: { renderer: 'test:task' } })
  await internal.started
  const next = holdNextTurn(k, t)
  await k.conversations.submitInput(id, 'now ask', { whenBusy: 'followUp' })
  assert.equal(k.conversations.getConversation(id).touchedAt, createdAt)
  internal.resolve('acknowledged')
  await next.started
  const input = (await k.conversations.getConversationDetail(id)).entries.findLast(e => e.kind === 'helmx.input')!
  assert.equal(k.conversations.getConversation(id).touchedAt, input.createdAt)
  next.resolve('done')
  await k.conversations.waitForIdle(id)
  assert.equal(settled[0]?.conversation.touchedAt, createdAt)
  assert.equal(settled[0]?.quiet, true)
})

test('a spawned agent reports to its parent, while a human intervention has its own exchange', async t => {
  const k = await openTestRuntime(t)
  const parent = k.conversations.getConversation(1)
  const future = Date.now() + 60_000
  k.__faux.setResponses([answer('report', future), answer('human reply', future + 1)])
  await k.agentSpawn.spawnAgent({ parentConversationId: parent.id, prompt: 'investigate' })
  const [child] = k.conversations.listConversations({ parentConversationId: parent.id })
  assert.ok(child)
  assert.equal(child.touchedAt, child.createdAt)
  assert.equal(k.conversations.getConversation(parent.id).touchedAt, parent.touchedAt)
  await submitAndWait(k.conversations, child.id, 'explain that')
  assert.equal(k.conversations.getConversation(child.id).touchedAt, future + 1)
})

test('rewriting an exchange rolls back to surviving history even across a lost mirror write', async t => {
  const dir = useTempDir(t, 'helmx-touch-rewrite-')
  const kernel = await openTestRuntime(t, { dir })
  const { conversations } = kernel
  const { id } = await conversations.createConversation()
  const retained = Date.now() + 60_000, erased = retained + 60_000
  kernel.__faux.setResponses([answer('keep', retained), answer('erase', erased)])
  await submitAndWait(conversations, id, 'one')
  await submitAndWait(conversations, id, 'two')
  const before = conversations.getConversation(id)
  assert.equal(before.touchedAt, erased)
  const fork = await conversations.forkConversation(id)
  assert.equal(fork.touchedAt, fork.createdAt)
  const target = (await conversations.getConversationDetail(id)).entries.findLast(e => e.kind === 'helmx.input')!
  const gate = holdNextTurn(kernel, t)
  await conversations.submitInput(id, 'replaced', { replaceFromEntryId: target.id })
  await gate.started
  assert.equal(conversations.getConversation(id).touchedAt, retained)
  gate.resolve('replacement')
  await conversations.waitForIdle(id)
  const replacement = (await conversations.getConversationDetail(id)).entries.findLast(e => e.kind === 'helmx.input')!
  kernel.__faux.setResponses([answer('second replacement', Date.now())])
  await submitAndWait(conversations, id, 'replace again', { replaceFromEntryId: replacement.id })
  const after = conversations.getConversation(id)
  assert.equal(after.touchedAt, retained)
  await kernel.close()
  withRawDb(join(dir, 'state.sqlite'), db => {
    db.prepare('UPDATE helmx_conversations SET touched_at = ?, touch_through = ? WHERE id = ?').run(erased, before.lastEntryId!, id)
  })
  const reopened = await openTestRuntime(t, { dir })
  const recovered = reopened.conversations.getConversation(id)
  assert.equal(recovered.touchedAt, retained)
  assert.equal(recovered.stateChangeSeq, after.stateChangeSeq)
  assert.equal(recovered.completionSeq, after.completionSeq)
  assert.equal(recovered.unread, after.unread)
  assert.equal(reopened.conversations.getConversation(fork.id).touchedAt, fork.createdAt)
})

test('an observed conversation with a checkpoint ahead of the SDK restores its own tail', async t => {
  const dir = useTempDir(t, 'helmx-touch-ahead-')
  await withResource(openTrackerHarness(dir), async ({ createConv, store, tracker }) => {
    const { id, conv } = await createConv({ createdAt: 1, touchedAt: 1 })
    await conv.commit(tx => tx.appendEntry(conv.id, { kind: 'pi.assistant', model: [answer('first', 100)] }), BACKGROUND_CONTEXT)
    const entry = await conv.commit(tx => tx.appendEntry(conv.id, { kind: 'pi.assistant', model: [answer('saved', 50)] }), BACKGROUND_CONTEXT)
    store.setConversationTouch(id, 500, entry.id + 1)
    await tracker.observe(id)
    assert.equal(tracker.summaryOf(id).touchedAt, 100)
    assert.equal(store.getConv(id)?.touchThrough, entry.id)
  })
})

test('cold recovery scans only the SDK suffix, skips internal traffic and checkpoints without replaying hooks', async t => {
  const dir = useTempDir(t, 'helmx-touch-recover-')
  const { id, checkpoint, tail } = await withResource(openTrackerHarness(dir), async ({ tracker, createConv, store }) => {
    const { id, conv } = await createConv({ createdAt: 1, touchedAt: 1 })
    await tracker.observe(id)
    const checkpoint = await conv.commit(async tx => {
      for (let i = 0; i < 80; i++) await tx.appendEntry(conv.id, { kind: 'helmx.note' })
      return (await tx.appendEntry(conv.id, { kind: 'helmx.input', data: { origin: 'human', createdAt: 10 },
        model: [{ role: 'user', content: 'delivered later', timestamp: 20 }] })).id
    }, BACKGROUND_CONTEXT)
    assert.equal(store.getConv(id)?.touchedAt, 20)
    tracker.stopObserving(id)
    const tail = await conv.commit(async tx => {
      const append = (msg: ReturnType<typeof answer>) => tx.appendEntry(conv.id, { kind: 'pi.assistant', model: [msg] })
      await append(answer('real reply', 30, 4))
      await append(Object.assign(answer('tool round', 40), { stopReason: 'toolUse' }))
      await append(Object.assign(answer('tool with prose', 41), { content: [{ type: 'text', text: 'process' }, { type: 'toolCall', name: 'edit' }] }))
      await append(answer('  ', 42))
      await append(Object.assign(answer('private', 43), { helmxQuiet: true }))
      await append(Object.assign(answer('internal receipt', 44), { helmxInternalReply: true }))
      await append(Object.assign(answer('partial', 45), { stopReason: 'aborted' }))
      await append(Object.assign(answer('incomplete', 46), { stopReason: 'pending' }))
      for (let i = 0; i < 25; i++) await tx.appendEntry(conv.id, { kind: 'helmx.input', data: { origin: 'agent', createdAt: 100 + i } })
      return (await tx.appendEntry(conv.id, { kind: 'helmx.turn_failure' })).id
    }, BACKGROUND_CONTEXT)
    return { id, checkpoint, tail }
  })
  for (const first of [true, false]) {
    const onTurnSettled = vi.fn()
    await withResource(openTrackerHarness(dir, {}, { onTurnSettled }), async ({ tracker, database, store }) => {
      const reads = vi.spyOn(database.storage, 'scanEntries')
      await tracker.recoverObservation(id, false)
      assert.equal(tracker.mirrors.size, 0)
      assert.equal(tracker.summaryOf(id).touchedAt, 34)
      assert.equal(store.getConv(id)?.touchThrough, tail)
      assert.equal(onTurnSettled.mock.calls.length, 0)
      assert.equal(reads.mock.calls[0]?.[1], 1)
      const suffix = reads.mock.calls.slice(1)
      assert.equal(suffix.length > 0, first)
      assert.ok(suffix.every(([query]) => query.minEntryId === checkpoint + 1 && query.maxEntryId === tail))
    })
  }
})
