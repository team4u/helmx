/**
 * Integration tests for input queueing during manual compaction, empty-skip reconciliation,
 * failure queue preservation, abort cleanup, in-place rewind preemption, global compactionModel,
 * and native spawn resume during manual compaction.
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { CompactionTask, defineExtension, hook } from '@earendil-works/pi-durable'
import type { ConversationLive, HelmxEventFrame } from '@helmx/protocol'
import type { KernelRuntime } from '../src/runtime/index.js'
import type { ConversationTracker } from '../src/runtime/conversations.js'
import { assertRejectsCode, deferred, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { openRuntime, openTestRuntime, type FauxHandle, type TestRuntime } from './helpers/runtime-fixture.js'

interface CapturedNotice {
  level: string
  title: string
  body?: string
  conversationId?: number
}

async function waitForGateOrAbort(gate: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  await Promise.race([
    gate,
    new Promise<void>((resolve) => {
      signal?.addEventListener('abort', () => resolve(), { once: true })
    }),
  ])
}

function findLive(kernel: KernelRuntime, conversationId: number): ConversationLive | undefined {
  return (kernel.events.currentSnapshot().conversationLives ?? []).find((l) => l.conversationId === conversationId)
}

function recordNotifications(t: CleanupRegistrar, kernel: KernelRuntime, conversationId: number): CapturedNotice[] {
  const notices: CapturedNotice[] = []
  const off = kernel.events.subscribe((frame: HelmxEventFrame) => {
    if (frame.event.type !== 'notification') return
    const ev = frame.event as { level?: string; title?: string; body?: string; conversationId?: number }
    if (ev.conversationId !== conversationId) return
    notices.push({ level: ev.level ?? '', title: ev.title ?? '', body: ev.body, conversationId: ev.conversationId })
  })
  t.onTestFinished(off)
  return notices
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (b): b is { type?: string; text?: string } =>
        b !== null && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string',
    )
    .map((b) => b.text)
    .join('\n')
}

const hasInputText = (entries: Array<{ kind: string; data?: unknown }>, text: string) =>
  entries.some((e) => e.kind === 'helmx.input' && (e.data as { text?: string } | undefined)?.text === text)

const hasAssistantText = (entries: Array<{ kind: string; model?: unknown[] }>, text: string) =>
  entries.some(
    (e) =>
      e.kind === 'pi.assistant' &&
      extractText(e.model?.[0] && (e.model[0] as { content?: unknown }).content).includes(text),
  )

const waitQueuedEmpty = (kernel: KernelRuntime, cid = 1, timeoutMs = 15_000) =>
  waitFor(() => {
    const live = findLive(kernel, cid)
    return live === undefined || (live.queuedInputs?.length ?? 0) === 0
  }, timeoutMs)

async function openCompactRuntime(t: CleanupRegistrar): Promise<{ kernel: TestRuntime; faux: FauxHandle }> {
  const kernel = await openTestRuntime(t, { prefix: 'helmx-compact-queue-', externalSkillRoots: [] })
  return { kernel, faux: kernel.__faux }
}

/** Build a large context exceeding keepRecentTokens (20000) across 3 turns so manual compaction produces a summary. */
async function seedLargeContext(kernel: KernelRuntime, faux: FauxHandle): Promise<void> {
  const bigInput = '大规模上下文历史素材。'.repeat(5_000)
  faux.setResponses([
    fauxAssistantMessage('large history answer one'),
    fauxAssistantMessage('large history answer two'),
    fauxAssistantMessage('large history answer three'),
  ])
  for (const marker of ['round-1-unique-marker', 'round-2-unique-marker', 'round-3-unique-marker']) {
    await kernel.conversations.submitInput(1, `${marker}: ${bigInput}`)
    await kernel.conversations.waitForIdle(1)
  }
  await waitFor(() => (kernel.conversations.getConversation(1).contextUsage?.tokens ?? 0) > 30_000, 20_000)
}

describe('Compaction queueing, empty-skip reconciliation & rewind guard', () => {
  it('queues steer/followUp during compaction, rejects 409 when reject, commits pi.compaction first', async (t) => {
    const { kernel, faux } = await openCompactRuntime(t)
    await seedLargeContext(kernel, faux)

    const entered = deferred<void>()
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    const seenAssistantPrompts: string[][] = []

    faux.setResponses([
      async () => {
        entered.resolve()
        await gate.promise
        return fauxAssistantMessage('compacted summary of prior history')
      },
      async (ctx) => {
        seenAssistantPrompts.push(ctx.messages.map((m) => extractText(m.content)))
        return fauxAssistantMessage('reply based on compacted summary')
      },
    ])

    await kernel.conversations.compactConversation(1)
    await entered.promise
    await waitFor(() => kernel.conversations.getConversation(1).contextUsage?.compacting === true, 15_000)

    await assertRejectsCode(
      () => kernel.conversations.submitInput(1, 'rejected input during compaction', { whenBusy: 'reject' }),
      'conversation_busy',
      409,
    )

    const subFu = await kernel.conversations.submitInput(1, 'follow-up question after compaction', {
      whenBusy: 'followUp',
    })
    const subSt = await kernel.conversations.submitInput(1, 'steer instruction after compaction', { whenBusy: 'steer' })
    assert.ok(Number(subFu.submissionId) > 0 && Number(subSt.submissionId) > 0)

    await waitFor(() => (findLive(kernel, 1)?.queuedInputs?.length ?? 0) === 2, 10_000)
    assert.deepEqual(
      findLive(kernel, 1)!.queuedInputs!.map((q) => ({ text: q.text, mode: q.mode })),
      [
        { text: 'steer instruction after compaction', mode: 'steer' },
        { text: 'follow-up question after compaction', mode: 'followUp' },
      ],
    )

    const midDetail = await kernel.conversations.getConversationDetail(1, { limit: 100 })
    assert.equal(midDetail.entries.some((e) => e.kind === 'pi.compaction'), false)
    assert.equal(hasInputText(midDetail.entries, 'follow-up question after compaction'), false)

    gate.resolve()
    await kernel.conversations.waitForIdle(1)
    await waitQueuedEmpty(kernel)

    const finalDetail = await kernel.conversations.getConversationDetail(1, { limit: 100 })
    const compactionIdx = finalDetail.entries.findIndex((e) => e.kind === 'pi.compaction')
    const steerIdx = finalDetail.entries.findIndex(
      (e) =>
        e.kind === 'helmx.input' &&
        (e.data as { text?: string } | undefined)?.text === 'steer instruction after compaction',
    )
    const followUpIdx = finalDetail.entries.findIndex(
      (e) =>
        e.kind === 'helmx.input' &&
        (e.data as { text?: string } | undefined)?.text === 'follow-up question after compaction',
    )
    assert.ok(compactionIdx >= 0 && steerIdx > compactionIdx && followUpIdx > compactionIdx)
    assert.ok(hasAssistantText(finalDetail.entries, 'reply based on compacted summary'))
    assert.equal(seenAssistantPrompts.length, 1)
    const joinedPrompt = seenAssistantPrompts[0]!.join('\n')
    assert.ok(joinedPrompt.includes('compacted summary of prior history'))
    assert.equal(joinedPrompt.includes('round-1-unique-marker'), false)
  })

  it('withdrawQueuedInput cleanly withdraws queued input during manual compaction', async (t) => {
    const { kernel, faux } = await openCompactRuntime(t)
    await seedLargeContext(kernel, faux)

    const entered = deferred<void>()
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    faux.setResponses([
      async () => { entered.resolve(); await gate.promise; return fauxAssistantMessage('compacted summary') },
    ])

    await kernel.conversations.compactConversation(1)
    await entered.promise

    const { submissionId } = await kernel.conversations.submitInput(1, 'input to withdraw during compaction', {
      whenBusy: 'followUp',
    })
    await waitFor(() => (findLive(kernel, 1)?.queuedInputs?.length ?? 0) === 1, 10_000)

    const withdrawn = await kernel.conversations.withdrawQueuedInput(1, { submissionId: Number(submissionId) })
    assert.equal(withdrawn.status, 'withdrawn')
    await waitQueuedEmpty(kernel, 1, 10_000)

    gate.resolve()
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => kernel.conversations.getConversation(1).contextUsage?.compacting === undefined, 15_000)

    const detail = await kernel.conversations.getConversationDetail(1, { limit: 100 })
    assert.ok(detail.entries.some((e) => e.kind === 'pi.compaction'))
    assert.equal(hasInputText(detail.entries, 'input to withdraw during compaction'), false)
    assert.equal(faux.state.callCount, 4)
  })

  it('abortConversation aborts manual compaction, keeps queued input dormant, allows withdraw', async (t) => {
    const { kernel, faux } = await openCompactRuntime(t)
    const notices = recordNotifications(t, kernel, 1)
    await seedLargeContext(kernel, faux)

    const entered = deferred<void>()
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    faux.setResponses([
      async (_ctx, opts) => {
        entered.resolve()
        await waitForGateOrAbort(gate.promise, opts?.signal)
        return fauxAssistantMessage('must not finish')
      },
    ])

    await kernel.conversations.compactConversation(1)
    await entered.promise
    const { submissionId } = await kernel.conversations.submitInput(1, 'input kept across abort', { whenBusy: 'steer' })
    await waitFor(() => (findLive(kernel, 1)?.queuedInputs?.length ?? 0) === 1, 10_000)

    await kernel.conversations.abortConversation(1)
    await waitFor(() => kernel.conversations.getConversation(1).contextUsage?.compacting === undefined, 15_000)
    await new Promise((r) => setTimeout(r, 80))

    assert.equal(notices.some((n) => n.title === 'Current context does not need compaction'), false)
    assert.equal(notices.some((n) => n.title === 'Context compaction failed'), false)
    const detail = await kernel.conversations.getConversationDetail(1, { limit: 100 })
    assert.equal(detail.entries.some((e) => e.kind === 'pi.compaction'), false)
    assert.equal(hasInputText(detail.entries, 'input kept across abort'), false)
    const keptLive = findLive(kernel, 1)
    assert.equal(keptLive?.queuedInputs?.length, 1)
    assert.equal(keptLive?.queuedInputs?.[0]?.text, 'input kept across abort')
    assert.equal(kernel.activitySnapshot().queuedConversations, 0)

    const tracker = (kernel as unknown as { tracker: ConversationTracker }).tracker
    assert.equal(tracker.isConversationBusy(1), false)
    const mirror = tracker.core.mirrors.get(1)
    assert.equal(mirror?.trackedInputs.size ?? 0, 1)
    assert.equal(mirror?.submissionIndex.size ?? 0, 1)

    const withdrawn = await kernel.conversations.withdrawQueuedInput(1, { submissionId: Number(submissionId) })
    assert.equal(withdrawn.status, 'withdrawn')
    await waitQueuedEmpty(kernel, 1, 10_000)
    assert.equal(mirror?.trackedInputs.size ?? 0, 0)
    assert.equal(mirror?.submissionIndex.size ?? 0, 0)
  })

  it('empty-skip manual compaction (<20000 tokens) emits notice and reconciles queued inputs', async (t) => {
    // 4a. Naturally short context
    const shortRt = await openCompactRuntime(t)
    const notices1 = recordNotifications(t, shortRt.kernel, 1)
    shortRt.faux.setResponses([fauxAssistantMessage('short dialog answer')])
    await shortRt.kernel.conversations.submitInput(1, 'short issue')
    await shortRt.kernel.conversations.waitForIdle(1)
    await shortRt.kernel.conversations.compactConversation(1)
    await waitFor(() => notices1.some((n) => n.title === 'Current context does not need compaction'), 10_000)
    const notice = notices1.find((n) => n.title === 'Current context does not need compaction')!
    assert.equal(notice.level, 'info')
    assert.equal(notice.conversationId, 1)
    assert.match(notice.body ?? '', /no new summary was generated/)

    // 4b. Latched beforeCompact decline with queued input
    const { kernel, faux } = await openCompactRuntime(t)
    const notices2 = recordNotifications(t, kernel, 1)
    const hookEntered = deferred<void>()
    const hookGate = deferred<void>()
    t.onTestFinished(() => hookGate.resolve())
    kernel.registry.install(
      defineExtension({
        name: 'test-decline-compact',
        hooks: [
          hook(CompactionTask, {
            beforeCompact: async () => { hookEntered.resolve(); await hookGate.promise; return { kind: 'decline' } },
          }),
        ],
      }),
    )

    await seedLargeContext(kernel, faux)
    faux.setResponses([fauxAssistantMessage('auto-resumed reply after empty skip')])
    await kernel.conversations.compactConversation(1)
    await hookEntered.promise
    await waitFor(() => kernel.conversations.getConversation(1).contextUsage?.compacting === true, 10_000)

    await kernel.conversations.submitInput(1, 'queued question during empty-skip compaction', { whenBusy: 'followUp' })
    await waitFor(() => (findLive(kernel, 1)?.queuedInputs?.length ?? 0) === 1, 10_000)

    hookGate.resolve()
    await waitFor(() => notices2.some((n) => n.title === 'Current context does not need compaction'), 15_000)
    await kernel.conversations.waitForIdle(1)
    await waitQueuedEmpty(kernel)

    const detail = await kernel.conversations.getConversationDetail(1, { limit: 100 })
    assert.equal(detail.entries.some((e) => e.kind === 'pi.compaction'), false)
    assert.ok(hasInputText(detail.entries, 'queued question during empty-skip compaction'))
    assert.ok(hasAssistantText(detail.entries, 'auto-resumed reply after empty skip'))
  })

  it('failed manual compaction emits error notice, skips running queue, preserves queuedInputs', async (t) => {
    const { kernel, faux } = await openCompactRuntime(t)
    const notices = recordNotifications(t, kernel, 1)
    await seedLargeContext(kernel, faux)

    const entered = deferred<void>()
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    faux.setResponses([
      async () => {
        entered.resolve()
        await gate.promise
        return fauxAssistantMessage('summary failed', { stopReason: 'error', errorMessage: 'mock compact error' })
      },
      fauxAssistantMessage('reply that must never execute'),
    ])

    await kernel.conversations.compactConversation(1)
    await entered.promise
    await kernel.conversations.submitInput(1, 'input kept in queue after failure', { whenBusy: 'followUp' })
    await waitFor(() => (findLive(kernel, 1)?.queuedInputs?.length ?? 0) === 1, 10_000)

    gate.resolve()
    await waitFor(() => notices.some((n) => n.title === 'Context compaction failed'), 15_000)
    await waitFor(() => kernel.conversations.getConversation(1).contextUsage?.compacting === undefined, 15_000)
    await new Promise((r) => setTimeout(r, 80))

    const failNotice = notices.find((n) => n.title === 'Context compaction failed')!
    assert.equal(failNotice.level, 'error')
    assert.match(failNotice.body ?? '', /mock compact error/)
    assert.equal(notices.some((n) => n.title === 'Current context does not need compaction'), false)

    const live = findLive(kernel, 1)
    assert.equal(live?.queuedInputs?.length, 1)
    assert.equal(live?.queuedInputs?.[0]?.text, 'input kept in queue after failure')

    const detail = await kernel.conversations.getConversationDetail(1, { limit: 100 })
    assert.equal(hasInputText(detail.entries, 'input kept in queue after failure'), false)
    assert.equal(faux.state.callCount, 4)
  })

  it('replaceFromEntryId during manual compaction aborts compaction and commits cleanly', async (t) => {
    const { kernel, faux } = await openCompactRuntime(t)
    const notices = recordNotifications(t, kernel, 1)
    await seedLargeContext(kernel, faux)

    const preDetail = await kernel.conversations.getConversationDetail(1, { limit: 50 })
    const lastHumanEntry = [...preDetail.entries].reverse().find((e) => e.kind === 'helmx.input')
    assert.ok(lastHumanEntry)
    const targetEntryId = Number(lastHumanEntry!.id)

    const entered = deferred<void>()
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    faux.setResponses([
      async (_ctx, opts) => {
        entered.resolve()
        await waitForGateOrAbort(gate.promise, opts?.signal)
        return fauxAssistantMessage('must not finish')
      },
      fauxAssistantMessage('new reply after in-place overwrite'),
    ])

    await kernel.conversations.compactConversation(1)
    await entered.promise
    await waitFor(() => kernel.conversations.getConversation(1).contextUsage?.compacting === true, 15_000)

    await kernel.conversations.submitInput(1, 'new issue replacing history during compaction', {
      replaceFromEntryId: targetEntryId,
    })
    await kernel.conversations.waitForIdle(1)
    await new Promise((r) => setTimeout(r, 80))

    const finalDetail = await kernel.conversations.getConversationDetail(1, { limit: 50 })
    assert.ok(finalDetail.entries.some((e) => e.kind === 'helmx.rewind'))
    assert.ok(hasInputText(finalDetail.entries, 'new issue replacing history during compaction'))
    assert.ok(hasAssistantText(finalDetail.entries, 'new reply after in-place overwrite'))
    assert.equal(finalDetail.entries.some((e) => e.kind === 'pi.compaction'), false)
    assert.equal(notices.some((n) => n.title === 'Current context does not need compaction'), false)
  })

  it('uses global compactionModel & compactionThinkingLevel across restarts; no silent fallback', async (t) => {
    const dir = await useTempDir(t, 'helmx-compact-global-model-')
    const fauxOptions = {
      models: [
        { id: 'faux-1', reasoning: true, maxTokens: 16_384, contextWindow: 128_000 },
        { id: 'faux-2', reasoning: true, maxTokens: 2_048, contextWindow: 128_000 },
      ],
    }
    const seenSummaryCalls: Array<{ modelId: string; maxTokens?: number; reasoning?: unknown }> = []

    const k1 = await openRuntime(dir, { fauxOptions, externalSkillRoots: [] })
    try {
      await k1.models.setDefaultModel(undefined, 'high', 'faux/faux-2', 'low')
      const catalog = await k1.models.listModels()
      assert.equal(catalog.defaultCompactionModel, 'faux/faux-2')
      assert.equal(catalog.defaultCompactionThinkingLevel, 'low')

      await seedLargeContext(k1, k1.__faux)
      k1.__faux.setResponses([
        async (_ctx, opts, _state, model) => {
          seenSummaryCalls.push({ modelId: model.id, maxTokens: opts?.maxTokens, reasoning: opts?.reasoning })
          return fauxAssistantMessage('summary from faux-2')
        },
      ])
      await k1.conversations.compactConversation(1)
      await waitFor(
        () =>
          seenSummaryCalls.length === 1 &&
          k1.conversations.getConversation(1).contextUsage?.compacting === undefined,
        20_000,
      )
      assert.equal(seenSummaryCalls[0]?.modelId, 'faux-2')
      assert.equal(seenSummaryCalls[0]?.reasoning, 'low')
      assert.ok((seenSummaryCalls[0]?.maxTokens ?? 0) <= 2_048)
    } finally {
      await k1.close()
    }

    const k2 = await openTestRuntime(t, { dir, fauxOptions, externalSkillRoots: [] })
    const reloadedCatalog = await k2.models.listModels()
    assert.equal(reloadedCatalog.defaultCompactionModel, 'faux/faux-2')
    assert.equal(reloadedCatalog.defaultCompactionThinkingLevel, 'low')

    // Disabling configured compactionModel fails explicitly without silent fallback.
    await k2.models.setDisabledModels('faux', ['faux-2'])
    await seedLargeContext(k2, k2.__faux)
    const notices = recordNotifications(t, k2, 1)
    k2.__faux.setResponses([fauxAssistantMessage('must not fall back to faux-1')])
    await k2.conversations.compactConversation(1)
    await waitFor(() => notices.some((n) => n.level === 'error' && n.title === 'Context compaction failed'), 15_000)
    assert.equal(k2.__faux.getPendingResponseCount(), 1)

    // Clearing restores using conversation's current model & thinking level.
    await k2.models.setDisabledModels('faux', [])
    await k2.models.setDefaultModel(undefined, undefined, '', '')
    const clearedCatalog = await k2.models.listModels()
    assert.equal(clearedCatalog.defaultCompactionModel, undefined)
    assert.equal(clearedCatalog.defaultCompactionThinkingLevel, undefined)
    const clearedCalls: Array<{ modelId: string; reasoning?: unknown }> = []
    k2.__faux.setResponses([
      async (_ctx, opts, _state, model) => {
        clearedCalls.push({ modelId: model.id, reasoning: opts?.reasoning })
        return fauxAssistantMessage('summary from current model faux-1')
      },
    ])
    await k2.conversations.compactConversation(1)
    await waitFor(
      () => clearedCalls.length === 1 && k2.conversations.getConversation(1).contextUsage?.compacting === undefined,
      20_000,
    )
    assert.equal(clearedCalls[0]?.modelId, 'faux-1')
    assert.equal(clearedCalls[0]?.reasoning, 'high')
  })

  it('native spawn resume during manual compaction queues helmx.input behind pi.compaction', async (t) => {
    const { kernel, faux } = await openCompactRuntime(t)
    const bigInput = '子会话大规模上下文历史素材。'.repeat(5_000)
    faux.setResponses([
      fauxAssistantMessage('child round 1'),
      fauxAssistantMessage('child round 2'),
      fauxAssistantMessage('child round 3'),
    ])
    let childId = 0
    await kernel.agentSpawn.spawnAgent({
      parentConversationId: 1,
      prompt: `child-round-1-marker: ${bigInput}`,
      onResolved: (info) => { childId = info.conversationId ?? 0 },
    })
    assert.ok(childId > 0)
    for (const marker of ['child-round-2-marker', 'child-round-3-marker']) {
      await kernel.agentSpawn.spawnAgent({
        parentConversationId: 1,
        resume: String(childId),
        prompt: `${marker}: ${bigInput}`,
      })
    }
    await waitFor(() => (kernel.conversations.getConversation(childId).contextUsage?.tokens ?? 0) > 30_000, 20_000)

    const entered = deferred<void>()
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    const seenChildPrompts: string[][] = []
    faux.setResponses([
      async () => { entered.resolve(); await gate.promise; return fauxAssistantMessage('compacted child summary') },
      async (ctx) => {
        seenChildPrompts.push(ctx.messages.map((m) => extractText(m.content)))
        return fauxAssistantMessage('child answer after compaction')
      },
    ])

    await kernel.conversations.compactConversation(childId)
    await entered.promise
    await waitFor(() => kernel.conversations.getConversation(childId).contextUsage?.compacting === true, 15_000)

    const resumedTurn = kernel.agentSpawn.spawnAgent({
      parentConversationId: 1,
      resume: String(childId),
      prompt: 'post-compaction child task',
      requestId: 'req-spawn-compact-1',
    })

    await waitFor(() => (findLive(kernel, childId)?.queuedInputs?.length ?? 0) === 1, 10_000)
    const queued = findLive(kernel, childId)!.queuedInputs!
    assert.equal(queued[0]?.text, 'post-compaction child task')
    assert.equal(queued[0]?.origin, 'agent')
    assert.equal(seenChildPrompts.length, 0)

    gate.resolve()
    assert.equal(await resumedTurn, 'child answer after compaction')
    await kernel.conversations.waitForIdle(childId)

    const finalDetail = await kernel.conversations.getConversationDetail(childId, { limit: 100 })
    const compactionIdx = finalDetail.entries.findIndex((e) => e.kind === 'pi.compaction')
    const resumeInputIdx = finalDetail.entries.findIndex(
      (e) =>
        e.kind === 'helmx.input' &&
        (e.data as { id?: string } | undefined)?.id === 'req-spawn-compact-1',
    )
    assert.ok(compactionIdx >= 0 && resumeInputIdx > compactionIdx)
    assert.equal(seenChildPrompts.length, 1)
    const joined = seenChildPrompts[0]!.join('\n')
    assert.ok(joined.includes('compacted child summary'))
    assert.equal(joined.includes('child-round-1-marker'), false)
  })
})
