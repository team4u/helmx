/**
 * Unit & component tests for ACP In-Run Steer Relay (standard ACP v1 `session/cancel` + warm slot continuation).
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createMemoryDoc } from '@helmx/test-kit'
import { describe, onTestFinished, test, vi } from 'vitest'
import type { Message, SimpleStreamOptions, UserMessage } from '@earendil-works/pi-ai'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  type AskResult,
  type ConsumedTurnSteer,
  type ExternalAgentContextCapability,
  type ExternalAgentContextContribution,
  type ExternalTurnToolStep,
  type PluginDefinition,
  type QueuedTurnSteer,
  type TurnRequestContext,
} from '@helmx/protocol'
import {
  ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES,
  buildAcpPromptBlocksFromUsers,
  buildSteeredTurnContextPrefix,
} from '../src/acp/cursor.js'
import { AcpProcessPool } from '../src/acp/pool.js'
import type { AcpAgentConfig, AcpModelOption, AcpStatusDoc } from '../src/acp/contracts.js'
import { assertRejectsCode, deferred, createTempDir, waitFor } from './helpers/plugin-test-env.js'
import {
  FAKE_ACP_CLI_PATH,
  assistantTextOf,
  createAcpHostHarness,
  type AcpHostHarnessOptions,
  createRealPipeProcessFactory,
  readAcpTrace,
} from './helpers/acp-test-harness.js'

function createSteerQueueSim(startEntryId = 200) {
  let nextSubId = 1
  let nextEntryId = startEntryId
  const queued: QueuedTurnSteer[] = []
  const consumedAll: ConsumedTurnSteer[] = []
  const listeners = new Set<() => void>()

  const enqueue = (text: string, origin: QueuedTurnSteer['origin'] = 'human'): QueuedTurnSteer => {
    const item: QueuedTurnSteer = { submissionId: nextSubId++, content: text, text, origin, createdAt: Date.now() }
    queued.push(item)
    for (const fn of [...listeners]) fn()
    return item
  }
  const withdraw = (submissionId: number): boolean => {
    const idx = queued.findIndex((q) => q.submissionId === submissionId)
    if (idx === -1) return false
    queued.splice(idx, 1)
    return true
  }
  const hooks: Pick<TurnRequestContext, 'onSteerAvailable' | 'peekQueuedSteers' | 'consumeQueuedSteers'> = {
    onSteerAvailable: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    peekQueuedSteers: () => [...queued],
    consumeQueuedSteers: async (ids) => {
      const idSet = ids ? new Set(ids) : undefined
      const taken: ConsumedTurnSteer[] = []
      const remaining: QueuedTurnSteer[] = []
      for (const item of queued) {
        if (!idSet || idSet.has(item.submissionId)) {
          const consumed: ConsumedTurnSteer = { ...item, entryId: nextEntryId++, timestamp: Date.now() }
          taken.push(consumed)
          consumedAll.push(consumed)
        } else remaining.push(item)
      }
      queued.splice(0, queued.length, ...remaining)
      return taken
    },
  }
  return { enqueue, withdraw, hooks, consumedAll, getQueued: () => [...queued] }
}

const waitEvent = (stateFile: string, event: string) =>
  waitFor(() => readAcpTrace(stateFile).some((e) => e['event'] === event))

const countEvent = (evs: Array<Record<string, unknown>>, event: string) =>
  evs.filter((e) => e['event'] === event).length

describe('ACP cursor steered turn context (<steered_turn_context>)', () => {
  test('formats request, tools, and partial assistant tail with secret redaction and <= 3 KiB ceiling', () => {
    const redact = (s: string) => s.replace(/TOP_SECRET_TOKEN_999/g, '[REDACTED]')
    const toolSteps: ExternalTurnToolStep[] = [
      { callId: 'tc_1', toolName: 'read', input: { path: 'src/auth.ts' }, status: 'done' },
      { callId: 'tc_2', toolName: 'bash', input: { command: 'pnpm test --token TOP_SECRET_TOKEN_999' }, status: 'error', isError: true },
    ]
    const prefix = buildSteeredTurnContextPrefix({
      interruptedUsers: [{ role: 'user', content: 'Refactor auth module with secret=TOP_SECRET_TOKEN_999 and check tests', timestamp: 1000 }],
      partialAssistantText: 'First half output... leak=TOP_SECRET_TOKEN_999 TAIL_MARKER_END',
      toolSteps,
      redact,
    })

    assert.ok(prefix !== undefined && prefix.startsWith('<steered_turn_context>\n') && prefix.endsWith('\n</steered_turn_context>'))
    for (const s of ['Original request:', 'read(src/auth.ts) [done]', 'bash(pnpm test --token [REDACTED]) [cancelled/error]', 'TAIL_MARKER_END']) {
      assert.ok(prefix.includes(s), `missing ${s}`)
    }
    assert.equal(prefix.includes('TOP_SECRET_TOKEN_999'), false)
    assert.ok(Buffer.byteLength(prefix, 'utf8') <= ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES)

    // Oversized multi-byte CJK + emoji obeys 3 KiB ceiling and keeps tail
    const huge = buildSteeredTurnContextPrefix({
      interruptedUsers: [{ role: 'user', content: '重构模块🚀'.repeat(2000), timestamp: 1000 }],
      partialAssistantText: '中间输出内容'.repeat(2000) + 'FINAL_TAIL_ANCHOR',
      toolSteps: Array.from({ length: 20 }, (_, i) => ({
        callId: `tc_${i}`, toolName: 'edit', input: { path: `src/file_${i}_长路径.ts` }, status: i % 2 === 0 ? 'done' as const : 'error' as const,
      })),
    })!
    assert.ok(Buffer.byteLength(huge, 'utf8') <= ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES)
    assert.ok(huge.includes('FINAL_TAIL_ANCHOR'))
    assert.equal(buildSteeredTurnContextPrefix({ interruptedUsers: [] }), undefined)

    const blocks = buildAcpPromptBlocksFromUsers([{ role: 'user', content: 'pivot to sqlite instead', timestamp: 2000 }], {
      supportsImages: true, steeredTurnContext: prefix, turnConstraint: '<read_only_mode>RO</read_only_mode>', redact,
    })
    assert.equal(blocks.length, 2)
    assert.ok(String(blocks[0]!['text']).includes('<steered_turn_context>') && String(blocks[0]!['text']).includes('<read_only_mode>'))
    assert.equal(blocks[1]!['text'], 'pivot to sqlite instead')
  })
})

describe('AcpProcessPool.runSessionPrompt steerCancelSignal', () => {
  async function makePool(mode?: string, cancelDrainMs = 300, waitOnCancel = false) {
    const tmp = createTempDir({ onTestFinished }, 'acp-pool-steer-')
    const stateFile = join(tmp, 'state.json')
    const pipes = createRealPipeProcessFactory()
    const agent: AcpAgentConfig = {
      id: 'fake-steer', name: 'Fake Steer', enabled: true, defaultNodeId: 'local',
      command: process.execPath, args: [FAKE_ACP_CLI_PATH],
      env: mode ? { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_STEER_GATE_MODE: mode,
        ...(waitOnCancel ? { FAKE_ACP_CANCEL_RELEASE_FILE: join(tmp, 'cancel-release.txt') } : {}) } : {},
      secretEnvKeys: [], approvalMode: 'auto', maxConcurrentSessions: 2, idleTimeoutSec: 300,
      selectedModels: [{ id: 'fake-model-1', displayName: 'Fake Model 1' }],
    }
    const pool = new AcpProcessPool({
      ctx: {
        dataDir: tmp,
        host: { redact: (s: string) => s, openPipeProcess: pipes.openPipeProcess, secrets: { get: async () => undefined, addRedaction: () => () => {} } },
      } as never,
      getAgents: () => [agent],
      getAgent: (id) => (id === agent.id ? agent : undefined),
      statusDoc: createMemoryDoc<AcpStatusDoc>({ byAgent: {} }) as never,
      cancelDrainMs,
    })
    onTestFinished(async () => { await pool.stop(); await pipes.cleanupAll() })
    await pool.start()
    const openSlot = (convId: number) => pool.openSlot({
      agent, conversationId: convId, assertRun: () => {},
      nodeId: 'local', cwd: tmp, modelOption: agent.selectedModels[0]!,
    })
    return { stateFile, pool, agent, openSlot }
  }

  test.each([
    { mode: 'fast', id: 1, text: 'initial slow task', cancelDrainMs: 1000, survives: true },
    { mode: 'hang', id: 2, text: 'hung task', cancelDrainMs: 150, survives: false },
  ])('session/cancel ($mode) leaves slotSurvived=$survives', async ({ mode, id, text, cancelDrainMs, survives }) => {
    const { pool, agent, openSlot, stateFile } = await makePool(mode, cancelDrainMs)
    const slot = await openSlot(id)
    const turn = { slot, agent }
    const steerCancel = new AbortController()
    const run = pool.runSessionPrompt({ ...turn, promptBlocks: [{ type: 'text', text }], steerCancelSignal: steerCancel.signal })
    await waitEvent(stateFile, 'session/prompt')
    steerCancel.abort()

    const res = await run
    assert.equal(res.cancelledForSteer, true)
    assert.equal(res.slotSurvived, survives)
    assert.equal(slot.transport.isClosed, !survives)
    if (!survives) return assert.equal(pool.getConversationSlot(id), undefined)
    assert.ok(res.text.includes('PRE_STEER_PARTIAL_1'))
    assert.equal(slot.status, 'running')
    const next = await pool.runSessionPrompt({ ...turn, promptBlocks: [{ type: 'text', text: 'steered follow-on instruction' }] })
    assert.equal(next.cancelledForSteer, undefined)
    assert.ok(next.text.includes('turn=2') && next.text.includes('steered follow-on instruction'))
  })

  test('pre-dispatch steer keeps the slot ahead of a queued opener until the provider releases it', async () => {
    const { pool, agent, openSlot } = await makePool()
    agent.maxConcurrentSessions = 1
    const slot = await openSlot(1)
    const waiting = openSlot(2)
    const result = await pool.runSessionPrompt({
      slot, agent, promptBlocks: [], steerCancelSignal: AbortSignal.abort(),
      onPromptDispatched: () => assert.fail('pre-cancelled steer must not dispatch'),
    })
    assert.equal(result.slotSurvived, true)
    assert.ok(pool.getConversationSlot(1) === slot)
    assert.equal(slot.status, 'running')
    pool.markSlotIdle(slot)
    const next = await waiting
    assert.equal(slot.transport.isClosed, true)
    assert.ok(pool.getConversationSlot(2) === next)
    assert.deepEqual(pool.counts(), { active: 1, idle: 0 })
  })

  test('a pre-aborted turn never dispatches an ACP prompt', async () => {
    const { pool, agent, openSlot } = await makePool()
    const slot = await openSlot(3)
    let dispatched = false
    await assertRejectsCode(() => pool.runSessionPrompt({
      slot, agent, promptBlocks: [{ type: 'text', text: 'Do not send' }],
      signal: AbortSignal.abort(), onPromptDispatched: () => { dispatched = true },
    }), 'aborted')
    assert.equal(dispatched, false)
    assert.equal(slot.transport.isClosed, true)
    assert.equal(pool.getConversationSlot(3), undefined)
  })

  test('retiring a stale slot leaves the replacement registered for the same conversation', async () => {
    const { pool, openSlot } = await makePool()
    const old = await openSlot(3)
    pool.destroySlot(old)
    const replacement = await openSlot(3)
    pool.destroySlot(old)
    assert.ok(pool.getConversationSlot(3) === replacement)
    assert.equal(replacement.transport.isClosed, false)
  })

  test('external hard signal abort wins over an in-progress steer cancel drain and throws aborted', async () => {
    const { pool, agent, openSlot, stateFile } = await makePool('fast', 250, true)
    const slot = await openSlot(3)

    const externalAbort = new AbortController()
    const steerCancel = new AbortController()
    const run = pool.runSessionPrompt({
      slot, agent, promptBlocks: [{ type: 'text', text: 'abort during steer drain' }],
      signal: externalAbort.signal, steerCancelSignal: steerCancel.signal,
    })
    await waitEvent(stateFile, 'session/prompt')
    steerCancel.abort()
    await waitEvent(stateFile, 'session/cancel')
    externalAbort.abort()

    await assertRejectsCode(() => run, 'aborted')
    assert.equal(slot.transport.isClosed, true)
  })
})

describe('builtin:acp provider in-run steer relay loop', () => {
  const THINK_MODELS: AcpModelOption[] = [
    { id: 'fake-model-1', displayName: 'Fake Model 1', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'] },
  ]

  async function setupHarness({ cancelDrainMs = 500, ...options }: AcpHostHarnessOptions & { cancelDrainMs?: number } = {}) {
    const h = await createAcpHostHarness({
      ...options, t: { onTestFinished }, prefix: 'acp-provider-steer-', pluginOpts: { cancelDrainMs }, reconcile: false,
    })
    async function startSteeredTurn(
      agentId: string, entryId: number, content: string, env: Record<string, string> = {},
      options: { reasoning?: SimpleStreamOptions['reasoning']; syncConversationModel?: boolean; timestamp?: number; ask?: boolean } = {},
    ) {
      const stateFile = join(h.tmp, `${agentId}.json`)
      await h.saveAgent({
        id: agentId, name: `Agent ${agentId}`, maxConcurrentSessions: 2,
        selectedModels: options.reasoning ? THINK_MODELS : [{ id: 'fake-model-1', displayName: 'Fake Model 1' }],
        approvalMode: options.ask ? 'ask' : 'auto',
        env: { FAKE_ACP_STATE_FILE: stateFile, ...(options.ask ? {} : { FAKE_ACP_STEER_GATE_MODE: 'fast' }), ...env },
      })
      const steerSim = createSteerQueueSim(entryId)
      const initial: UserMessage = { role: 'user', content, timestamp: options.timestamp ?? 1000 }
      const turn = h.startProviderStream({
        agentId, messages: [initial], steerHooks: steerSim.hooks,
        reasoning: options.reasoning, syncConversationModel: options.syncConversationModel !== false,
      })
      await waitEvent(stateFile, 'session/prompt')
      return { ...turn, stateFile, steerSim, initial }
    }
    return { ...h, startSteeredTurn }
  }

  test('abort between steer cancellation and provider continuation releases queued capacity', async () => {
    const h = await setupHarness()
    const agentId = 'abort-relay'
    const trace = join(h.tmp, 'relay.json')
    await h.saveAgent({ id: agentId, maxConcurrentSessions: 1, selectedModels: THINK_MODELS,
      env: { FAKE_ACP_STATE_FILE: trace, FAKE_ACP_STEER_GATE_MODE: 'fast' } })
    const controller = new AbortController()
    const steer = createSteerQueueSim()
    const original = AcpProcessPool.prototype.runSessionPrompt
    const prompt = vi.spyOn(AcpProcessPool.prototype, 'runSessionPrompt').mockImplementationOnce(async function (this: AcpProcessPool, opts) {
      const result = await original.call(this, opts)
      if (result.cancelledForSteer) controller.abort()
      return result
    })
    const openings = vi.spyOn(AcpProcessPool.prototype, 'openSlot')
    onTestFinished(() => { prompt.mockRestore(); openings.mockRestore() })
    const first = h.runProviderTurn({ agentId, controller, prompt: 'first', steerHooks: steer.hooks })
    await waitEvent(trace, 'session/prompt')
    const second = h.startProviderStream({ conversationId: 2, agentId, messages: [{ role: 'user', content: 'next', timestamp: 1 }] })
    try {
      await waitFor(() => openings.mock.calls.length === 2)
      steer.enqueue('pivot')
      assert.equal((await first).stopReason, 'aborted')
      await waitFor(() => countEvent(readAcpTrace(trace), 'session/prompt') === 2)
    } finally {
      second.controller.abort()
      await second.stream.result()
    }
  })

  test('mid-turn steer keeps warm slot, anchors live+archived steeredInputs, preserves cumulative tools, and next turn hits incremental_warm', async () => {
    const h = await setupHarness()
    const { stateFile, steerSim, stream, initial: initialUser } = await h.startSteeredTurn('warm', 301, 'original task alpha')
    await waitFor(() => h.getRuntime()?.activeTurn?.status === 'running' && (h.getRuntime()?.activeTurn?.toolSteps.length ?? 0) >= 1)
    steerSim.enqueue('pivot to beta right now')

    const liveAnchors: Array<{ entryId: number; afterContentIndex: number }> = []
    const events: string[] = []
    for await (const ev of stream) {
      events.push(ev.type)
      const s = h.getRuntime()?.activeTurn?.steeredInputs
      if (s && s.length > 0 && liveAnchors.length === 0) liveAnchors.push(...s)
    }
    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')
    const fullText = assistantTextOf(finalMsg)
    assert.ok(fullText.includes('PRE_STEER_PARTIAL_1') && fullText.includes('pivot to beta right now'))
    assert.ok(events.includes('done') && !events.includes('error'))

    assert.equal(liveAnchors.length, 1)
    assert.equal(liveAnchors[0]!.entryId, 301)
    assert.ok(liveAnchors[0]!.afterContentIndex > 0)

    const archived = h.getTurns()!.turns[0]!
    assert.deepEqual(archived.steeredInputs, [{ entryId: 301, afterContentIndex: liveAnchors[0]!.afterContentIndex }])
    assert.equal(archived.toolSteps.length, 2)
    assert.equal(archived.toolSteps[0]!.status, 'error')
    assert.equal(archived.toolSteps[1]!.status, 'done')
    assert.notEqual(archived.toolSteps[0]!.callId, archived.toolSteps[1]!.callId)
    assert.ok((archived.toolSteps[0]!.afterContentIndex ?? 0) <= liveAnchors[0]!.afterContentIndex)
    assert.ok((archived.toolSteps[1]!.afterContentIndex ?? 0) >= liveAnchors[0]!.afterContentIndex)

    const evs1 = readAcpTrace(stateFile)
    assert.equal(countEvent(evs1, 'session/new'), 1)
    assert.equal(countEvent(evs1, 'session/cancel'), 1)
    const prompts1 = evs1.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts1.length, 2)
    assert.equal(prompts1[0]!['sessionId'], prompts1[1]!['sessionId'])
    for (const s of ['<steered_turn_context>', 'original task alpha', 'PRE_STEER_PARTIAL_1', 'pivot to beta right now']) {
      assert.ok(String(prompts1[1]!['promptText']).includes(s))
    }

    const binding = h.getBinding()!
    assert.equal(binding.inFlight, false)
    assert.equal(binding.syncedNonSystemCount, 3)

    const steeredUser: UserMessage = { role: 'user', content: 'pivot to beta right now', timestamp: steerSim.consumedAll[0]!.timestamp }
    const turn2Msg = await h.startProviderStream({ agentId: 'warm', syncConversationModel: true, messages: [initialUser, steeredUser, finalMsg, { role: 'user', content: 'third normal turn', timestamp: 5000 }] }).stream.result()
    assert.equal(turn2Msg.stopReason, 'stop')

    const evs2 = readAcpTrace(stateFile)
    assert.equal(countEvent(evs2, 'session/new'), 1)
    const prompts2 = evs2.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts2.length, 3)
    assert.equal(prompts2[2]!['sessionId'], prompts2[0]!['sessionId'])
    assert.equal(prompts2[2]!['promptText'], 'third normal turn')
  })

  test.each([
    { agentId: 'batch', entryId: 401, text: 'initial batch task', steer: 'steer one' },
    { agentId: 'withdraw', entryId: 501, text: 'task before withdraw', steer: 'actually never mind' },
  ])('$agentId during cancel drain consumes only outstanding steers', async ({ agentId, entryId, text, steer }) => {
    const h = await setupHarness({ cancelDrainMs: 3_000 })
    const release = join(h.tmp, 'cancel-release.txt')
    const { stream, stateFile, steerSim } = await h.startSteeredTurn(agentId, entryId, text, { FAKE_ACP_CANCEL_RELEASE_FILE: release })
    const queued = steerSim.enqueue(steer)
    await waitEvent(stateFile, 'session/cancel')
    if (agentId === 'batch') steerSim.enqueue('steer two')
    else assert.equal(steerSim.withdraw(queued.submissionId), true)
    writeFileSync(release, 'RELEASE', 'utf8')

    const result = await stream.result()
    assert.equal(result.stopReason, 'stop')
    const events = readAcpTrace(stateFile)
    assert.equal(countEvent(events, 'session/cancel'), 1)
    const prompts = events.filter((e) => e['event'] === 'session/prompt')
    const inputs = h.getTurns()!.turns[0]!.steeredInputs
    if (agentId === 'batch') {
      assert.equal(prompts.length, 2)
      for (const expected of [steer, 'steer two']) assert.ok(String(prompts[1]!['promptText']).includes(expected))
      assert.deepEqual(inputs?.map((x) => x.entryId), [401, 402])
      assert.equal(inputs![0]!.afterContentIndex, inputs![1]!.afterContentIndex)
    } else {
      assert.ok(assistantTextOf(result).includes('PRE_STEER_PARTIAL_1') && !assistantTextOf(result).includes(steer))
      assert.equal(steerSim.consumedAll.length, 0)
      assert.equal(prompts.length, 1)
      assert.equal(inputs, undefined)
      assert.equal(h.getRuntime()?.processState, 'warm')
    }
  })

  test('hung session/cancel falls back to fresh slot + 32 KiB handoff; explicit external abort settles aborted', async () => {
    // 1) Hung cancel fallback
    const h1 = await setupHarness({ cancelDrainMs: 180 })
    const replacementGate = join(h1.tmp, 'replacement-open.flag')
    const { stream: st1, stateFile: f1, steerSim: s1 } = await h1.startSteeredTurn('hung', 601, 'hung original task', {
      FAKE_ACP_STEER_GATE_MODE: 'hang', FAKE_ACP_HANG_ONCE_FILE: join(h1.tmp, 'hang.flag'),
      FAKE_ACP_USAGE_NEW_USED: '80', FAKE_ACP_USAGE_WINDOW: '100', FAKE_ACP_REPLACEMENT_OPEN_GATE_FILE: replacementGate,
    })
    assert.equal(h1.getRuntime()?.contextUsed, 80)
    assert.equal(h1.getRuntime()?.contextSize, 100)
    s1.enqueue('recover on fresh slot')

    await waitFor(() => h1.getRuntime()?.activeTurn?.contextUsed === 4)
    const opening = h1.getRuntime()!
    assert.deepEqual([opening.contextUsed, opening.contextSize, opening.activeTurn?.contextSize], [4, undefined, undefined])
    assert.equal(countEvent(readAcpTrace(f1), 'session/prompt'), 1)
    writeFileSync(replacementGate, '')

    const msg1 = await st1.result()
    assert.equal(msg1.stopReason, 'stop')
    assert.ok(assistantTextOf(msg1).includes('PRE_STEER_PARTIAL_1') && assistantTextOf(msg1).includes('recover on fresh slot'))
    const evs1 = readAcpTrace(f1)
    const news = evs1.filter((e) => e['event'] === 'session/new')
    const prompts = evs1.filter((e) => e['event'] === 'session/prompt')
    assert.equal(news.length, 2)
    assert.notEqual(news[0]!['sessionId'], news[1]!['sessionId'])
    assert.equal(prompts.length, 2)
    for (const s of ['<conversation_history_handoff>', 'hung original task', 'PRE_STEER_PARTIAL_1', 'recover on fresh slot']) {
      assert.ok(String(prompts[1]!['promptText']).includes(s))
    }
    assert.deepEqual(h1.getTurns()!.turns[0]!.steeredInputs?.map((x) => x.entryId), [601])

    // 2) Explicit external abort during steer relay
    const h2 = await setupHarness({ cancelDrainMs: 250 })
    const { stream: st2, stateFile: f2, steerSim: s2, controller } = await h2.startSteeredTurn('abort-steer', 901, 'abort me mid-relay', { FAKE_ACP_CANCEL_RELEASE_FILE: join(h2.tmp, 'abort-rel.txt') })
    s2.enqueue('queued steer before hard abort')
    await waitEvent(f2, 'session/cancel')
    controller.abort()

    assert.equal((await st2.result()).stopReason, 'aborted')
    assert.equal(h2.getTurns()!.turns[0]!.status, 'aborted')
  })

  test('failure after a warm relay archives both segments once and clears the dispatched cursor', async () => {
    const h = await setupHarness()
    const gate = join(h.tmp, 'second-segment.txt')
    const { stream, steerSim } = await h.startSteeredTurn('relay-failure', 801, 'first task', { FAKE_ACP_LIVE_GATE_FILE: gate })
    await waitFor(() => h.getRuntime()?.activeTurn?.toolSteps.length === 1)
    steerSim.enqueue('second task')
    await waitFor(() => h.getRuntime()?.activeTurn?.toolSteps.length === 2)
    const live = h.getRuntime()!.activeTurn!
    assert.deepEqual(live.toolSteps.map(step => step.status), ['error', 'running'])
    assert.equal(h.getBinding()?.inFlight, true)
    writeFileSync(gate, 'FAIL')
    assert.equal((await stream.result()).stopReason, 'error')
    const [trace] = h.getTurns()!.turns
    assert.deepEqual(trace!.toolSteps.map(step => [step.callId, step.status, step.afterContentIndex]),
      live.toolSteps.map(step => [step.callId, 'error', step.afterContentIndex]))
    assert.equal(trace!.toolSteps[1]!.callId, 'seg1:tc_live_1')
    assert.equal(trace!.usage?.totalTokens, 20)
    assert.deepEqual(trace!.steeredInputs, live.steeredInputs)
    const binding = h.getBinding()!
    assert.deepEqual([binding.inFlight, binding.syncedNonSystemCount, binding.syncedNonSystemHash], [false, 0, ''])
    assert.equal(h.getRuntime()?.activeTurn, null)
    assert.equal((await h.listStatus()).activeExecutions, 0)
  })

  test('awaiting_ask + steer supersedes ask cleanly; Plan Mode mid-turn syncs session/set_mode and injects <read_only_mode>', async () => {
    // 1) awaiting_ask + steer supersede
    const askDeferred = deferred<AskResult>()
    let askCreated = false
    const h1 = await setupHarness({ onAsk: async () => { askCreated = true; return askDeferred.promise } })
    const { stateFile: f1, stream: st1, steerSim: s1 } = await h1.startSteeredTurn('ask-agent', 701, 'write risky file', {
      FAKE_ACP_PERMISSION: '1', FAKE_ACP_PERMISSION_ON_TURN: '1',
    }, { ask: true })
    await waitFor(() => askCreated && h1.getRuntime()?.activeTurn?.status === 'awaiting_ask')
    askDeferred.resolve({ id: 'ask-1', status: 'superseded', answers: {} })
    s1.enqueue('stop editing, just explain the design')

    const msg1 = await st1.result()
    assert.equal(msg1.stopReason, 'stop')
    assert.ok(assistantTextOf(msg1).includes('stop editing, just explain the design'))
    assert.equal(countEvent(readAcpTrace(f1), 'session/new'), 1)
    assert.equal(countEvent(readAcpTrace(f1), 'session/prompt'), 2)
    assert.equal(h1.getTurns()!.turns[0]!.steeredInputs?.[0]?.entryId, 701)

    // 2) Plan Mode toggled ON mid-turn
    let readOnly = false
    const h2 = await setupHarness({ isReadOnly: () => readOnly })
    const { stream: st2, stateFile: f2, steerSim: s2 } = await h2.startSteeredTurn('plan-steer', 801, 'start coding', { FAKE_ACP_MODES: '1' })
    readOnly = true
    s2.enqueue('switch to read-only review only')

    assert.equal((await st2.result()).stopReason, 'stop')
    const evs2 = readAcpTrace(f2)
    assert.deepEqual(evs2.filter((e) => e['event'] === 'session/set_mode').map((e) => e['modeId']), ['plan'])
    const prompts2 = evs2.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts2.length, 2)
    assert.ok(String(prompts2[1]!['promptText']).includes('<read_only_mode>'))
  })

  test('mid-turn model switch (ACP A -> ACP B and ACP A -> ordinary LLM) + steer leaves steer unconsumed and returns warm slot to idle', async () => {
    for (const tc of [
      { id: 'switch-a', targetModel: 'acp/switch-b/fake-model-2', steerText: 'continue on model B instead', checkTool: true },
      { id: 'switch-llm', targetModel: 'openai/gpt-5', steerText: 'finish this on ordinary LLM', checkTool: false },
    ]) {
      const h = await setupHarness()
      const { stateFile, steerSim, stream } = await h.startSteeredTurn(tc.id, 1001, `start ${tc.id}`)
      if (tc.checkTool) await waitFor(() => h.getRuntime()?.activeTurn?.status === 'running' && (h.getRuntime()?.activeTurn?.toolSteps.length ?? 0) >= 1)
      h.setConversation({ model: tc.targetModel })
      steerSim.enqueue(tc.steerText)

      const msg = await stream.result()
      assert.equal(msg.stopReason, 'stop')
      assert.ok(assistantTextOf(msg).includes('PRE_STEER_PARTIAL_1') && !assistantTextOf(msg).includes(tc.steerText))
      assert.equal(steerSim.consumedAll.length, 0)
      assert.equal(steerSim.getQueued().length, 1)

      const evs = readAcpTrace(stateFile)
      assert.equal(countEvent(evs, 'session/cancel'), 1)
      assert.equal(countEvent(evs, 'session/prompt'), 1)
      if (tc.checkTool) {
        const archived = h.getTurns()!.turns[0]!
        assert.equal(archived.status, 'completed')
        assert.equal(archived.steeredInputs, undefined)
        assert.equal(archived.toolSteps.length, 1)
        assert.equal(archived.toolSteps[0]!.status, 'error')
      }
      assert.equal(h.getRuntime()?.processState, 'warm')
      assert.equal(h.getRuntime()?.activeTurn, null)
      const status = await h.listStatus()
      assert.equal(status.activeExecutions, 0)
      assert.equal(status.warmIdleProcesses, 1)
    }
  })

  test.each([
    { id: 'think-warm', mode: 'fast', entryId: 1201, text: 'initial low thinking', steer: 'now reason deeply on high', sessions: 1 },
    { id: 'think-hung', mode: 'hang', entryId: 1301, text: 'hung low thinking', steer: 'recover on fresh slot with high thinking', sessions: 2 },
  ])('mid-turn thinkingLevel change applies on $id', async ({ id, mode, entryId, text, steer, sessions }) => {
    const h = await setupHarness(mode === 'hang' ? { cancelDrainMs: 180 } : {})
    const { stateFile: file, steerSim, stream } = await h.startSteeredTurn(id, entryId, text, {
      FAKE_ACP_STEER_GATE_MODE: mode,
      ...(mode === 'hang' ? { FAKE_ACP_HANG_ONCE_FILE: join(h.tmp, 'th-hang.flag') } : {}),
    }, { reasoning: 'low' })
    h.setConversation({ model: `acp/${id}/fake-model-1`, thinkingLevel: 'high' })
    steerSim.enqueue(steer)

    const result = await stream.result()
    assert.equal(result.stopReason, 'stop')
    assert.equal(result.providerThinkingLevel, 'high')
    for (const expected of ['PRE_STEER_PARTIAL_1', 'thinking=high', steer]) assert.ok(assistantTextOf(result).includes(expected))
    assert.equal(steerSim.consumedAll.length, 1)
    const events = readAcpTrace(file)
    assert.equal(countEvent(events, 'session/new'), sessions)
    assert.deepEqual(events.filter((e) => e['event'] === 'session/prompt').map((e) => e['thinking']), ['low', 'high'])
    if (mode === 'fast') assert.deepEqual(
      events.filter((e) => e['event'] === 'session/set_config_option').map((e) => e['params'] as { configId?: string; value?: string }).filter((p) => p?.configId === 'thought_level').map((p) => p?.value),
      ['low', 'high'],
    )
    assert.equal(h.getTurns()!.turns[0]!.thinkingLevel, 'high')
    assert.equal(h.getTurns()!.turns[0]!.steeredInputs?.length, 1)
  })

  test('a changed session_open during steer replaces the live slot and persists the new context for subsequent turns', async () => {
    let banner = 'INITIAL_BANNER'
    const h = await setupHarness({ extraPlugins: [{
      id: 'test:session-banner',
      definePlugin(ctx) {
        ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
          buildContext: () => [{ id: 'banner', scope: 'session_open', text: banner }],
        })
      },
    }] })
    const gate = join(h.tmp, 'already-steered')
    const agentId = 'session-banner'
    const { stateFile: file, initial, steerSim, stream } = await h.startSteeredTurn(agentId, 200, 'initial task', {
      FAKE_ACP_HANG_ONCE_FILE: gate,
    }, { timestamp: 1 })
    const first = h.getBinding()!
    assert.ok(first.inFlight)
    banner = 'NEW_BANNER'
    writeFileSync(gate, '')
    steerSim.enqueue('continue')
    const result = await stream.result()
    assert.equal(result.stopReason, 'stop')
    const updated = h.getBinding()!
    assert.notEqual(first.sessionContextHash, updated.sessionContextHash)
    assert.notEqual(first.acpSessionId, updated.acpSessionId)
    const history: Message[] = [initial, { role: 'user', content: 'continue', timestamp: 2 }, result]
    assert.equal((await h.runProviderTurn({ agentId, prompt: 'next', history })).stopReason, 'stop')
    const events = readAcpTrace(file)
    assert.equal(countEvent(events, 'session/new'), 2)
    const prompts = events.filter(e => e['event'] === 'session/prompt')
    assert.match(String(prompts[1]!['promptText']), /NEW_BANNER[\s\S]*<conversation_history_handoff>/)
    assert.equal(prompts[2]!['promptText'], 'next')
    assert.equal(prompts[2]!['sessionId'], updated.acpSessionId)
  })

  test('empty conversation model treats model as unchanged; steer relay recomputes turn_constraint live without repeating session_open', async () => {
    // 1) Empty summary model
    const h1 = await setupHarness()
    h1.setConversation({ model: '', thinkingLevel: '' })
    const { stream: st1, steerSim: s1 } = await h1.startSteeredTurn('empty-sum', 1401, 'empty summary model', {}, { syncConversationModel: false })
    s1.enqueue('relay normally with empty summary')
    const msg1 = await st1.result()
    assert.equal(msg1.stopReason, 'stop')
    assert.equal(s1.consumedAll.length, 1)
    assert.ok(assistantTextOf(msg1).includes('relay normally with empty summary'))

    // 2) Live turn_constraint recomputation without repeating session_open
    let readOnly = false
    let dynamicRuleActive = false
    const observedReadOnly: boolean[] = []
    const dynamicPlugin: PluginDefinition = {
      id: 'test:dynamic-ctx',
      definePlugin(ctx) {
        ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
          buildContext(input) {
            observedReadOnly.push(input.readOnly)
            const out: ExternalAgentContextContribution[] = [
              { id: 'session.banner', scope: 'session_open', priority: 90, text: '<session_banner>OPEN_ONCE_ONLY</session_banner>' },
            ]
            if (input.readOnly) out.push({ id: 'custom.ro', scope: 'turn_constraint', priority: 100, coversReadOnly: true, text: '<custom_plan_guard>STRICT_PLAN_ONLY</custom_plan_guard>' })
            if (dynamicRuleActive) out.push({ id: 'dynamic.rule', scope: 'turn_constraint', priority: 80, text: '<dynamic_coord_rule>COORDINATE_NOW</dynamic_coord_rule>' })
            return out
          },
        })
      },
    }

    const h2 = await setupHarness({ isReadOnly: () => readOnly, extraPlugins: [dynamicPlugin] })
    const { stream: st2, stateFile: f2, steerSim: s2 } = await h2.startSteeredTurn('steer-ctx', 1501, 'start normal work', { FAKE_ACP_MODES: '1' })
    readOnly = true
    dynamicRuleActive = true
    s2.enqueue('review only and coordinate')

    assert.equal((await st2.result()).stopReason, 'stop')
    assert.deepEqual(observedReadOnly, [false, true])
    const prompts = readAcpTrace(f2).filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts.length, 2)
    const [p1, p2] = [String(prompts[0]!['promptText']), String(prompts[1]!['promptText'])]
    assert.ok(p1.includes('<helmx_session_context>') && p1.includes('OPEN_ONCE_ONLY'))
    assert.ok(!p1.includes('STRICT_PLAN_ONLY') && !p1.includes('COORDINATE_NOW'))
    assert.ok(!p2.includes('<helmx_session_context>') && !p2.includes('OPEN_ONCE_ONLY'))
    assert.ok(p2.includes('<custom_plan_guard>STRICT_PLAN_ONLY</custom_plan_guard>') && p2.includes('<dynamic_coord_rule>COORDINATE_NOW</dynamic_coord_rule>'))
    assert.equal(p2.includes('<read_only_mode>'), false)
  })
})
