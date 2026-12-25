/**
 * Unit & component tests for ACP In-Run Steer Relay (standard ACP v1 `session/cancel` + warm slot continuation).
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import type { Message, SimpleStreamOptions, UserMessage } from '@earendil-works/pi-ai'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  type AskCreateSpec,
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
import { assertRejectsCode, cleanupDir, deferred, makeTempDir, waitFor } from './helpers/plugin-test-env.js'
import {
  FAKE_ACP_CLI_PATH,
  assistantTextOf,
  createAcpHostHarness,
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
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!() })

  async function makePool(opts?: { cancelDrainMs?: number; env?: Record<string, string> }) {
    const tmp = await makeTempDir('acp-pool-steer-')
    const pipes = createRealPipeProcessFactory()
    let statusVal: AcpStatusDoc = { byAgent: {} }
    const agent: AcpAgentConfig = {
      id: 'fake-steer', name: 'Fake Steer', enabled: true, defaultNodeId: 'local',
      command: process.execPath, args: [FAKE_ACP_CLI_PATH], env: opts?.env ?? {},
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
      statusDoc: { get: () => statusVal, set: (v: AcpStatusDoc) => { statusVal = v }, flush: async () => {} } as never,
      cancelDrainMs: opts?.cancelDrainMs ?? 300,
    })
    await pool.start()
    cleanups.push(async () => { await pool.stop(); pipes.cleanupAll(); await cleanupDir(tmp) })
    const openSlot = (convId: number) => pool.openFreshSlot({
      agent, executionId: `conv_${convId}`, conversationId: convId, parentConversationId: convId,
      nodeId: 'local', cwd: tmp, modelOption: agent.selectedModels[0]!, dedicated: false, mcpServers: [],
    })
    return { tmp, pool, agent, openSlot }
  }

  test('fast session/cancel settles within cancelDrainMs, keeps warm slot alive, and supports continuation prompt', async () => {
    const stateFile = join(await makeTempDir('acp-pool-fast-'), 'state.json')
    cleanups.push(() => cleanupDir(join(stateFile, '..')))
    const { pool, agent, openSlot } = await makePool({ cancelDrainMs: 1000, env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_STEER_GATE_MODE: 'fast' } })
    const slot = await openSlot(1)

    const steerCancel = new AbortController()
    const run1 = pool.runSessionPrompt({ slot, agent, promptBlocks: [{ type: 'text', text: 'initial slow task' }], parentConversationId: 1, steerCancelSignal: steerCancel.signal })
    await waitEvent(stateFile, 'session/prompt')
    steerCancel.abort()

    const res1 = await run1
    assert.equal(res1.cancelledForSteer, true)
    assert.equal(res1.slotSurvived, true)
    assert.ok(res1.text.includes('PRE_STEER_PARTIAL_1'))
    assert.equal(slot.transport.isClosed, false)
    assert.equal(slot.status, 'idle')

    const res2 = await pool.runSessionPrompt({ slot, agent, promptBlocks: [{ type: 'text', text: 'steered follow-on instruction' }], parentConversationId: 1 })
    assert.equal(res2.cancelledForSteer, undefined)
    assert.ok(res2.text.includes('turn=2') && res2.text.includes('steered follow-on instruction'))
  })

  test('hung session/cancel exceeds cancelDrainMs -> destroys slot and returns slotSurvived=false', async () => {
    const stateFile = join(await makeTempDir('acp-pool-hang-'), 'state.json')
    cleanups.push(() => cleanupDir(join(stateFile, '..')))
    const { pool, agent, openSlot } = await makePool({ cancelDrainMs: 150, env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_STEER_GATE_MODE: 'hang' } })
    const slot = await openSlot(2)

    const steerCancel = new AbortController()
    const run = pool.runSessionPrompt({ slot, agent, promptBlocks: [{ type: 'text', text: 'hung task' }], parentConversationId: 2, steerCancelSignal: steerCancel.signal })
    await waitEvent(stateFile, 'session/prompt')
    steerCancel.abort()

    const res = await run
    assert.equal(res.cancelledForSteer, true)
    assert.equal(res.slotSurvived, false)
    assert.equal(slot.transport.isClosed, true)
    assert.equal(pool.getSlot('conv_2'), undefined)
  })

  test('a pre-aborted turn never dispatches an ACP prompt', async () => {
    const { pool, agent, openSlot } = await makePool()
    const slot = await openSlot(3)
    let dispatched = false
    await assertRejectsCode(() => pool.runSessionPrompt({
      slot, agent, promptBlocks: [{ type: 'text', text: 'Do not send' }], parentConversationId: 3,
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
    const dir = await makeTempDir('acp-pool-abort-')
    cleanups.push(() => cleanupDir(dir))
    const stateFile = join(dir, 'state.json')
    const { pool, agent, openSlot } = await makePool({
      cancelDrainMs: 250,
      env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_STEER_GATE_MODE: 'fast', FAKE_ACP_CANCEL_RELEASE_FILE: join(dir, 'cancel-release.txt') },
    })
    const slot = await openSlot(3)

    const externalAbort = new AbortController()
    const steerCancel = new AbortController()
    const run = pool.runSessionPrompt({
      slot, agent, promptBlocks: [{ type: 'text', text: 'abort during steer drain' }], parentConversationId: 3,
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
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()!() })

  const THINK_MODELS: AcpModelOption[] = [
    { id: 'fake-model-1', displayName: 'Fake Model 1', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'] },
  ]

  async function setupHarness(opts?: {
    cancelDrainMs?: number
    onAsk?: (spec: AskCreateSpec) => Promise<AskResult>
    isReadOnly?: () => boolean
    extraPlugins?: readonly PluginDefinition[]
  }) {
    const h = await createAcpHostHarness({
      prefix: 'acp-provider-steer-',
      pluginOpts: { cancelDrainMs: opts?.cancelDrainMs ?? 500 },
      onAsk: opts?.onAsk,
      isReadOnly: opts?.isReadOnly,
      extraPlugins: opts?.extraPlugins,
      reconcile: false,
    })
    cleanups.push(h.dispose)

    const save = (id: string, env: Record<string, string>, approvalMode: 'auto' | 'ask' = 'auto', selectedModels: AcpModelOption[] = [{ id: 'fake-model-1', displayName: 'Fake Model 1' }]) =>
      h.saveAgent({ id, name: `Agent ${id}`, env, approvalMode, maxConcurrentSessions: 2, selectedModels })

    const startTurn = (input: {
      agentId: string; modelId?: string; messages: Message[]
      steerSim?: ReturnType<typeof createSteerQueueSim>; controller?: AbortController
      reasoning?: SimpleStreamOptions['reasoning']; syncConversationModel?: boolean
    }) => h.startProviderStream({
      agentId: input.agentId, modelId: input.modelId, messages: input.messages,
      steerHooks: input.steerSim?.hooks, controller: input.controller,
      reasoning: input.reasoning, syncConversationModel: input.syncConversationModel !== false,
    })

    return { ...h, save, startTurn }
  }

  test('mid-turn steer keeps warm slot, anchors live+archived steeredInputs, preserves cumulative tools, and next turn hits incremental_warm', async () => {
    const h = await setupHarness()
    const stateFile = join(h.tmp, 'warm-steer.json')
    await h.save('warm', { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_STEER_GATE_MODE: 'fast' })

    const steerSim = createSteerQueueSim(301)
    const initialUser: UserMessage = { role: 'user', content: 'original task alpha', timestamp: 1000 }
    const { stream } = h.startTurn({ agentId: 'warm', messages: [initialUser], steerSim })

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
    const turn2Msg = await h.startTurn({ agentId: 'warm', messages: [initialUser, steeredUser, finalMsg, { role: 'user', content: 'third normal turn', timestamp: 5000 }] }).stream.result()
    assert.equal(turn2Msg.stopReason, 'stop')

    const evs2 = readAcpTrace(stateFile)
    assert.equal(countEvent(evs2, 'session/new'), 1)
    const prompts2 = evs2.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts2.length, 3)
    assert.equal(prompts2[2]!['sessionId'], prompts2[0]!['sessionId'])
    assert.equal(prompts2[2]!['promptText'], 'third normal turn')
  })

  test('rapid multi-steer batches into one continuation prompt; withdraw during cancel drain settles cleanly without swallowing', async () => {
    // 1) Rapid multi-steer batching
    const h1 = await setupHarness({ cancelDrainMs: 3_000 })
    const f1 = join(h1.tmp, 'batch.json')
    const r1 = join(h1.tmp, 'batch-rel.txt')
    await h1.save('batch', { FAKE_ACP_STATE_FILE: f1, FAKE_ACP_STEER_GATE_MODE: 'fast', FAKE_ACP_CANCEL_RELEASE_FILE: r1 })
    const s1 = createSteerQueueSim(401)
    const { stream: st1 } = h1.startTurn({ agentId: 'batch', messages: [{ role: 'user', content: 'initial batch task', timestamp: 1000 }], steerSim: s1 })
    await waitEvent(f1, 'session/prompt')
    s1.enqueue('steer one')
    await waitEvent(f1, 'session/cancel')
    s1.enqueue('steer two')
    writeFileSync(r1, 'RELEASE', 'utf8')

    assert.equal((await st1.result()).stopReason, 'stop')
    const evs1 = readAcpTrace(f1)
    assert.equal(countEvent(evs1, 'session/cancel'), 1)
    const p1 = evs1.filter((e) => e['event'] === 'session/prompt')
    assert.equal(p1.length, 2)
    assert.ok(String(p1[1]!['promptText']).includes('steer one') && String(p1[1]!['promptText']).includes('steer two'))
    const a1 = h1.getTurns()!.turns[0]!
    assert.deepEqual(a1.steeredInputs?.map((x) => x.entryId), [401, 402])
    assert.equal(a1.steeredInputs![0]!.afterContentIndex, a1.steeredInputs![1]!.afterContentIndex)

    // 2) Withdraw during cancel drain
    const h2 = await setupHarness({ cancelDrainMs: 3_000 })
    const f2 = join(h2.tmp, 'withdraw.json')
    const r2 = join(h2.tmp, 'withdraw-rel.txt')
    await h2.save('withdraw', { FAKE_ACP_STATE_FILE: f2, FAKE_ACP_STEER_GATE_MODE: 'fast', FAKE_ACP_CANCEL_RELEASE_FILE: r2 })
    const s2 = createSteerQueueSim(501)
    const { stream: st2 } = h2.startTurn({ agentId: 'withdraw', messages: [{ role: 'user', content: 'task before withdraw', timestamp: 1000 }], steerSim: s2 })
    await waitEvent(f2, 'session/prompt')
    const queued = s2.enqueue('actually never mind')
    await waitEvent(f2, 'session/cancel')
    assert.equal(s2.withdraw(queued.submissionId), true)
    writeFileSync(r2, 'RELEASE', 'utf8')

    const msg2 = await st2.result()
    assert.equal(msg2.stopReason, 'stop')
    assert.ok(assistantTextOf(msg2).includes('PRE_STEER_PARTIAL_1') && !assistantTextOf(msg2).includes('actually never mind'))
    assert.equal(s2.consumedAll.length, 0)
    assert.equal(countEvent(readAcpTrace(f2), 'session/prompt'), 1)
    assert.equal(h2.getTurns()!.turns[0]!.steeredInputs, undefined)
    assert.equal(h2.getRuntime()?.processState, 'warm')
  })

  test('hung session/cancel falls back to fresh slot + 32 KiB handoff; explicit external abort settles aborted', async () => {
    // 1) Hung cancel fallback
    const h1 = await setupHarness({ cancelDrainMs: 180 })
    const f1 = join(h1.tmp, 'hung.json')
    const replacementGate = join(h1.tmp, 'replacement-open.flag')
    await h1.save('hung', {
      FAKE_ACP_STATE_FILE: f1, FAKE_ACP_STEER_GATE_MODE: 'hang', FAKE_ACP_HANG_ONCE_FILE: join(h1.tmp, 'hang.flag'),
      FAKE_ACP_USAGE_NEW_USED: '80', FAKE_ACP_USAGE_WINDOW: '100', FAKE_ACP_REPLACEMENT_OPEN_GATE_FILE: replacementGate,
    })
    const s1 = createSteerQueueSim(601)
    const { stream: st1 } = h1.startTurn({ agentId: 'hung', messages: [{ role: 'user', content: 'hung original task', timestamp: 1000 }], steerSim: s1 })
    await waitEvent(f1, 'session/prompt')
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
    const f2 = join(h2.tmp, 'abort.json')
    await h2.save('abort-steer', { FAKE_ACP_STATE_FILE: f2, FAKE_ACP_STEER_GATE_MODE: 'fast', FAKE_ACP_CANCEL_RELEASE_FILE: join(h2.tmp, 'abort-rel.txt') })
    const s2 = createSteerQueueSim(901)
    const { stream: st2, controller } = h2.startTurn({ agentId: 'abort-steer', messages: [{ role: 'user', content: 'abort me mid-relay', timestamp: 1000 }], steerSim: s2 })
    await waitEvent(f2, 'session/prompt')
    s2.enqueue('queued steer before hard abort')
    await waitEvent(f2, 'session/cancel')
    controller.abort()

    assert.equal((await st2.result()).stopReason, 'aborted')
    assert.equal(h2.getTurns()!.turns[0]!.status, 'aborted')
  })

  test('awaiting_ask + steer supersedes ask cleanly; Plan Mode mid-turn syncs session/set_mode and injects <read_only_mode>', async () => {
    // 1) awaiting_ask + steer supersede
    const askDeferred = deferred<AskResult>()
    let askCreated = false
    const h1 = await setupHarness({ onAsk: async () => { askCreated = true; return askDeferred.promise } })
    const f1 = join(h1.tmp, 'ask.json')
    await h1.save('ask-agent', { FAKE_ACP_STATE_FILE: f1, FAKE_ACP_PERMISSION: '1', FAKE_ACP_PERMISSION_ON_TURN: '1' }, 'ask')
    const s1 = createSteerQueueSim(701)
    const { stream: st1 } = h1.startTurn({ agentId: 'ask-agent', messages: [{ role: 'user', content: 'write risky file', timestamp: 1000 }], steerSim: s1 })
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
    const f2 = join(h2.tmp, 'plan.json')
    await h2.save('plan-steer', { FAKE_ACP_STATE_FILE: f2, FAKE_ACP_STEER_GATE_MODE: 'fast', FAKE_ACP_MODES: '1' })
    const s2 = createSteerQueueSim(801)
    const { stream: st2 } = h2.startTurn({ agentId: 'plan-steer', messages: [{ role: 'user', content: 'start coding', timestamp: 1000 }], steerSim: s2 })
    await waitEvent(f2, 'session/prompt')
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
      const stateFile = join(h.tmp, `${tc.id}.json`)
      await h.save(tc.id, { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_STEER_GATE_MODE: 'fast' })
      const steerSim = createSteerQueueSim(1001)
      const { stream } = h.startTurn({ agentId: tc.id, messages: [{ role: 'user', content: `start ${tc.id}`, timestamp: 1000 }], steerSim })

      if (tc.checkTool) {
        await waitFor(() => h.getRuntime()?.activeTurn?.status === 'running' && (h.getRuntime()?.activeTurn?.toolSteps.length ?? 0) >= 1)
      } else {
        await waitEvent(stateFile, 'session/prompt')
      }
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

  test('mid-turn thinkingLevel change applies in warm run AND propagates to fresh fallback slot on hung cancel', async () => {
    // 1) Warm slot thinkingLevel switch
    const h1 = await setupHarness()
    const f1 = join(h1.tmp, 'think-warm.json')
    await h1.save('think-warm', { FAKE_ACP_STATE_FILE: f1, FAKE_ACP_STEER_GATE_MODE: 'fast' }, 'auto', THINK_MODELS)
    const s1 = createSteerQueueSim(1201)
    const { stream: st1 } = h1.startTurn({ agentId: 'think-warm', messages: [{ role: 'user', content: 'initial low thinking', timestamp: 1000 }], steerSim: s1, reasoning: 'low' })
    await waitEvent(f1, 'session/prompt')
    h1.setConversation({ model: 'acp/think-warm/fake-model-1', thinkingLevel: 'high' })
    s1.enqueue('now reason deeply on high')

    const msg1 = await st1.result()
    assert.equal(msg1.stopReason, 'stop')
    assert.equal(msg1.providerThinkingLevel, 'high')
    assert.ok(assistantTextOf(msg1).includes('PRE_STEER_PARTIAL_1') && assistantTextOf(msg1).includes('thinking=high') && assistantTextOf(msg1).includes('now reason deeply on high'))
    assert.equal(s1.consumedAll.length, 1)
    const evs1 = readAcpTrace(f1)
    assert.equal(countEvent(evs1, 'session/new'), 1)
    assert.deepEqual(evs1.filter((e) => e['event'] === 'session/prompt').map((e) => e['thinking']), ['low', 'high'])
    assert.deepEqual(
      evs1.filter((e) => e['event'] === 'session/set_config_option').map((e) => e['params'] as { configId?: string; value?: string }).filter((p) => p?.configId === 'thought_level').map((p) => p?.value),
      ['low', 'high'],
    )
    assert.equal(h1.getTurns()!.turns[0]!.thinkingLevel, 'high')
    assert.equal(h1.getTurns()!.turns[0]!.steeredInputs?.length, 1)

    // 2) Hung cancel fallback slot inherits updated thinkingLevel
    const h2 = await setupHarness({ cancelDrainMs: 180 })
    const f2 = join(h2.tmp, 'think-hung.json')
    await h2.save('think-hung', { FAKE_ACP_STATE_FILE: f2, FAKE_ACP_STEER_GATE_MODE: 'hang', FAKE_ACP_HANG_ONCE_FILE: join(h2.tmp, 'th-hang.flag') }, 'auto', THINK_MODELS)
    const s2 = createSteerQueueSim(1301)
    const { stream: st2 } = h2.startTurn({ agentId: 'think-hung', messages: [{ role: 'user', content: 'hung low thinking', timestamp: 1000 }], steerSim: s2, reasoning: 'low' })
    await waitEvent(f2, 'session/prompt')
    h2.setConversation({ model: 'acp/think-hung/fake-model-1', thinkingLevel: 'high' })
    s2.enqueue('recover on fresh slot with high thinking')

    const msg2 = await st2.result()
    assert.equal(msg2.stopReason, 'stop')
    assert.equal(msg2.providerThinkingLevel, 'high')
    assert.ok(assistantTextOf(msg2).includes('thinking=high'))
    const evs2 = readAcpTrace(f2)
    assert.equal(countEvent(evs2, 'session/new'), 2)
    assert.deepEqual(evs2.filter((e) => e['event'] === 'session/prompt').map((e) => e['thinking']), ['low', 'high'])
    assert.equal(h2.getTurns()!.turns[0]!.thinkingLevel, 'high')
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
    const file = join(h.tmp, 'steer-session.json')
    const gate = join(h.tmp, 'already-steered')
    const agentId = 'session-banner'
    await h.save(agentId, { FAKE_ACP_STATE_FILE: file, FAKE_ACP_STEER_GATE_MODE: 'fast', FAKE_ACP_HANG_ONCE_FILE: gate })
    const steerSim = createSteerQueueSim()
    const initial: UserMessage = { role: 'user', content: 'initial task', timestamp: 1 }
    const { stream } = h.startTurn({ agentId, messages: [initial], steerSim })
    await waitEvent(file, 'session/prompt')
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
    const f1 = join(h1.tmp, 'empty-sum.json')
    await h1.save('empty-sum', { FAKE_ACP_STATE_FILE: f1, FAKE_ACP_STEER_GATE_MODE: 'fast' })
    h1.setConversation({ model: '', thinkingLevel: '' })
    const s1 = createSteerQueueSim(1401)
    const { stream: st1 } = h1.startTurn({ agentId: 'empty-sum', messages: [{ role: 'user', content: 'empty summary model', timestamp: 1000 }], steerSim: s1, syncConversationModel: false })
    await waitEvent(f1, 'session/prompt')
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
    const f2 = join(h2.tmp, 'steer-ctx.json')
    await h2.save('steer-ctx', { FAKE_ACP_STATE_FILE: f2, FAKE_ACP_STEER_GATE_MODE: 'fast', FAKE_ACP_MODES: '1' })
    const s2 = createSteerQueueSim(1501)
    const { stream: st2 } = h2.startTurn({ agentId: 'steer-ctx', messages: [{ role: 'user', content: 'start normal work', timestamp: 1000 }], steerSim: s2 })
    await waitEvent(f2, 'session/prompt')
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
