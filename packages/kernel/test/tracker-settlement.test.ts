/**
 * Regression tests for exact `turn_settled` tracking versus pi-durable run handOver:
 * `isContinuedRun` identity, single settlement on multi-round tool turns, back-to-back runs,
 * `runStartedAt` / `runDurationMs` timing & idle exclusion, abort duration without double-count,
 * stale `runStartedAt` cleanup & backfill across restarts, and `setPendingAskCount` shift dedup.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationSummary } from '@helmx/protocol'
import { ConversationTracker, isContinuedRun, type TrackerEvents } from '../src/runtime/conversations.js'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { HelmxStore } from '../src/runtime/store.js'
import { deferred, makeFauxModels, sleep, useTempDir as allocTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { makeConvMeta, openRawTracker } from './helpers/conv-fixture.js'

interface SettlementRecord { outcome: string; error: string | undefined; inputIds: string[]; settledAt: number; conversation: ConversationSummary }

async function openTracker(t: CleanupRegistrar) {
  const settled: SettlementRecord[] = []
  const summaries: ConversationSummary[] = []
  const raw = await openRawTracker(allocTempDir(t, 'helmx-tracker-settlement-'), {
    onSummaryChanged: (s) => { summaries.push(s) },
    onTurnSettled: (p, inputs) => { settled.push({ outcome: p.outcome, error: p.error, inputIds: inputs.map((i) => i.id), settledAt: p.settledAt, conversation: p.conversation }) },
  })
  t.onTestFinished(() => raw.close())
  const conv = await raw.harness.conversation(raw.conversationId as never, BACKGROUND_CONTEXT)
  assert.ok(conv)
  return { ...raw, conv, settled, summaries }
}

async function submitBound(conv: NonNullable<Awaited<ReturnType<Harness['conversation']>>>, tracker: ConversationTracker, cid: number, id: string, text: string) {
  tracker.registerInput(cid, { id, text, origin: 'human', createdAt: Date.now() })
  const sub = await conv.submit({ type: 'input', content: text }, BACKGROUND_CONTEXT)
  tracker.bindSubmission(cid, id, sub.id as number)
}

async function openHarnessDir(dir: string, resume = false, events: Partial<TrackerEvents> = {}) {
  const database = await openHelmxDatabase(dir)
  const store = new HelmxStore(database)
  await store.load()
  const { models, faux } = makeFauxModels()
  const harness = await Harness.open(database.storage, { models: () => models, registry: createRegistry() }, BACKGROUND_CONTEXT)
  if (resume) harness.resume()
  const tracker = new ConversationTracker({
    harness,
    store,
    events: { onSummaryChanged: () => {}, onInputCommitted: () => {}, onAssistantText: () => {}, onTurnSettled: () => {}, ...events },
  })
  return {
    database, store, harness, faux, tracker,
    close: async (cid?: number) => {
      if (cid !== undefined) tracker.stopObserving(cid)
      tracker.close()
      await harness.close(BACKGROUND_CONTEXT)
      await store.close()
      await database.close()
    },
  }
}

describe('isContinuedRun: logical-run identity (generic facts, zero policy)', () => {
  const cases: Array<[string, Parameters<typeof isContinuedRun>[0], Parameters<typeof isContinuedRun>[1], boolean]> = [
    ['same taskId', { taskId: 7, inputs: [1] }, { taskId: 7, inputs: [1] }, true],
    ['handOver: same first, equal inputs', { taskId: 7, inputs: [1], first: 10 }, { taskId: 9, inputs: [1], first: 10 }, true],
    ['handOver: same first, grown inputs (steer)', { taskId: 7, inputs: [1], first: 10 }, { taskId: 9, inputs: [1, 2], first: 10 }, true],
    ['replacement: fresh first', { taskId: 7, inputs: [1], first: 10 }, { taskId: 9, inputs: [2], first: 12 }, false],
    ['replacement: unrecorded first + disjoint inputs', { taskId: 7, inputs: [1], first: 10 }, { taskId: 9, inputs: [2] }, false],
    ['run disappearance', { taskId: 7, inputs: [1], first: 10 }, undefined, false],
    ['unrecorded first both sides: inputs carried', { taskId: 7, inputs: [1, 2] }, { taskId: 9, inputs: [1, 2, 3] }, true],
    ['unrecorded first both sides: disjoint inputs', { taskId: 7, inputs: [1] }, { taskId: 9, inputs: [2] }, false],
    ['empty prev inputs resolves to new run', { taskId: 7, inputs: [] }, { taskId: 9, inputs: [1] }, false],
  ]
  it.each(cases)('%s -> %s', (_label, prev, next, expected) => { assert.equal(isContinuedRun(prev, next), expected) })
})

describe('ConversationTracker settlement vs run handOver (real harness)', () => {
  it('multi-round tool turn settles once; back-to-back turns each settle once', async (t) => {
    const { tracker, harness, conv, settled, faux, conversationId: cid } = await openTracker(t)
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'echo one' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('bash', { command: 'echo two' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('final answer'),
      fauxAssistantMessage('second answer'),
    ])
    await submitBound(conv, tracker, cid, 'req-1', 'run then answer')
    await harness.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => settled.length >= 1)
    assert.equal(settled.length, 1)
    assert.ok(settled[0]!.outcome === 'completed' && settled[0]!.error === undefined)
    assert.deepEqual(settled[0]!.inputIds, ['req-1'])

    await submitBound(conv, tracker, cid, 'req-2', 'second turn')
    await harness.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => settled.length >= 2)
    assert.equal(settled.length, 2)
    assert.ok(settled.every((s) => s.outcome === 'completed'))
    assert.deepEqual(settled[1]!.inputIds, ['req-2'])
  })

  it('multi-round tool handOver preserves runStartedAt and back-to-back turns exclude idle gap', async (t) => {
    const { tracker, store, harness, conv, settled, summaries, faux, conversationId: cid } = await openTracker(t)
    const delayed = (msg: ReturnType<typeof fauxAssistantMessage>) => async () => { await sleep(20); return msg }
    faux.setResponses([
      delayed(fauxAssistantMessage([fauxToolCall('bash', { command: 'echo one' })], { stopReason: 'toolUse' })),
      delayed(fauxAssistantMessage([fauxToolCall('bash', { command: 'echo two' })], { stopReason: 'toolUse' })),
      delayed(fauxAssistantMessage('final answer')),
    ])
    await submitBound(conv, tracker, cid, 'timing-1', 'multi-round')
    await harness.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => settled.length >= 1)

    const w1 = summaries.filter((s) => s.status === 'working')
    assert.ok(w1.length >= 2 && new Set(w1.map((s) => s.runStartedAt)).size === 1)
    const start1 = w1[0]!.runStartedAt!
    const s1 = settled[0]!
    const dur1 = s1.settledAt - start1
    assert.ok(start1 > 0 && dur1 >= 40 && s1.conversation.runStartedAt === undefined && s1.conversation.runDurationMs === dur1)
    assert.ok(store.getConv(cid)?.runStartedAt === undefined && store.getConv(cid)?.runDurationMs === dur1)

    const beforeT2 = summaries.length
    await sleep(80)
    faux.setResponses([delayed(fauxAssistantMessage('second turn answer'))])
    await submitBound(conv, tracker, cid, 'timing-2', 'second turn')
    await harness.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => settled.length >= 2)

    const start2 = summaries.slice(beforeT2).find((s) => s.status === 'working')!.runStartedAt!
    const s2 = settled[1]!
    assert.ok(start2 >= s1.settledAt + 50 && s2.conversation.runStartedAt === undefined && s2.conversation.runDurationMs === dur1 + (s2.settledAt - start2))
  })

  it('explicit abort settles once and accumulates runDurationMs without double-counting', async (t) => {
    const { tracker, store, harness, conv, settled, summaries, faux, conversationId: cid } = await openTracker(t)
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    faux.setResponses([async (_c, opts) => {
      opts?.signal?.addEventListener('abort', () => gate.resolve(), { once: true })
      if (!opts?.signal?.aborted) await gate.promise
      return fauxAssistantMessage('unreachable')
    }])
    await submitBound(conv, tracker, cid, 'abort-1', 'hang then abort')
    await waitFor(() => summaries.some((s) => s.status === 'working' && s.runStartedAt !== undefined))
    const startAt = summaries.find((s) => s.status === 'working')!.runStartedAt!
    await sleep(25)

    assert.equal(tracker.hasLiveWork(cid), true)
    await conv.abort(BACKGROUND_CONTEXT)
    tracker.settleAborted(cid)
    gate.resolve()
    await harness.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => settled.length >= 1)
    await sleep(50)

    assert.equal(settled.length, 1)
    const rec = settled[0]!
    assert.ok(rec.outcome === 'aborted' && rec.conversation.runStartedAt === undefined && rec.conversation.runDurationMs === rec.settledAt - startAt)
    assert.ok(store.getConv(cid)?.runStartedAt === undefined && store.getConv(cid)?.runDurationMs === rec.settledAt - startAt)
  })

  it('startup observe clears stale runStartedAt without inflating runDurationMs; setPendingAskCount 1->1 shift bumps seq', async (t) => {
    // 1. Stale runStartedAt cleared & persisted across restart.
    const dir = allocTempDir(t, 'helmx-stale-start-')
    let cid = 0
    {
      const p1 = await openHarnessDir(dir)
      try {
        cid = (await p1.harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } }, BACKGROUND_CONTEXT)).id as number
        p1.store.upsertConv(makeConvMeta(cid, { runDurationMs: 4_200, runStartedAt: Date.now() - 600_000 }))
        await p1.store.flushPublic()
      } finally { await p1.close() }
    }
    {
      const p2 = await openHarnessDir(dir)
      try {
        assert.ok(p2.store.getConv(cid)?.runDurationMs === 4_200 && p2.store.getConv(cid)?.runStartedAt !== undefined)
        await p2.tracker.observe(cid)
        assert.ok(p2.store.getConv(cid)?.runStartedAt === undefined && p2.store.getConv(cid)?.runDurationMs === 4_200)
        assert.ok(p2.tracker.summaryOf(cid).runStartedAt === undefined && p2.tracker.summaryOf(cid).runDurationMs === 4_200)
        await p2.store.flushPublic()
      } finally { await p2.close(cid) }
    }
    {
      const db = await openHelmxDatabase(dir)
      const store = new HelmxStore(db)
      await store.load()
      try { assert.ok(store.getConv(cid)?.runStartedAt === undefined && store.getConv(cid)?.runDurationMs === 4_200) }
      finally { await store.close(); await db.close() }
    }

    // 2. setPendingAskCount 1->1 shift bumps seq & deduplicates repeats.
    const { tracker, store, summaries, conversationId: askCid } = await openTracker(t)
    const putAsk = (id: string, status: 'pending' | 'answered', createdAt: number, settledAt?: number) =>
      store.putAsk({ id, conversationId: askCid, specJson: JSON.stringify({ id, conversationId: askCid, title: id, status, createdAt, fields: [] }), status, createdAt, ...(settledAt !== undefined ? { settledAt } : {}) })

    putAsk('ask-t1', 'pending', 10_000)
    tracker.setPendingAskCount(askCid, 1)
    const first = summaries.at(-1)!
    assert.ok(first.status === 'blocked' && first.pendingAskCount === 1 && first.pendingAskSince === 10_000)
    const seq1 = first.stateChangeSeq
    const count1 = summaries.length

    tracker.setPendingAskCount(askCid, 1)
    assert.ok(summaries.length === count1 && store.getConv(askCid)?.stateChangeSeq === seq1)

    putAsk('ask-t1', 'answered', 10_000, 19_000)
    putAsk('ask-t2', 'pending', 20_000)
    tracker.setPendingAskCount(askCid, 1)
    const shifted = summaries.at(-1)!
    assert.ok(summaries.length === count1 + 1 && shifted.pendingAskCount === 1 && shifted.pendingAskSince === 20_000 && shifted.stateChangeSeq === seq1 + 1)

    tracker.setPendingAskCount(askCid, 1)
    assert.ok(summaries.length === count1 + 1 && store.getConv(askCid)?.stateChangeSeq === seq1 + 1)
  })

  it('adoptInitial backfills missing runStartedAt from helmx.input.createdAt and accumulates runDurationMs on settle', async (t) => {
    const dir = allocTempDir(t, 'helmx-recover-start-')
    const inputCreatedAt = Date.now() - 5_000
    let cid = 0
    {
      const p1 = await openHarnessDir(dir, true)
      const conv = await p1.harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } }, BACKGROUND_CONTEXT)
      cid = conv.id as number
      p1.store.upsertConv(makeConvMeta(cid))
      await p1.store.flushPublic()
      const entered = deferred<void>()
      p1.faux.setResponses([async () => { entered.resolve(); return await new Promise<ReturnType<typeof fauxAssistantMessage>>(() => {}) }])
      await conv.submit(
        { type: 'input', content: 'recover active run timing', entry: { kind: 'helmx.input', data: { id: 'recover-timing-1', text: 'recover active run timing', origin: 'human', createdAt: inputCreatedAt } }, requestId: 'recover-timing-1' },
        BACKGROUND_CONTEXT,
      )
      await entered.promise
      await p1.store.close()
      await p1.database.close()
    }
    {
      const settled: SettlementRecord[] = []
      const p2 = await openHarnessDir(dir, false, {
        onTurnSettled: (p, inputs) => { settled.push({ outcome: p.outcome, error: p.error, inputIds: inputs.map((i) => i.id), settledAt: p.settledAt, conversation: p.conversation }) },
      })
      try {
        assert.equal(p2.store.getConv(cid)?.runStartedAt, undefined)
        await p2.tracker.observe(cid)
        assert.ok(p2.store.getConv(cid)?.runStartedAt === inputCreatedAt && p2.tracker.summaryOf(cid).runStartedAt === inputCreatedAt)
        p2.faux.setResponses([fauxAssistantMessage('recovered answer')])
        p2.harness.resume()
        await p2.harness.waitForIdle(BACKGROUND_CONTEXT)
        await waitFor(() => settled.length >= 1)
        const rec = settled[0]!
        assert.ok(rec.conversation.runStartedAt === undefined && rec.conversation.runDurationMs === rec.settledAt - inputCreatedAt && (rec.conversation.runDurationMs ?? 0) >= 4_500 && p2.store.getConv(cid)?.runStartedAt === undefined)
      } finally {
        await p2.close(cid)
      }
    }
  })
})
