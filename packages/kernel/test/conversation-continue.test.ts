/**
 * Integration tests for in-place turn continuation (`continueConversation` / `POST /api/conversations/:id/continue`):
 * mid-turn tool tail preservation, logical-turn input/origin continuity (single/double fail & restart),
 * post-compaction continuation, rejection boundaries (409), and HTTP contract (202 / ?wait=1 / ?wait=0).
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { TURN_FAILURE_ENTRY_KIND, type ConversationInput, type TurnFailureEntryData, type TurnOutcome } from '@helmx/protocol'
import type { ConversationTracker } from '../src/runtime/conversations.js'
import { getSdkConversation, scanSdkEntries } from '../src/runtime/sdk-ids.js'
import { ASK_USER_TOOL_NAME } from '../src/runtime/tools.js'
import { assertRejectsCode, deferred, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { apiCall } from './helpers/http-api.js'
import { openTestRuntimeCtx, waitForConversationStatus, type TestRuntime } from './helpers/runtime-fixture.js'
import { extractContentText } from './helpers/conv-fixture.js'

interface RecordedHooks {
  beforeTurns: Array<{ conversationId: number; inputs: ConversationInput[] }>
  settledTurns: Array<{ conversationId: number; outcome: TurnOutcome; inputs: ConversationInput[]; error?: string }>
}

async function openContinueRuntime(t: CleanupRegistrar, dir?: string) {
  const ctx = await openTestRuntimeCtx(t, { ...(dir !== undefined ? { dir } : {}), externalSkillRoots: [] })
  const hooks: RecordedHooks = { beforeTurns: [], settledTurns: [] }
  await ctx.runtime.plugins.register({
    id: 'test:continue-hook-spy',
    definePlugin: (pctx) => {
      pctx.hook.onBeforeTurn((p) => { hooks.beforeTurns.push({ conversationId: p.conversation.id, inputs: structuredClone(p.inputs) }) })
      pctx.hook.onTurnSettled((p) => {
        hooks.settledTurns.push({ conversationId: p.conversation.id, outcome: p.outcome, inputs: structuredClone(p.inputs), ...(p.error !== undefined ? { error: p.error } : {}) })
      })
    },
  })
  return { kernel: ctx.runtime, dir: ctx.dir, faux: ctx.faux, hooks }
}

async function submitAndFail(
  k: TestRuntime,
  id: number,
  text: string,
  errorMessage: string,
  opts?: { origin?: 'human'; meta?: Record<string, unknown> },
): Promise<void> {
  k.__faux.setResponses([fauxAssistantMessage('err', { stopReason: 'error', errorMessage })])
  await k.conversations.submitInput(id, text, opts)
  await k.conversations.waitForIdle(id).catch(() => {})
  await waitForConversationStatus(k, id, 'error', 15_000)
}

async function continueToDone(k: TestRuntime, id: number, reply: string): Promise<number> {
  k.__faux.setResponses([fauxAssistantMessage(reply)])
  const { submissionId } = await k.conversations.continueConversation(id)
  await k.conversations.waitForIdle(id)
  await waitForConversationStatus(k, id, 'done', 15_000)
  return submissionId
}

async function seedCompactable(k: TestRuntime, id: number, prefix: string, extra: ReturnType<typeof fauxAssistantMessage>[] = []): Promise<void> {
  const big = `${prefix}上下文素材。`.repeat(5_000)
  k.__faux.setResponses([fauxAssistantMessage('s1'), fauxAssistantMessage('s2'), fauxAssistantMessage('s3'), ...extra])
  for (const tag of ['r1', 'r2', 'r3']) {
    await k.conversations.submitInput(id, `${tag}: ${big}`)
    await k.conversations.waitForIdle(id)
  }
  await waitFor(() => (k.conversations.getConversation(id).contextUsage?.tokens ?? 0) > 30_000, 20_000)
}

function assertInputMeta(inp: ConversationInput | undefined, text: string, meta: Record<string, unknown>): void {
  assert.deepEqual({ text: inp?.text, origin: inp?.origin, meta: inp?.meta }, { text, origin: 'human', meta })
}

describe('Conversation continue (in-place turn retry)', () => {
  it('continues from mid-turn tool result tail without rewinding or adding synthetic user messages', async (t) => {
    const { kernel, dir, faux } = await openContinueRuntime(t)
    writeFileSync(join(dir, 'probe.txt'), 'preserved-tool-content-42', 'utf8')
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('read', { path: 'probe.txt' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('halfway broken output', { stopReason: 'error', errorMessage: 'simulated network disconnect' }),
    ])

    await kernel.conversations.submitInput(1, 'investigate probe.txt')
    await kernel.conversations.waitForIdle(1).catch(() => {})
    await waitForConversationStatus(kernel, 1, 'error', 15_000)
    assert.ok(kernel.conversations.getConversation(1).lastError?.includes('simulated network disconnect'))

    const seenRoles: string[] = []
    let sawToolResult = false
    let sawErroredPartial = false
    faux.setResponses([async (ctx) => {
      for (const msg of ctx.messages) {
        seenRoles.push(msg.role)
        const txt = extractContentText(msg.content)
        if (msg.role === 'toolResult' && txt.includes('preserved-tool-content-42')) sawToolResult = true
        if (msg.role === 'assistant' && txt.includes('halfway broken output')) sawErroredPartial = true
      }
      return fauxAssistantMessage('continued final answer: preserved-tool-content-42')
    }])

    const continued = await kernel.conversations.continueConversation(1)
    assert.ok(Number(continued.submissionId) > 0)
    await kernel.conversations.waitForIdle(1)
    await waitForConversationStatus(kernel, 1, 'done', 15_000)

    assert.equal(kernel.conversations.getConversation(1).lastError, undefined)
    assert.deepEqual([sawToolResult, sawErroredPartial, seenRoles.filter((r) => r === 'user').length, seenRoles.at(-1)], [true, false, 1, 'toolResult'])

    const entries = (await kernel.conversations.getConversationDetail(1, { limit: 50 })).entries
    assert.equal(entries.some((e) => e.kind === 'helmx.rewind'), false)
    assert.equal(entries.filter((e) => e.kind === 'helmx.input').length, 1)
    assert.equal(entries.filter((e) => e.kind === 'pi.user').length, 0)
    assert.ok(entries.some((e) => e.kind === 'pi.tool-result'))
    assert.equal(await kernel.conversations.getLastAssistantText(1), 'continued final answer: preserved-tool-content-42')
  })

  it('preserves original ConversationInput and origin across single/double failures and runtime restarts', async (t) => {
    const { kernel, faux, hooks } = await openContinueRuntime(t)

    // 1. Single failure -> continue -> done
    const c1 = await kernel.conversations.createConversation({ title: 'Single Fail' })
    await submitAndFail(kernel, c1.id, 'original human task', 'disconnect 1', { origin: 'human', meta: { trace: 'm1' } })
    assert.deepEqual([hooks.settledTurns.at(-1)!.outcome, hooks.settledTurns.at(-1)!.inputs[0]?.text], ['failed', 'original human task'])
    await continueToDone(kernel, c1.id, 'recovered once')
    const b1 = hooks.beforeTurns.filter((b) => b.conversationId === c1.id)
    const s1 = hooks.settledTurns.filter((s) => s.conversationId === c1.id)
    assert.deepEqual([b1.length, s1.length, s1[1]!.outcome], [2, 2, 'completed'])
    assertInputMeta(b1[1]!.inputs[0], 'original human task', { trace: 'm1' })
    assertInputMeta(s1[1]!.inputs[0], 'original human task', { trace: 'm1' })

    // 2. Consecutive double failure -> continue -> fail -> continue -> done
    const c2 = await kernel.conversations.createConversation({ title: 'Double Fail' })
    await submitAndFail(kernel, c2.id, 'double fail task', 'disconnect d1', { origin: 'human', meta: { trace: 'd2' } })
    faux.setResponses([fauxAssistantMessage('err-d2', { stopReason: 'error', errorMessage: 'disconnect d2' })])
    await kernel.conversations.continueConversation(c2.id)
    await kernel.conversations.waitForIdle(c2.id).catch(() => {})
    await waitFor(() => kernel.conversations.getConversation(c2.id).lastError?.includes('disconnect d2') === true)
    await continueToDone(kernel, c2.id, 'recovered after double failure')
    const b2 = hooks.beforeTurns.filter((b) => b.conversationId === c2.id)
    const s2 = hooks.settledTurns.filter((s) => s.conversationId === c2.id)
    assert.deepEqual([b2.length, s2.length, s2[2]!.outcome], [3, 3, 'completed'])
    assertInputMeta(b2[2]!.inputs[0], 'double fail task', { trace: 'd2' })
    assertInputMeta(s2[2]!.inputs[0], 'double fail task', { trace: 'd2' })

    // 3. Restart durability
    const restartDir = useTempDir(t, 'helmx-continue-restart-')
    const { kernel: k1 } = await openContinueRuntime(t, restartDir)
    await submitAndFail(k1, 1, 'survive restart task', 'upstream down before restart', { origin: 'human', meta: { persist: true } })
    await k1.close()

    const { kernel: k2, hooks: h2 } = await openContinueRuntime(t, restartDir)
    assert.equal(k2.conversations.getConversation(1).status, 'error')
    await continueToDone(k2, 1, 'recovered after restart')
    assert.equal(k2.conversations.getConversation(1).lastError, undefined)
    assert.deepEqual([h2.beforeTurns.length, h2.settledTurns.length, h2.settledTurns[0]!.outcome], [1, 1, 'completed'])
    assertInputMeta(h2.beforeTurns[0]!.inputs[0], 'survive restart task', { persist: true })
    assertInputMeta(h2.settledTurns[0]!.inputs[0], 'survive restart task', { persist: true })
  })

  it('continues cleanly after pi.compaction even when context.head is the newest entry', async (t) => {
    const { kernel } = await openContinueRuntime(t)
    await seedCompactable(kernel, 1, '大规模', [fauxAssistantMessage('compacted summary payload')])
    await kernel.conversations.compactConversation(1)
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => kernel.conversations.getConversation(1).contextUsage?.compacting === undefined, 15_000)
    assert.ok((await kernel.conversations.getConversationDetail(1, { limit: 100 })).entries.some((e) => e.kind === 'pi.compaction'))

    await submitAndFail(kernel, 1, 'after compaction question', 'post-compaction reset')
    await continueToDone(kernel, 1, 'resumed cleanly after compaction')
    assert.equal(await kernel.conversations.getLastAssistantText(1), 'resumed cleanly after compaction')
  })

  it.for(['live observation', 'startup recovery'] as const)('keeps blocking compaction failure in the transcript via %s', async (mode, t) => {
    const dir = useTempDir(t, 'helmx-compaction-failure-history-')
    const { kernel: initial, faux } = await openContinueRuntime(t, dir)
    let kernel = initial
    await seedCompactable(kernel, 1, '压缩失败历史')
    const lookupNative = (instance: TestRuntime) => getSdkConversation((instance as unknown as { harness: Parameters<typeof getSdkConversation>[0] }).harness, 1)
    const native = await lookupNative(kernel)
    assert.ok(native)
    await native.configure({ compaction: { keepRecentTokens: 100, reserveTokens: 124_000 } }, BACKGROUND_CONTEXT)
    const secret = 'private-compaction-key-fixture'
    kernel.stash.addRedaction(secret)
    const compactEntered = deferred<void>()
    const compactGate = deferred<void>()
    t.onTestFinished(() => compactGate.resolve())
    faux.setResponses([async () => {
      compactEntered.resolve()
      await compactGate.promise
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: `insufficient_quota: ${secret}` })
    }])
    await kernel.conversations.submitInput(1, 'continue the work after compaction')
    await compactEntered.promise
    if (mode === 'startup recovery') {
      const { tracker } = kernel as unknown as { tracker: ConversationTracker }
      tracker.stopObserving(1)
    }
    compactGate.resolve()
    if (mode === 'startup recovery') {
      await native.waitForIdle(BACKGROUND_CONTEXT)
      const beforeBoot = await scanSdkEntries(native, 'descending', 10, undefined, BACKGROUND_CONTEXT)
      assert.ok(beforeBoot.items.every((entry) => entry.kind !== TURN_FAILURE_ENTRY_KIND))
      await kernel.close()
      kernel = (await openContinueRuntime(t, dir)).kernel
    }
    await waitForConversationStatus(kernel, 1, 'error', 15_000)
    assert.match(kernel.conversations.getConversation(1).lastError ?? '', /Compaction failed:/)
    await waitFor(async () => (await kernel.conversations.getConversationDetail(1)).entries.some((entry) => entry.kind === TURN_FAILURE_ENTRY_KIND))
    const failed = await kernel.conversations.getConversationDetail(1)
    const failure = failed.entries.find((entry) => entry.kind === TURN_FAILURE_ENTRY_KIND)!
    const data = failure.data as TurnFailureEntryData
    assert.equal(data.taskId, failed.failureTaskId)
    assert.equal(failure.model, undefined)
    assert.equal(failed.lastEntryId, Number(failure.id))
    assert.deepEqual(await kernel.conversations.getConversationEntry(1, Number(failure.id)), failure)
    const compactDetail = await kernel.conversations.getConversationDetail(1, { turns: 1, view: 'compact' })
    assert.deepEqual(compactDetail.entries.find((entry) => entry.id === failure.id), failure)
    assert.match(data.detail ?? '', /Compaction failed: Summarization failed: .*insufficient_quota: \[REDACTED\]/)
    assert.ok(!JSON.stringify(failure).includes(secret))
    assert.ok(failed.entries.every((entry) => entry.taskId !== data.taskId || entry.kind !== 'pi.assistant'))
    const inputId = failed.entries.findLast((entry) => entry.kind === 'helmx.input')!.id

    await kernel.conversations.updateConversation(1, { clearError: true })
    assert.equal(kernel.conversations.getConversation(1).lastError, undefined)
    await kernel.close()

    const { kernel: reopened, faux: resumedFaux } = await openContinueRuntime(t, dir)
    const reopenedNative = await lookupNative(reopened)
    assert.ok(reopenedNative)
    await reopenedNative.configure({ compaction: null }, BACKGROUND_CONTEXT)
    let sawHistory = true
    resumedFaux.setResponses([(ctx) => {
      sawHistory = JSON.stringify(ctx.messages).includes('insufficient_quota')
      return fauxAssistantMessage('recovered after compaction failure')
    }])
    await reopened.conversations.continueConversation(1)
    await reopened.conversations.waitForIdle(1)
    assert.equal(sawHistory, false)
    const continued = await reopened.conversations.getConversationDetail(1)
    assert.deepEqual(continued.entries.filter((entry) => entry.kind === TURN_FAILURE_ENTRY_KIND).map((entry) => entry.id), [failure.id])
    assert.ok(continued.entries.findIndex((entry) => entry.id === failure.id) < continued.entries.findLastIndex((entry) => entry.kind === 'pi.assistant'))
    assert.equal(continued.entries.filter((entry) => entry.kind === 'helmx.input').length, 4)

    resumedFaux.setResponses([fauxAssistantMessage('replacement answer')])
    await reopened.conversations.submitInput(1, 'replace the failed request', { replaceFromEntryId: Number(inputId) })
    await reopened.conversations.waitForIdle(1)
    assert.ok(!(await reopened.conversations.getConversationDetail(1)).entries.some((entry) => entry.id === failure.id))
  })

  it('enforces rejection boundaries with zero state corruption (nothing_to_continue, busy, compacting, ask_pending, model_disabled)', async (t) => {
    const { kernel, faux } = await openContinueRuntime(t)
    const convs = kernel.conversations

    // 1. Empty idle & 2. Answered done -> nothing_to_continue
    const emptySeq = convs.getConversation(1).stateChangeSeq
    await assertRejectsCode(() => convs.continueConversation(1), 'nothing_to_continue', 409)
    assert.deepEqual([convs.getConversation(1).status, convs.getConversation(1).stateChangeSeq], ['idle', emptySeq])

    faux.setResponses([fauxAssistantMessage('complete reply')])
    await convs.submitInput(1, 'completed question')
    await convs.waitForIdle(1)
    await waitForConversationStatus(kernel, 1, 'done', 15_000)
    const doneSeq = convs.getConversation(1).stateChangeSeq
    await assertRejectsCode(() => convs.continueConversation(1), 'nothing_to_continue', 409)
    assert.deepEqual([convs.getConversation(1).status, convs.getConversation(1).stateChangeSeq], ['done', doneSeq])

    // 3. Active working -> conversation_busy
    const busy = await convs.createConversation({ title: 'Busy Conv' })
    const busyEntered = deferred<void>()
    const busyGate = deferred<void>()
    t.onTestFinished(() => busyGate.resolve())
    faux.setResponses([async () => { busyEntered.resolve(); await busyGate.promise; return fauxAssistantMessage('busy done') }])
    await convs.submitInput(busy.id, 'hold active turn')
    await busyEntered.promise
    await waitForConversationStatus(kernel, busy.id, 'working', 15_000)
    await assertRejectsCode(() => convs.continueConversation(busy.id), 'conversation_busy', 409)
    busyGate.resolve()
    await convs.waitForIdle(busy.id)

    // 4. Active compaction while idle -> conversation_busy
    const compact = await convs.createConversation({ title: 'Compacting Conv' })
    await seedCompactable(kernel, compact.id, '大规模压缩阻塞')
    const compactEntered = deferred<void>()
    const compactGate = deferred<void>()
    t.onTestFinished(() => compactGate.resolve())
    faux.setResponses([async () => { compactEntered.resolve(); await compactGate.promise; return fauxAssistantMessage('compact done') }])
    await convs.compactConversation(compact.id)
    await compactEntered.promise
    await waitFor(() => convs.getConversation(compact.id).contextUsage?.compacting === true, 15_000)
    await assertRejectsCode(() => convs.continueConversation(compact.id), 'conversation_busy', 409)
    compactGate.resolve()
    await convs.waitForIdle(compact.id)

    // 5. Pending AskDoc -> ask_pending
    const askConv = await convs.createConversation({ title: 'Ask Conv' })
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall(ASK_USER_TOOL_NAME, { questions: [{ id: 'confirm', question: 'Continue?', type: 'confirm' }] })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('after ask'),
    ])
    await convs.submitInput(askConv.id, 'trigger ask')
    await waitFor(() => kernel.asks.listAsks('pending').some((a) => a.conversationId === askConv.id))
    const pendingAsk = kernel.asks.listAsks('pending').find((a) => a.conversationId === askConv.id)!
    await assertRejectsCode(() => convs.continueConversation(askConv.id), 'ask_pending', 409)
    assert.equal(kernel.asks.getAsk(pendingAsk.id)?.status, 'pending')
    await kernel.asks.answerAsk(pendingAsk.id, { confirm: 'true' })
    await convs.waitForIdle(askConv.id)

    // 6. Disabled model -> model_disabled, then succeeds once re-enabled
    const modelConv = await convs.createConversation({ title: 'Disabled Model' })
    await submitAndFail(kernel, modelConv.id, 'before model disable', 'network drop')
    await kernel.models.setDisabledModels('faux', ['faux-1'])
    await assertRejectsCode(() => convs.continueConversation(modelConv.id), 'model_disabled', 409)
    assert.equal(convs.getConversation(modelConv.id).status, 'error')
    await kernel.models.setDisabledModels('faux', [])
    await continueToDone(kernel, modelConv.id, 're-enabled continue reply')
    assert.equal(await convs.getLastAssistantText(modelConv.id), 're-enabled continue reply')
  })

  it('exposes HTTP POST /api/conversations/:id/continue with strict wait query validation', async (t) => {
    const { kernel, faux } = await openContinueRuntime(t)

    await submitAndFail(kernel, 1, 'http continue 202', 'http fail 1')
    faux.setResponses([fauxAssistantMessage('http async answer')])
    const res202 = await apiCall(kernel, 'POST', '/api/conversations/1/continue')
    assert.ok(res202.status === 202 && res202.body.status === 'accepted' && typeof res202.body.submissionId === 'number' && Number(res202.body.submissionId) > 0)
    await kernel.conversations.waitForIdle(1)
    await waitForConversationStatus(kernel, 1, 'done', 15_000)
    assert.equal(await kernel.conversations.getLastAssistantText(1), 'http async answer')

    const badWait = await apiCall(kernel, 'POST', '/api/conversations/1/continue?wait=0')
    assert.deepEqual([badWait.status, badWait.code], [400, 'validation_error'])

    const conv2 = await kernel.conversations.createConversation({ title: 'HTTP Wait' })
    await submitAndFail(kernel, conv2.id, 'http continue wait=1', 'http fail 2')
    faux.setResponses([fauxAssistantMessage('http waited answer')])
    const res200 = await apiCall(kernel, 'POST', `/api/conversations/${conv2.id}/continue?wait=1`)
    assert.deepEqual([res200.status, res200.body.conversationId, res200.body.text, res200.body.status], [200, conv2.id, 'http waited answer', 'completed'])
  })
})
