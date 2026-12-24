/**
 * Integration tests for input queueing during manual compaction, empty-skip reconciliation,
 * failure queue preservation, abort cleanup, in-place rewind preemption, global compactionModel,
 * and native spawn resume during manual compaction.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { CompactionTask, defineExtension, hook } from '@earendil-works/pi-durable'
import type { HelmxEventFrame } from '@helmx/protocol'
import type { KernelRuntime } from '../src/runtime/index.js'
import { systemSectionsOf } from '../src/runtime/hook-projection.js'
import { MAX_QUEUED_INPUTS } from '../src/runtime/conversation-service/input-rewind.js'
import type { ConversationTracker } from '../src/runtime/conversations.js'
import { assertRejectsCode, deferred, sleep, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { extractContentText, findLive } from './helpers/conv-fixture.js'
import { openRuntime, openTestRuntime, type FauxHandle } from './helpers/runtime-fixture.js'

interface Notice { level: string; title: string; body?: string; conversationId?: number }

const waitGateOrAbort = (gate: Promise<void>, signal?: AbortSignal) =>
  signal?.aborted ? Promise.resolve() : Promise.race([gate, new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }))])

function recordNotices(t: CleanupRegistrar, k: KernelRuntime, cid = 1): Notice[] {
  const notices: Notice[] = []
  t.onTestFinished(k.events.subscribe((f: HelmxEventFrame) => {
    if (f.event.type !== 'notification') return
    const ev = f.event as Partial<Notice>
    if (ev.conversationId === cid) notices.push({ level: ev.level ?? '', title: ev.title ?? '', body: ev.body, conversationId: ev.conversationId })
  }))
  return notices
}

const hasInput = (entries: Array<{ kind: string; data?: unknown }>, text: string) =>
  entries.some((e) => e.kind === 'helmx.input' && (e.data as { text?: string } | undefined)?.text === text)
const hasReply = (entries: Array<{ kind: string; model?: unknown[] }>, text: string) =>
  entries.some((e) => e.kind === 'pi.assistant' && extractContentText((e.model?.[0] as { content?: unknown } | undefined)?.content).includes(text))
const waitQueued = (k: KernelRuntime, n: number, cid = 1) =>
  waitFor(() => (findLive(k, cid)?.queuedInputs?.length ?? 0) === n, 15_000)
const openCompact = (t: CleanupRegistrar) => openTestRuntime(t, { prefix: 'helmx-compact-queue-', externalSkillRoots: [] })

async function seedLargeContext(k: KernelRuntime, faux: FauxHandle): Promise<void> {
  const big = '大规模上下文历史素材。'.repeat(5_000)
  faux.setResponses([fauxAssistantMessage('a1'), fauxAssistantMessage('a2'), fauxAssistantMessage('a3')])
  for (const m of ['round-1-unique-marker', 'round-2-unique-marker', 'round-3-unique-marker']) {
    await k.conversations.submitInput(1, `${m}: ${big}`)
    await k.conversations.waitForIdle(1)
  }
  await waitFor(() => (k.conversations.getConversation(1).contextUsage?.tokens ?? 0) > 30_000, 20_000)
}

async function startGatedCompaction(
  k: KernelRuntime,
  faux: FauxHandle,
  t: CleanupRegistrar,
  reply: () => ReturnType<typeof fauxAssistantMessage>,
  extra: Parameters<FauxHandle['setResponses']>[0] = [],
  waitFlag = false,
) {
  const entered = deferred<void>()
  const gate = deferred<void>()
  t.onTestFinished(() => gate.resolve())
  faux.setResponses([
    async (_ctx, opts) => { entered.resolve(); await waitGateOrAbort(gate.promise, opts?.signal); return reply() },
    ...extra,
  ])
  await k.conversations.compactConversation(1)
  await entered.promise
  if (waitFlag) await waitFor(() => k.conversations.getConversation(1).contextUsage?.compacting === true, 15_000)
  return gate
}

describe('Compaction queueing, empty-skip reconciliation & rewind guard', () => {
  it('queues steer/followUp during compaction, rejects 409 when reject, commits pi.compaction first', async (t) => {
    const k = await openCompact(t)
    await seedLargeContext(k, k.__faux)
    const seenPrompts: string[][] = []
    const gate = await startGatedCompaction(k, k.__faux, t, () => fauxAssistantMessage('compacted summary of prior history'), [
      async (ctx) => { seenPrompts.push(ctx.messages.map((m) => extractContentText(m.content))); return fauxAssistantMessage('reply based on compacted summary') },
    ], true)

    await assertRejectsCode(() => k.conversations.submitInput(1, 'rejected', { whenBusy: 'reject' }), 'conversation_busy', 409)
    const subFu = await k.conversations.submitInput(1, 'follow-up question', { whenBusy: 'followUp' })
    assert.equal(subFu.status, 'accepted')
    const subSt = await k.conversations.submitInput(1, 'steer instruction', { whenBusy: 'steer' })
    assert.equal(subSt.status, 'accepted')
    assert.ok(Number(subFu.submissionId) > 0 && Number(subSt.submissionId) > 0)

    await waitQueued(k, 2)
    assert.deepEqual(findLive(k, 1)!.queuedInputs!.map((q) => [q.text, q.mode]), [['steer instruction', 'steer'], ['follow-up question', 'followUp']])
    const mid = await k.conversations.getConversationDetail(1, { limit: 100 })
    assert.ok(!mid.entries.some((e) => e.kind === 'pi.compaction') && !hasInput(mid.entries, 'follow-up question'))

    gate.resolve()
    await k.conversations.waitForIdle(1)
    await waitQueued(k, 0)
    const final = await k.conversations.getConversationDetail(1, { limit: 100 })
    const cIdx = final.entries.findIndex((e) => e.kind === 'pi.compaction')
    const sIdx = final.entries.findIndex((e) => e.kind === 'helmx.input' && (e.data as { text?: string })?.text === 'steer instruction')
    const fIdx = final.entries.findIndex((e) => e.kind === 'helmx.input' && (e.data as { text?: string })?.text === 'follow-up question')
    assert.ok(cIdx >= 0 && sIdx > cIdx && fIdx > cIdx && hasReply(final.entries, 'reply based on compacted summary'))
    const joined = seenPrompts[0]!.join('\n')
    assert.ok(seenPrompts.length === 1 && joined.includes('compacted summary of prior history') && !joined.includes('round-1-unique-marker'))
  })

  it('uses the same input budget for compaction-only admission', async (t) => {
    const k = await openCompact(t)
    await seedLargeContext(k, k.__faux)
    await startGatedCompaction(k, k.__faux, t, () => fauxAssistantMessage('must not finish'))
    const results = await Promise.allSettled(Array.from({ length: MAX_QUEUED_INPUTS + 1 }, (_, i) =>
      k.conversations.submitInput(1, `compaction input ${i}`, { whenBusy: i % 2 === 0 ? 'steer' : 'followUp' }),
    ))
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, MAX_QUEUED_INPUTS)
    const rejected = results.find((r) => r.status === 'rejected')
    assert.ok(rejected?.reason.code === 'conversation_queue_full')
    await waitQueued(k, MAX_QUEUED_INPUTS)
    await k.conversations.abortConversation(1)
  })

  it('withdrawQueuedInput withdraws during compaction; abortConversation keeps queued input dormant until withdrawn', async (t) => {
    // 1. Withdraw while compacting -> compaction succeeds without running withdrawn input.
    const k1 = await openCompact(t)
    await seedLargeContext(k1, k1.__faux)
    const g1 = await startGatedCompaction(k1, k1.__faux, t, () => fauxAssistantMessage('compacted summary'))
    const admissionwId = await k1.conversations.submitInput(1, 'withdraw during compact', { whenBusy: 'followUp' })
    assert.equal(admissionwId.status, 'accepted')
    const wId = admissionwId.submissionId
    await waitQueued(k1, 1)
    assert.equal((await k1.conversations.withdrawQueuedInput(1, { submissionId: Number(wId) })).status, 'withdrawn')
    await waitQueued(k1, 0)
    g1.resolve()
    await k1.conversations.waitForIdle(1)
    await waitFor(() => k1.conversations.getConversation(1).contextUsage?.compacting === undefined, 15_000)
    const d1 = await k1.conversations.getConversationDetail(1, { limit: 100 })
    assert.ok(d1.entries.some((e) => e.kind === 'pi.compaction') && !hasInput(d1.entries, 'withdraw during compact') && k1.__faux.state.callCount === 4)

    // 2. Abort during compaction -> no spurious notices, queued input stays dormant, then withdraws cleanly.
    const k2 = await openCompact(t)
    const notices = recordNotices(t, k2)
    await seedLargeContext(k2, k2.__faux)
    await startGatedCompaction(k2, k2.__faux, t, () => fauxAssistantMessage('must not finish'))
    const admissionaId = await k2.conversations.submitInput(1, 'kept across abort', { whenBusy: 'steer' })
    assert.equal(admissionaId.status, 'accepted')
    const aId = admissionaId.submissionId
    await waitQueued(k2, 1)

    await k2.conversations.abortConversation(1)
    await waitFor(() => k2.conversations.getConversation(1).contextUsage?.compacting === undefined, 15_000)
    await sleep(80)
    assert.equal(notices.some((n) => n.title === 'Current context does not need compaction' || n.title === 'Context compaction failed'), false)
    const d2 = await k2.conversations.getConversationDetail(1, { limit: 100 })
    assert.ok(!d2.entries.some((e) => e.kind === 'pi.compaction') && !hasInput(d2.entries, 'kept across abort'))
    assert.deepEqual(findLive(k2, 1)?.queuedInputs?.map((q) => q.text), ['kept across abort'])
    assert.equal(k2.activitySnapshot().queuedConversations, 0)

    const tracker = (k2 as unknown as { tracker: ConversationTracker }).tracker
    const mirror = tracker.core.mirrors.get(1)
    assert.equal(tracker.isConversationBusy(1), false)
    assert.equal(mirror?.trackedInputs.size, 1)
    assert.equal(mirror?.submissionIndex.size, 1)
    assert.equal((await k2.conversations.withdrawQueuedInput(1, { submissionId: Number(aId) })).status, 'withdrawn')
    await waitQueued(k2, 0)
    assert.equal(mirror?.trackedInputs.size ?? 0, 0)
    assert.equal(mirror?.submissionIndex.size ?? 0, 0)
  })

  it('empty-skip compaction emits info notice & reconciles queue; failed compaction emits error & preserves queue', async (t) => {
    // 1. Naturally short context -> info notice.
    const kShort = await openCompact(t)
    const nShort = recordNotices(t, kShort)
    kShort.__faux.setResponses([fauxAssistantMessage('short answer')])
    await kShort.conversations.submitInput(1, 'short issue')
    await kShort.conversations.waitForIdle(1)
    await kShort.conversations.compactConversation(1)
    await waitFor(() => nShort.some((n) => n.title === 'Current context does not need compaction'), 10_000)
    const info = nShort.find((n) => n.title === 'Current context does not need compaction')!
    assert.ok(info.level === 'info' && info.conversationId === 1 && /no new summary was generated/.test(info.body ?? ''))

    // 2. Latched beforeCompact decline with queued input -> info notice + drains queued input.
    const kDec = await openCompact(t)
    const nDec = recordNotices(t, kDec)
    const hookEntered = deferred<void>()
    const hookGate = deferred<void>()
    t.onTestFinished(() => hookGate.resolve())
    kDec.registry.install(defineExtension({
      name: 'test-decline-compact',
      hooks: [hook(CompactionTask, { beforeCompact: async () => { hookEntered.resolve(); await hookGate.promise; return { kind: 'decline' } } })],
    }))
    await seedLargeContext(kDec, kDec.__faux)
    kDec.__faux.setResponses([fauxAssistantMessage('auto-resumed reply')])
    await kDec.conversations.compactConversation(1)
    await hookEntered.promise
    await waitFor(() => kDec.conversations.getConversation(1).contextUsage?.compacting === true, 10_000)
    await kDec.conversations.submitInput(1, 'queued during empty-skip', { whenBusy: 'followUp' })
    await waitQueued(kDec, 1)
    hookGate.resolve()
    await waitFor(() => nDec.some((n) => n.title === 'Current context does not need compaction'), 15_000)
    await kDec.conversations.waitForIdle(1)
    await waitQueued(kDec, 0)
    const dDec = await kDec.conversations.getConversationDetail(1, { limit: 100 })
    assert.ok(!dDec.entries.some((e) => e.kind === 'pi.compaction') && hasInput(dDec.entries, 'queued during empty-skip') && hasReply(dDec.entries, 'auto-resumed reply'))

    // 3. Failed compaction -> error notice, preserves queued input without executing it.
    const kFail = await openCompact(t)
    const nFail = recordNotices(t, kFail)
    await seedLargeContext(kFail, kFail.__faux)
    const gFail = await startGatedCompaction(
      kFail, kFail.__faux, t,
      () => fauxAssistantMessage('summary failed', { stopReason: 'error', errorMessage: 'mock compact error' }),
      [fauxAssistantMessage('must never run')],
    )
    await kFail.conversations.submitInput(1, 'kept after failure', { whenBusy: 'followUp' })
    await waitQueued(kFail, 1)
    gFail.resolve()
    await waitFor(() => nFail.some((n) => n.title === 'Context compaction failed'), 15_000)
    await waitFor(() => kFail.conversations.getConversation(1).contextUsage?.compacting === undefined, 15_000)
    await sleep(80)
    const errN = nFail.find((n) => n.title === 'Context compaction failed')!
    assert.ok(errN.level === 'error' && /mock compact error/.test(errN.body ?? '') && !nFail.some((n) => n.title === 'Current context does not need compaction'))
    assert.deepEqual(findLive(kFail, 1)?.queuedInputs?.map((q) => q.text), ['kept after failure'])
    const dFail = await kFail.conversations.getConversationDetail(1, { limit: 100 })
    assert.ok(!hasInput(dFail.entries, 'kept after failure') && kFail.__faux.state.callCount === 4)
  })

  it('replaceFromEntryId during manual compaction aborts compaction and commits cleanly', async (t) => {
    const k = await openCompact(t)
    const notices = recordNotices(t, k)
    await seedLargeContext(k, k.__faux)
    const pre = await k.conversations.getConversationDetail(1, { limit: 50 })
    const targetEntryId = Number([...pre.entries].reverse().find((e) => e.kind === 'helmx.input')!.id)

    await startGatedCompaction(k, k.__faux, t, () => fauxAssistantMessage('must not finish'), [fauxAssistantMessage('new reply after overwrite')], true)
    await k.conversations.submitInput(1, 'new issue replacing history', { replaceFromEntryId: targetEntryId })
    await k.conversations.waitForIdle(1)
    await sleep(80)
    const final = await k.conversations.getConversationDetail(1, { limit: 50 })
    assert.ok(final.entries.some((e) => e.kind === 'helmx.rewind') && hasInput(final.entries, 'new issue replacing history') && hasReply(final.entries, 'new reply after overwrite'))
    assert.ok(!final.entries.some((e) => e.kind === 'pi.compaction') && !notices.some((n) => n.title === 'Current context does not need compaction'))
  })

  it('keeps one recall hint after repeated compaction and retrieves the original input', async (t) => {
    const k = await openCompact(t)
    await seedLargeContext(k, k.__faux)
    const query = { pattern: 'round-1-unique-marker' }
    const original = (await k.conversations.grepConversation({ conversationIds: [1], ...query, roles: ['user'] })).hits[0]!
    for (let round = 1; round <= 2; round++) {
      k.__faux.setResponses([fauxAssistantMessage(`summary ${round}`)])
      await k.conversations.compactConversation(1)
      await k.conversations.waitForIdle(1)
      const sections: string[] = []
      k.__faux.setResponses([(ctx) => {
        sections.push(...systemSectionsOf(ctx.messages).map((section) => section.text))
        return fauxAssistantMessage('ok')
      }])
      await k.conversations.submitInput(1, 'continue')
      await k.conversations.waitForIdle(1)
      assert.equal(sections.filter((text) => text.includes('core:conversations.grep')).length, 1)
      const { entries } = await k.conversations.getConversationDetail(1, { limit: 100 })
      assert.equal(entries.filter((e) => e.kind === 'pi.compaction').length, round)
      assert.ok(!JSON.stringify(entries).includes('core:conversations.grep'))
      const result = await k.plugins.invokeAction('core:conversations', 'grep', { ...query, roles: ['user'] }, { conversationId: 1 }, { surface: 'run_action' })
      assert.equal((result as { hits: Array<{ entryId: number }> }).hits.at(-1)?.entryId, original.entryId)
      if (round === 1) await seedLargeContext(k, k.__faux)
    }
  })

  it.for([
    { contextWindow: 128_000, expected: 13_107 },
    { contextWindow: 500_000, expected: 26_214 },
    { contextWindow: 1_000_000, expected: 26_214 },
  ])('sizes the native summary budget for a $contextWindow token window', async ({ contextWindow, expected }, t) => {
    const k = await openTestRuntime(t, {
      fauxOptions: { models: [{ id: 'faux-1', contextWindow, maxTokens: 128_000 }] },
      externalSkillRoots: [],
    })
    await seedLargeContext(k, k.__faux)
    const budgets: Array<number | undefined> = []
    k.__faux.setResponses([async (_ctx, opts) => {
      budgets.push(opts?.maxTokens)
      return fauxAssistantMessage('summary')
    }])
    await k.conversations.compactConversation(1)
    await k.conversations.waitForIdle(1)
    assert.deepEqual(budgets, [expected])
  })

  it('uses global compactionModel & compactionThinkingLevel across restarts; no silent fallback', async (t) => {
    const dir = useTempDir(t, 'helmx-compact-global-model-')
    const fauxOptions = { models: [{ id: 'faux-1', reasoning: true, maxTokens: 128_000, contextWindow: 500_000 }, { id: 'faux-2', reasoning: true, maxTokens: 2_048, contextWindow: 128_000 }] }
    const seen: Array<{ modelId: string; maxTokens?: number; reasoning?: unknown }> = []

    const k1 = await openRuntime(dir, { fauxOptions, externalSkillRoots: [] })
    try {
      await k1.models.setDefaultModel(undefined, 'high', 'faux/faux-2', 'low')
      const cat = await k1.models.listModels()
      assert.ok(cat.defaultCompactionModel === 'faux/faux-2' && cat.defaultCompactionThinkingLevel === 'low')
      await seedLargeContext(k1, k1.__faux)
      k1.__faux.setResponses([async (_c, opts, _s, m) => { seen.push({ modelId: m.id, maxTokens: opts?.maxTokens, reasoning: opts?.reasoning }); return fauxAssistantMessage('summary faux-2') }])
      await k1.conversations.compactConversation(1)
      await waitFor(() => seen.length === 1 && k1.conversations.getConversation(1).contextUsage?.compacting === undefined, 20_000)
      assert.ok(seen[0]?.modelId === 'faux-2' && seen[0]?.reasoning === 'low' && (seen[0]?.maxTokens ?? 0) <= 2_048)
    } finally {
      await k1.close()
    }

    const k2 = await openTestRuntime(t, { dir, fauxOptions, externalSkillRoots: [] })
    const reloaded = await k2.models.listModels()
    assert.ok(reloaded.defaultCompactionModel === 'faux/faux-2' && reloaded.defaultCompactionThinkingLevel === 'low')

    // Disabled compactionModel fails explicitly without falling back.
    await k2.models.setDisabledModels('faux', ['faux-2'])
    await seedLargeContext(k2, k2.__faux)
    const notices = recordNotices(t, k2)
    k2.__faux.setResponses([fauxAssistantMessage('must not fall back')])
    await k2.conversations.compactConversation(1)
    await waitFor(() => notices.some((n) => n.level === 'error' && n.title === 'Context compaction failed'), 15_000)
    assert.equal(k2.__faux.getPendingResponseCount(), 1)

    // Clearing restores conversation's model & thinking level.
    await k2.models.setDisabledModels('faux', [])
    await k2.models.setDefaultModel(undefined, undefined, '', '')
    const cleared = await k2.models.listModels()
    assert.ok(cleared.defaultCompactionModel === undefined && cleared.defaultCompactionThinkingLevel === undefined)
    const calls: Array<{ modelId: string; reasoning?: unknown }> = []
    k2.__faux.setResponses([async (_c, opts, _s, m) => { calls.push({ modelId: m.id, reasoning: opts?.reasoning }); return fauxAssistantMessage('summary faux-1') }])
    await k2.conversations.compactConversation(1)
    await waitFor(() => calls.length === 1 && k2.conversations.getConversation(1).contextUsage?.compacting === undefined, 20_000)
    assert.ok(calls[0]?.modelId === 'faux-1' && calls[0]?.reasoning === 'high')
  })

  it('native spawn resume during manual compaction queues helmx.input behind pi.compaction', async (t) => {
    const k = await openCompact(t)
    const big = '子会话大规模上下文历史素材。'.repeat(5_000)
    k.__faux.setResponses([fauxAssistantMessage('c1'), fauxAssistantMessage('c2'), fauxAssistantMessage('c3')])
    let childId = 0
    await k.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: `child-round-1-marker: ${big}`, onResolved: (info) => { childId = info.conversationId ?? 0 } })
    assert.ok(childId > 0)
    for (const m of ['child-round-2-marker', 'child-round-3-marker']) {
      await k.agentSpawn.spawnAgent({ parentConversationId: 1, resume: String(childId), prompt: `${m}: ${big}` })
    }
    await waitFor(() => (k.conversations.getConversation(childId).contextUsage?.tokens ?? 0) > 30_000, 20_000)

    const entered = deferred<void>()
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    const seenChild: string[][] = []
    k.__faux.setResponses([
      async () => { entered.resolve(); await gate.promise; return fauxAssistantMessage('compacted child summary') },
      async (ctx) => { seenChild.push(ctx.messages.map((m) => extractContentText(m.content))); return fauxAssistantMessage('child answer after compaction') },
    ])
    await k.conversations.compactConversation(childId)
    await entered.promise
    await waitFor(() => k.conversations.getConversation(childId).contextUsage?.compacting === true, 15_000)

    const resumed = k.agentSpawn.spawnAgent({ parentConversationId: 1, resume: String(childId), prompt: 'post-compaction child task', requestId: 'req-spawn-compact-1' })
    await waitQueued(k, 1, childId)
    const q = findLive(k, childId)!.queuedInputs!
    assert.equal(q[0]?.text, 'post-compaction child task')
    assert.equal(q[0]?.origin, 'agent')
    assert.equal(seenChild.length, 0)

    gate.resolve()
    assert.equal(await resumed, 'child answer after compaction')
    await k.conversations.waitForIdle(childId)
    const final = await k.conversations.getConversationDetail(childId, { limit: 100 })
    const cIdx = final.entries.findIndex((e) => e.kind === 'pi.compaction')
    const rIdx = final.entries.findIndex((e) => e.kind === 'helmx.input' && (e.data as { id?: string })?.id === 'req-spawn-compact-1')
    const joined = seenChild[0]!.join('\n')
    assert.ok(cIdx >= 0 && rIdx > cIdx && joined.includes('compacted child summary') && !joined.includes('child-round-1-marker'))
    assert.equal(seenChild.length, 1)
  })
})
