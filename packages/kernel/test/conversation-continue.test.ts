/**
 * Integration tests for in-place turn continuation (`continueConversation` / `POST /api/conversations/:id/continue`):
 *
 * Covers (real KernelRuntime + SQLite + pi-durable + faux provider):
 * 1. Mid-turn tool failure + in-place continue: preserves prior tool calls/results without `helmx.rewind`
 *    or synthetic user messages, feeds the full prompt tail to the resumed model call, and clears `lastError`.
 * 2. Logical-turn input & origin continuity: single failure, consecutive double failures, and KernelRuntime restart
 *    all preserve the original `ConversationInput`s on `before_turn` and `turn_settled` (with `origin` & `meta`).
 * 3. Post-compaction failure + continue: handles `pi.compaction` (`context.head` newer than `context.entries`).
 * 4. Rejection boundaries with zero side effects: empty/answered (`409 nothing_to_continue`), busy running or
 *    active compaction (`409 conversation_busy`), pending AskDoc (`409 ask_pending`), disabled model (`409 model_disabled`).
 * 5. HTTP contract: `POST /api/conversations/:id/continue` (`202 { submissionId }`), `?wait=1` (`200 ConversationInputResult`),
 *    and `?wait=0` (`400 validation_error`).
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationInput, TurnOutcome } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import { handleApi } from '../src/http/routes.js'
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { ASK_USER_TOOL_NAME } from '../src/runtime/tools.js'
import { cleanupDir, makeFauxModels, makeTempDir, waitFor } from './helpers.js'
import { createEnvFabric } from '@helmx/envfabric'

type FauxHandle = ReturnType<typeof makeFauxModels>['faux']

interface RecordedHooks {
  beforeTurns: Array<{ conversationId: number; inputs: ConversationInput[] }>
  settledTurns: Array<{ conversationId: number; outcome: TurnOutcome; inputs: ConversationInput[]; error?: string }>
}

async function openRuntime(dir: string): Promise<{
  kernel: KernelRuntime
  faux: FauxHandle
  hooks: RecordedHooks
}> {
  const { models, faux } = makeFauxModels()
  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir: dir,
    cwd: dir,
    model: 'faux/faux-1',
    models,
    externalSkillRoots: [],
  })
  const hooks: RecordedHooks = { beforeTurns: [], settledTurns: [] }
  await kernel.plugins.register({
    id: 'test:continue-hook-spy',
    definePlugin: (ctx) => {
      ctx.hook.onBeforeTurn((payload) => {
        hooks.beforeTurns.push({
          conversationId: payload.conversation.id,
          inputs: structuredClone(payload.inputs),
        })
      })
      ctx.hook.onTurnSettled((payload) => {
        hooks.settledTurns.push({
          conversationId: payload.conversation.id,
          outcome: payload.outcome,
          inputs: structuredClone(payload.inputs),
          ...(payload.error !== undefined ? { error: payload.error } : {}),
        })
      })
    },
  })
  return { kernel, faux, hooks }
}

async function apiCall(
  kernel: KernelRuntime,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; code?: string; body: any }> {
  try {
    const response = await handleApi(
      new Request(`http://hub${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json' },
            }),
      }),
      kernel as never,
    )
    const parsed = (await response.json().catch(() => undefined)) as any
    return { status: response.status, code: parsed?.error?.code, body: parsed }
  } catch (error) {
    if (error instanceof HelmxError) {
      return {
        status: error.status,
        code: error.code,
        body: { error: { code: error.code, message: error.message, details: error.details } },
      }
    }
    throw error
  }
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type?: string; text?: string } => b !== null && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

async function waitForConversationStatus(
  kernel: KernelRuntime,
  id: number,
  expected: 'idle' | 'working' | 'done' | 'error',
): Promise<void> {
  await waitFor(() => kernel.conversations.getConversation(id).status === expected, 15_000)
}

describe('Conversation continue (in-place turn retry)', { timeout: 60_000 }, () => {
  let root = ''

  before(async () => {
    root = await makeTempDir('helmx-conv-continue-')
  }, { timeout: 60_000 })

  after(async () => {
    await cleanupDir(root)
  }, { timeout: 60_000 })

  it('continues from mid-turn tool result tail without rewinding or adding synthetic user messages', { timeout: 60_000 }, async () => {
    const dir = join(root, 'mid-turn-tool')
    const { kernel, faux } = await openRuntime(dir)
    try {
      writeFileSync(join(dir, 'probe.txt'), 'preserved-tool-content-42', 'utf8')
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall('read', { path: 'probe.txt' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('halfway broken output', {
          stopReason: 'error',
          errorMessage: 'simulated network disconnect',
        }),
      ])

      await kernel.conversations.submitInput(1, 'investigate probe.txt')
      await kernel.conversations.waitForIdle(1).catch(() => {})
      await waitForConversationStatus(kernel, 1, 'error')

      const failedSummary = kernel.conversations.getConversation(1)
      assert.equal(failedSummary.status, 'error')
      assert.ok(failedSummary.lastError?.includes('simulated network disconnect'))

      const seenRoles: string[] = []
      let sawToolResult = false
      let sawErroredPartial = false
      faux.setResponses([
        async (ctx) => {
          for (const msg of ctx.messages) {
            seenRoles.push(msg.role)
            const txt = extractMessageText(msg.content)
            if (msg.role === 'toolResult' && txt.includes('preserved-tool-content-42')) {
              sawToolResult = true
            }
            if (msg.role === 'assistant' && txt.includes('halfway broken output')) {
              sawErroredPartial = true
            }
          }
          return fauxAssistantMessage('continued final answer: preserved-tool-content-42')
        },
      ])

      const continued = await kernel.conversations.continueConversation(1)
      assert.ok(Number(continued.submissionId) > 0)
      await kernel.conversations.waitForIdle(1)
      await waitForConversationStatus(kernel, 1, 'done')

      const doneSummary = kernel.conversations.getConversation(1)
      assert.equal(doneSummary.status, 'done')
      assert.equal(doneSummary.lastError, undefined)

      assert.ok(sawToolResult, 'resumed model context must retain completed step-1 toolResult')
      assert.equal(sawErroredPartial, false, 'failed assistant attempt must remain excluded from model context')
      assert.equal(seenRoles.filter((r) => r === 'user').length, 1, 'must not insert a synthetic user prompt')
      assert.equal(seenRoles[seenRoles.length - 1], 'toolResult')

      const detail = await kernel.conversations.getConversationDetail(1, { limit: 50 })
      assert.equal(detail.entries.some((e) => e.kind === 'helmx.rewind'), false, 'continue must never write helmx.rewind')
      assert.equal(detail.entries.filter((e) => e.kind === 'helmx.input').length, 1)
      assert.equal(detail.entries.filter((e) => e.kind === 'pi.user').length, 0)
      assert.ok(detail.entries.some((e) => e.kind === 'pi.tool-result'))
      assert.equal(
        await kernel.conversations.getLastAssistantText(1),
        'continued final answer: preserved-tool-content-42',
      )
    } finally {
      await kernel.close()
    }
  })

  it('preserves original ConversationInput and origin across single/double failures and runtime restarts', { timeout: 60_000 }, async () => {
    const dirSingle = join(root, 'inputs-single-double')
    const { kernel, faux, hooks } = await openRuntime(dirSingle)
    try {
      // 1. Single failure -> continue -> done
      const convSingle = await kernel.conversations.createConversation({ title: 'Single Fail' })
      faux.setResponses([
        fauxAssistantMessage('err-1', { stopReason: 'error', errorMessage: 'disconnect 1' }),
      ])
      await kernel.conversations.submitInput(convSingle.id, 'original human task', {
        origin: 'human',
        meta: { trace: 'm1' },
      })
      await kernel.conversations.waitForIdle(convSingle.id).catch(() => {})
      await waitForConversationStatus(kernel, convSingle.id, 'error')

      assert.equal(hooks.settledTurns.filter((s) => s.conversationId === convSingle.id).length, 1)
      assert.equal(hooks.settledTurns.at(-1)!.outcome, 'failed')
      assert.equal(hooks.settledTurns.at(-1)!.inputs[0]?.text, 'original human task')

      faux.setResponses([fauxAssistantMessage('recovered once')])
      await kernel.conversations.continueConversation(convSingle.id)
      await kernel.conversations.waitForIdle(convSingle.id)
      await waitForConversationStatus(kernel, convSingle.id, 'done')

      const singleBefore = hooks.beforeTurns.filter((b) => b.conversationId === convSingle.id)
      const singleSettled = hooks.settledTurns.filter((s) => s.conversationId === convSingle.id)
      assert.equal(singleBefore.length, 2)
      assert.equal(singleSettled.length, 2)
      assert.equal(singleBefore[1]!.inputs[0]?.text, 'original human task')
      assert.equal(singleBefore[1]!.inputs[0]?.origin, 'human')
      assert.deepEqual(singleBefore[1]!.inputs[0]?.meta, { trace: 'm1' })
      assert.equal(singleSettled[1]!.outcome, 'completed')
      assert.equal(singleSettled[1]!.inputs[0]?.text, 'original human task')
      assert.equal(singleSettled[1]!.inputs[0]?.origin, 'human')
      assert.deepEqual(singleSettled[1]!.inputs[0]?.meta, { trace: 'm1' })

      // 2. Consecutive double failure: fail -> continue -> fail -> continue -> done
      const convDouble = await kernel.conversations.createConversation({ title: 'Double Fail' })
      faux.setResponses([
        fauxAssistantMessage('err-d1', { stopReason: 'error', errorMessage: 'disconnect d1' }),
      ])
      await kernel.conversations.submitInput(convDouble.id, 'double fail task', {
        origin: 'human',
        meta: { trace: 'd2' },
      })
      await kernel.conversations.waitForIdle(convDouble.id).catch(() => {})
      await waitForConversationStatus(kernel, convDouble.id, 'error')

      faux.setResponses([
        fauxAssistantMessage('err-d2', { stopReason: 'error', errorMessage: 'disconnect d2' }),
      ])
      await kernel.conversations.continueConversation(convDouble.id)
      await kernel.conversations.waitForIdle(convDouble.id).catch(() => {})
      await waitFor(() => kernel.conversations.getConversation(convDouble.id).lastError?.includes('disconnect d2') === true)

      faux.setResponses([fauxAssistantMessage('recovered after double failure')])
      await kernel.conversations.continueConversation(convDouble.id)
      await kernel.conversations.waitForIdle(convDouble.id)
      await waitForConversationStatus(kernel, convDouble.id, 'done')

      const doubleBefore = hooks.beforeTurns.filter((b) => b.conversationId === convDouble.id)
      const doubleSettled = hooks.settledTurns.filter((s) => s.conversationId === convDouble.id)
      assert.equal(doubleBefore.length, 3)
      assert.equal(doubleSettled.length, 3)
      assert.equal(doubleBefore[2]!.inputs[0]?.text, 'double fail task')
      assert.deepEqual(doubleBefore[2]!.inputs[0]?.meta, { trace: 'd2' })
      assert.equal(doubleSettled[2]!.outcome, 'completed')
      assert.equal(doubleSettled[2]!.inputs[0]?.text, 'double fail task')
      assert.equal(doubleSettled[2]!.inputs[0]?.origin, 'human')
      assert.deepEqual(doubleSettled[2]!.inputs[0]?.meta, { trace: 'd2' })
    } finally {
      await kernel.close()
    }

    // 3. Restart durability: fail -> close KernelRuntime -> reopen -> continue -> done
    const dirRestart = join(root, 'inputs-restart')
    {
      const { kernel: k1, faux: f1 } = await openRuntime(dirRestart)
      try {
        f1.setResponses([
          fauxAssistantMessage('err-before-restart', {
            stopReason: 'error',
            errorMessage: 'upstream down before restart',
          }),
        ])
        await k1.conversations.submitInput(1, 'survive restart task', {
          origin: 'human',
          meta: { persist: true },
        })
        await k1.conversations.waitForIdle(1).catch(() => {})
        await waitForConversationStatus(k1, 1, 'error')
      } finally {
        await k1.close()
      }
    }

    const { kernel: k2, faux: f2, hooks: hooks2 } = await openRuntime(dirRestart)
    try {
      assert.equal(k2.conversations.getConversation(1).status, 'error')
      f2.setResponses([fauxAssistantMessage('recovered after restart')])
      await k2.conversations.continueConversation(1)
      await k2.conversations.waitForIdle(1)
      await waitForConversationStatus(k2, 1, 'done')

      assert.equal(k2.conversations.getConversation(1).lastError, undefined)
      assert.equal(hooks2.beforeTurns.length, 1)
      assert.equal(hooks2.beforeTurns[0]!.inputs[0]?.text, 'survive restart task')
      assert.equal(hooks2.beforeTurns[0]!.inputs[0]?.origin, 'human')
      assert.deepEqual(hooks2.beforeTurns[0]!.inputs[0]?.meta, { persist: true })
      assert.equal(hooks2.settledTurns.length, 1)
      assert.equal(hooks2.settledTurns[0]!.outcome, 'completed')
      assert.equal(hooks2.settledTurns[0]!.inputs[0]?.text, 'survive restart task')
      assert.deepEqual(hooks2.settledTurns[0]!.inputs[0]?.meta, { persist: true })
    } finally {
      await k2.close()
    }
  })

  it('continues cleanly after pi.compaction even when context.head is the newest entry', { timeout: 60_000 }, async () => {
    const dir = join(root, 'post-compaction')
    const { kernel, faux } = await openRuntime(dir)
    try {
      const bigText = '大规模上下文历史素材。'.repeat(5_000)
      faux.setResponses([
        fauxAssistantMessage('seed 1'),
        fauxAssistantMessage('seed 2'),
        fauxAssistantMessage('seed 3'),
        fauxAssistantMessage('compacted summary payload'),
      ])
      for (const marker of ['r1', 'r2', 'r3']) {
        await kernel.conversations.submitInput(1, `${marker}: ${bigText}`)
        await kernel.conversations.waitForIdle(1)
      }
      await waitFor(() => (kernel.conversations.getConversation(1).contextUsage?.tokens ?? 0) > 30_000, 20_000)

      await kernel.conversations.compactConversation(1)
      await kernel.conversations.waitForIdle(1)
      await waitFor(() => kernel.conversations.getConversation(1).contextUsage?.compacting === undefined, 15_000)

      const compactedDetail = await kernel.conversations.getConversationDetail(1, { limit: 100 })
      assert.ok(compactedDetail.entries.some((e) => e.kind === 'pi.compaction'))

      faux.setResponses([
        fauxAssistantMessage('post-compact fail', { stopReason: 'error', errorMessage: 'post-compaction reset' }),
      ])
      await kernel.conversations.submitInput(1, 'after compaction question')
      await kernel.conversations.waitForIdle(1).catch(() => {})
      await waitForConversationStatus(kernel, 1, 'error')

      faux.setResponses([fauxAssistantMessage('resumed cleanly after compaction')])
      await kernel.conversations.continueConversation(1)
      await kernel.conversations.waitForIdle(1)
      await waitForConversationStatus(kernel, 1, 'done')
      assert.equal(await kernel.conversations.getLastAssistantText(1), 'resumed cleanly after compaction')
    } finally {
      await kernel.close()
    }
  })

  it('enforces rejection boundaries with zero state corruption (nothing_to_continue, busy, compacting, ask_pending, model_disabled)', { timeout: 60_000 }, async () => {
    const dir = join(root, 'rejections')
    const { kernel, faux } = await openRuntime(dir)
    let releaseBusyTurn = () => {}
    let releaseCompaction = () => {}
    try {
      // 1. Empty idle conversation -> 409 nothing_to_continue
      const emptyBefore = kernel.conversations.getConversation(1)
      await assert.rejects(
        () => kernel.conversations.continueConversation(1),
        (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'nothing_to_continue',
      )
      assert.equal(kernel.conversations.getConversation(1).status, 'idle')
      assert.equal(kernel.conversations.getConversation(1).stateChangeSeq, emptyBefore.stateChangeSeq)

      // 2. Already answered done conversation -> 409 nothing_to_continue
      faux.setResponses([fauxAssistantMessage('complete reply')])
      await kernel.conversations.submitInput(1, 'completed question')
      await kernel.conversations.waitForIdle(1)
      await waitForConversationStatus(kernel, 1, 'done')
      const doneSeqBefore = kernel.conversations.getConversation(1).stateChangeSeq
      await assert.rejects(
        () => kernel.conversations.continueConversation(1),
        (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'nothing_to_continue',
      )
      assert.equal(kernel.conversations.getConversation(1).status, 'done')
      assert.equal(kernel.conversations.getConversation(1).stateChangeSeq, doneSeqBefore)

      // 3. Active working conversation -> 409 conversation_busy
      const busyConv = await kernel.conversations.createConversation({ title: 'Busy Conv' })
      let busyEntered!: () => void
      const busyEnteredP = new Promise<void>((resolve) => { busyEntered = resolve })
      const busyGate = new Promise<void>((resolve) => { releaseBusyTurn = resolve })
      faux.setResponses([
        async () => {
          busyEntered()
          await busyGate
          return fauxAssistantMessage('busy turn completed')
        },
      ])
      await kernel.conversations.submitInput(busyConv.id, 'hold active turn')
      await busyEnteredP
      await waitForConversationStatus(kernel, busyConv.id, 'working')
      await assert.rejects(
        () => kernel.conversations.continueConversation(busyConv.id),
        (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'conversation_busy',
      )
      releaseBusyTurn()
      await kernel.conversations.waitForIdle(busyConv.id)

      // 4. Active compaction while idle -> 409 conversation_busy
      const compactConv = await kernel.conversations.createConversation({ title: 'Compacting Conv' })
      const bigText = '大规模上下文压缩阻塞素材。'.repeat(5_000)
      faux.setResponses([
        fauxAssistantMessage('c1'),
        fauxAssistantMessage('c2'),
        fauxAssistantMessage('c3'),
      ])
      for (const m of ['c1', 'c2', 'c3']) {
        await kernel.conversations.submitInput(compactConv.id, `${m}: ${bigText}`)
        await kernel.conversations.waitForIdle(compactConv.id)
      }
      await waitFor(() => (kernel.conversations.getConversation(compactConv.id).contextUsage?.tokens ?? 0) > 30_000, 20_000)

      let compactEntered!: () => void
      const compactEnteredP = new Promise<void>((resolve) => { compactEntered = resolve })
      const compactGate = new Promise<void>((resolve) => { releaseCompaction = resolve })
      faux.setResponses([
        async () => {
          compactEntered()
          await compactGate
          return fauxAssistantMessage('compact summary done')
        },
      ])
      await kernel.conversations.compactConversation(compactConv.id)
      await compactEnteredP
      await waitFor(() => kernel.conversations.getConversation(compactConv.id).contextUsage?.compacting === true, 15_000)
      await assert.rejects(
        () => kernel.conversations.continueConversation(compactConv.id),
        (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'conversation_busy',
      )
      releaseCompaction()
      await kernel.conversations.waitForIdle(compactConv.id)

      // 5. Pending AskDoc -> 409 ask_pending
      const askConv = await kernel.conversations.createConversation({ title: 'Ask Conv' })
      faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall(ASK_USER_TOOL_NAME, { questions: [{ id: 'confirm', question: 'Continue?', type: 'confirm' }] })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('after ask'),
      ])
      await kernel.conversations.submitInput(askConv.id, 'trigger ask')
      await waitFor(() => kernel.asks.listAsks('pending').some((a) => a.conversationId === askConv.id))
      const pendingAsk = kernel.asks.listAsks('pending').find((a) => a.conversationId === askConv.id)!
      await assert.rejects(
        () => kernel.conversations.continueConversation(askConv.id),
        (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'ask_pending',
      )
      assert.equal(kernel.asks.getAsk(pendingAsk.id)?.status, 'pending')
      await kernel.asks.answerAsk(pendingAsk.id, { confirm: 'true' })
      await kernel.conversations.waitForIdle(askConv.id)

      // 6. Disabled model -> 409 model_disabled before commit, then succeeds once re-enabled
      const modelConv = await kernel.conversations.createConversation({ title: 'Disabled Model' })
      faux.setResponses([
        fauxAssistantMessage('err', { stopReason: 'error', errorMessage: 'network drop' }),
      ])
      await kernel.conversations.submitInput(modelConv.id, 'before model disable')
      await kernel.conversations.waitForIdle(modelConv.id).catch(() => {})
      await waitForConversationStatus(kernel, modelConv.id, 'error')

      await kernel.models.setDisabledModels('faux', ['faux-1'])
      await assert.rejects(
        () => kernel.conversations.continueConversation(modelConv.id),
        (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'model_disabled',
      )
      assert.equal(kernel.conversations.getConversation(modelConv.id).status, 'error')

      await kernel.models.setDisabledModels('faux', [])
      faux.setResponses([fauxAssistantMessage('re-enabled continue reply')])
      await kernel.conversations.continueConversation(modelConv.id)
      await kernel.conversations.waitForIdle(modelConv.id)
      assert.equal(await kernel.conversations.getLastAssistantText(modelConv.id), 're-enabled continue reply')
    } finally {
      releaseBusyTurn()
      releaseCompaction()
      await kernel.close()
    }
  })

  it('exposes HTTP POST /api/conversations/:id/continue with strict wait query validation', { timeout: 60_000 }, async () => {
    const dir = join(root, 'http-contract')
    const { kernel, faux } = await openRuntime(dir)
    try {
      // 202 async continue
      faux.setResponses([
        fauxAssistantMessage('err-1', { stopReason: 'error', errorMessage: 'http fail 1' }),
      ])
      await kernel.conversations.submitInput(1, 'http continue 202')
      await kernel.conversations.waitForIdle(1).catch(() => {})
      await waitForConversationStatus(kernel, 1, 'error')

      faux.setResponses([fauxAssistantMessage('http async answer')])
      const res202 = await apiCall(kernel, 'POST', '/api/conversations/1/continue')
      assert.equal(res202.status, 202)
      assert.ok(typeof res202.body.submissionId === 'string' && Number(res202.body.submissionId) > 0)
      await kernel.conversations.waitForIdle(1)
      await waitForConversationStatus(kernel, 1, 'done')
      assert.equal(await kernel.conversations.getLastAssistantText(1), 'http async answer')

      // wait=0 -> 400 validation_error
      const badWait = await apiCall(kernel, 'POST', '/api/conversations/1/continue?wait=0')
      assert.equal(badWait.status, 400)
      assert.equal(badWait.code, 'validation_error')

      // 200 synchronous wait=1
      const conv2 = await kernel.conversations.createConversation({ title: 'HTTP Wait' })
      faux.setResponses([
        fauxAssistantMessage('err-2', { stopReason: 'error', errorMessage: 'http fail 2' }),
      ])
      await kernel.conversations.submitInput(conv2.id, 'http continue wait=1')
      await kernel.conversations.waitForIdle(conv2.id).catch(() => {})
      await waitForConversationStatus(kernel, conv2.id, 'error')

      faux.setResponses([fauxAssistantMessage('http waited answer')])
      const res200 = await apiCall(kernel, 'POST', `/api/conversations/${conv2.id}/continue?wait=1`)
      assert.equal(res200.status, 200)
      assert.equal(res200.body.conversationId, conv2.id)
      assert.equal(res200.body.text, 'http waited answer')
      assert.equal(res200.body.entry?.kind, 'pi.assistant')
    } finally {
      await kernel.close()
    }
  })
})
