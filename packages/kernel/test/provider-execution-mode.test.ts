/** PluginProviderOptions (executionMode/location hints/turnTrace/compactionModel gate), disableAutoCompaction, and TurnRequestContext. */
import { isHelmxError } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'vitest'
import type { Api, Context, Model, Provider, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { createProvider } from '@earendil-works/pi-ai/models'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import {
  HelmxError,
  MODEL_TIERS_CAPABILITY_ID,
  type ConversationStreamEvent,
  type ModelTierSpec,
  type ModelTiersCapability,
  type PluginProviderOptions,
  type TurnRequestContext,
} from '@helmx/protocol'
import type { HelmxModelSourceMeta } from '../src/runtime/models.js'
import { assertRejectsCode, useTempDir } from './helpers.js'
import { extractContentText, makeAssistantReply, makeTestModel } from './helpers/conv-fixture.js'
import { submitAndWait, openTestRuntime } from './helpers/runtime-fixture.js'
import { captureHostApi, makeTestPlugin } from './helpers/plugin-fixture.js'

const openBare = (t: TestContext, dir?: string) => openTestRuntime(t, { dir, useFaux: false, autoResume: false })
const makeCustomModel = (providerId: string, modelId: string, extra: Partial<Model<Api>> & HelmxModelSourceMeta = {}): Model<Api> =>
  makeTestModel(providerId, modelId, { api: 'custom-turn-api' as Api, baseUrl: 'http://localhost:0', ...extra })
const makeTestProvider = (
  id: string,
  models: Model<Api>[],
  streamSimple: (m: Model<Api>, ctx: Context, opts?: SimpleStreamOptions) => ReturnType<typeof createAssistantMessageEventStream> = () => createAssistantMessageEventStream(),
): Provider =>
  createProvider({
    id, name: `Provider ${id}`, baseUrl: 'http://localhost:0',
    auth: { apiKey: { name: 'local', resolve: async () => ({ auth: { apiKey: 'ok' }, source: 'test' }) } },
    models, api: { stream: () => createAssistantMessageEventStream(), streamSimple },
  })

function emitReplyStream(provider: string, model: string, text: string, opts: { inputTokens?: number; withDeltas?: boolean } = {}) {
  const stream = createAssistantMessageEventStream()
  queueMicrotask(() => {
    const msg = makeAssistantReply(provider, model, text, { inputTokens: opts.inputTokens, outputTokens: 20 })
    if (opts.withDeltas) {
      const partial = makeAssistantReply(provider, model, '', { inputTokens: opts.inputTokens, outputTokens: 20 })
      stream.push({ type: 'start', partial })
      partial.content = [{ type: 'text', text: '' }]
      stream.push({ type: 'text_start', contentIndex: 0, partial })
      stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial })
      stream.push({ type: 'text_end', contentIndex: 0, content: text, partial })
    } else stream.push({ type: 'start', partial: msg })
    stream.push({ type: 'done', reason: 'stop', message: msg })
    stream.end(msg)
  })
  return stream
}

const assertOmitted = (obj: object, keys: readonly string[]) => {
  for (const key of keys) assert.equal(Object.hasOwn(obj, key), false, `must omit ${key}`)
}

describe('PluginProviderOptions: executionMode, location hints, tiers, and compactionModel gate', () => {
  it('rejects invalid PluginProviderOptions at ctx.provider and registerRuntimeProvider boundaries', async (t) => {
    const kernel = await openBare(t)
    const p = fauxProvider({ provider: 'bad-opt-p', models: [{ id: 'm1' }] }).provider
    const badOpts: unknown[] = [
      { executionMode: 'invalid' }, { disableAutoCompaction: 'yes' }, { statelessCompletionErrorCode: 'bad code!' },
      ...[null, 'not-an-object', [], {}, { liveDoc: '', archiveDoc: 'archive' }, { liveDoc: '   ', archiveDoc: 'archive' },
        { liveDoc: 'live', archiveDoc: '' }, { liveDoc: 'live', archiveDoc: '   ' }, { liveDoc: 123, archiveDoc: 'archive' },
      ].map((turnTrace) => ({ turnTrace })),
    ]
    for (let i = 0; i < badOpts.length; i += 1) {
      await assertRejectsCode(() => kernel.plugins.register({ id: `test:bad-opt-${i}`, definePlugin: (ctx) => { ctx.provider(p, badOpts[i] as PluginProviderOptions) } }), 'invalid_provider_spec', 400)
    }
    await assertRejectsCode(() => kernel.models.registerRuntimeProvider(p, 'test:direct', 'not-an-object' as unknown as PluginProviderOptions), 'invalid_provider_spec', 400)
    await assertRejectsCode(() => kernel.models.registerRuntimeProvider(p, undefined, { turnTrace: { liveDoc: 'turn-live', archiveDoc: 'turn-archive' } }), 'invalid_provider_spec', 400)
  })

  it('propagates executionMode, location hints, tiers, and enforces compactionModel gate', async (t) => {
    const kernel = await openBare(t)
    await kernel.models.registerRuntimeProvider(fauxProvider({ provider: 'llm-fx', models: [{ id: 'fast' }] }).provider, 'test:llm')
    const agentModel = makeCustomModel('agent-drv', 'worker/m1', { helmxContextWindowKnown: false, helmxDefaultNodeId: 'node-west', helmxDefaultCwd: '/srv/workspace' })
    let tiersMap: Record<string, ModelTierSpec> = {
      coding: { model: 'agent-drv/worker/m1', description: 'Stateful agent tier' },
      fast: { model: 'llm-fx/fast', description: 'Stateless LLM tier' },
    }
    await kernel.plugins.register(makeTestPlugin('test:agent-provider', (ctx) => {
      ctx.provider(makeTestProvider('agent-drv', [agentModel]), {
        executionMode: 'agent_turn', disableAutoCompaction: true,
        turnTrace: { liveDoc: ' turn-live ', archiveDoc: ' turn-archive ', pluginId: 'evil:spoofed' } as unknown as PluginProviderOptions['turnTrace'],
      })
    }))
    await kernel.plugins.register(makeTestPlugin('test:tiers', (ctx) => { ctx.provide<ModelTiersCapability>(MODEL_TIERS_CAPABILITY_ID, { getTiers: () => tiersMap }) }))
    await kernel.start()

    const catalog = await kernel.models.listModels()
    assertOmitted(catalog.models.find((m) => m.provider === 'llm-fx' && m.modelId === 'fast')!, ['executionMode', 'defaultNodeId', 'defaultCwd', 'turnTrace'])
    const expectedTrace = { pluginId: 'test:agent-provider', liveDoc: 'turn-live', archiveDoc: 'turn-archive' }
    const agentEntry = catalog.models.find((m) => m.provider === 'agent-drv' && m.modelId === 'worker/m1')!
    const codingTier = catalog.modelTiers?.find((tier) => tier.id === 'coding')!
    assert.equal(agentEntry.contextWindow, undefined)
    for (const item of [agentEntry, codingTier]) {
      assert.deepEqual(
        { available: item.available, executionMode: item.executionMode, defaultNodeId: item.defaultNodeId, defaultCwd: item.defaultCwd, turnTrace: item.turnTrace },
        { available: true, executionMode: 'agent_turn', defaultNodeId: 'node-west', defaultCwd: '/srv/workspace', turnTrace: expectedTrace },
      )
    }
    const fastTier = catalog.modelTiers?.find((tier) => tier.id === 'fast')!
    assert.equal(fastTier.available, true)
    assertOmitted(fastTier, ['executionMode', 'turnTrace'])

    for (const [ref, mode, trace] of [['agent-drv/worker/m1', 'agent_turn', expectedTrace], ['tier/coding', 'agent_turn', expectedTrace], ['tier/fast', undefined, undefined]] as const) {
      const r = kernel.models.resolveModelRef(ref)
      assert.deepEqual([r.executionMode, r.turnTrace], [mode, trace])
    }

    await kernel.models.setDefaultModel('tier/coding')
    assert.equal(kernel.models.defaultModel, 'tier/coding')
    for (const ref of ['agent-drv/worker/m1', 'tier/coding']) {
      await assertRejectsCode(() => kernel.models.setDefaultModel(undefined, undefined, ref), 'compaction_model_unsupported', 400)
    }
    for (const ref of ['tier/fast', 'llm-fx/fast']) {
      await kernel.models.setDefaultModel(undefined, undefined, ref)
      assert.equal(kernel.models.defaultCompactionModel, ref)
    }
    assert.deepEqual(kernel.models.listAutoCompactionDisabledModelRefs(), ['agent-drv/worker/m1'])

    await kernel.plugins.disable('test:agent-provider', { force: true })
    assert.deepEqual(kernel.models.listAutoCompactionDisabledModelRefs(), [])
    const afterDisable = await kernel.models.listModels()
    assert.equal(afterDisable.models.some((m) => m.provider === 'agent-drv'), false)
    const disabledTier = afterDisable.modelTiers?.find((tier) => tier.id === 'coding')!
    assert.equal(disabledTier.available, false)
    assertOmitted(disabledTier, ['executionMode', 'defaultNodeId', 'turnTrace'])
    assert.equal(kernel.models.turnTraceOf('agent-drv'), undefined)
    tiersMap = {}
  })

  it('preserves executionMode, disableAutoCompaction, and turnTrace on unregister rollback & plugin re-enable', async (t) => {
    const dir = useTempDir(t, 'helmx-provider-rollback-')
    const kernel = await openBare(t, dir)
    const unregister = await kernel.models.registerRuntimeProvider(fauxProvider({ provider: 'rb-agent', models: [{ id: 'm1' }] }).provider, 'test:rb', {
      executionMode: 'agent_turn', disableAutoCompaction: true, turnTrace: { liveDoc: 'rb-live', archiveDoc: 'rb-archive' },
    })
    const expectedTrace = { pluginId: 'test:rb', liveDoc: 'rb-live', archiveDoc: 'rb-archive' }
    const snapshot = () => [kernel.models.executionModeOf('rb-agent'), kernel.models.turnTraceOf('rb-agent'), kernel.models.listAutoCompactionDisabledModelRefs()]
    assert.deepEqual(snapshot(), ['agent_turn', expectedTrace, ['rb-agent/m1']])

    await writeFile(join(dir, 'models-store.json'), '{corrupt')
    await assert.rejects(unregister(), { code: 'models_store_corrupted' })
    assert.deepEqual(snapshot(), ['agent_turn', expectedTrace, ['rb-agent/m1']])

    await writeFile(join(dir, 'models-store.json'), '{}')
    assert.deepEqual((await kernel.models.listModels()).models.find((m) => m.provider === 'rb-agent' && m.modelId === 'm1')?.turnTrace, expectedTrace)
    await unregister()
    assert.deepEqual(snapshot(), ['llm', undefined, []])

    // PluginHost disable/enable lifecycle forwards PluginProviderOptions cleanly.
    const p = fauxProvider({ provider: 're-enable-drv', models: [{ id: 'm1' }] })
    p.setResponses([fauxAssistantMessage('ok')])
    await kernel.plugins.register({ id: 'test:re-enable', definePlugin: (ctx) => { ctx.provider(p.provider, { executionMode: 'agent_turn', disableAutoCompaction: true }) } })
    await kernel.start()
    assert.equal(kernel.models.executionModeOf('re-enable-drv'), 'agent_turn')
    await kernel.plugins.disable('test:re-enable')
    assert.equal(kernel.models.executionModeOf('re-enable-drv'), 'llm')
    await kernel.plugins.enable('test:re-enable')
    assert.deepEqual([kernel.models.executionModeOf('re-enable-drv'), kernel.models.listAutoCompactionDisabledModelRefs()], ['agent_turn', ['re-enable-drv/m1']])
  })
})

describe('Dynamic Harness settings (disableAutoCompaction) and TurnRequestContext (resolveTurnRequest)', () => {
  it('suppresses automatic threshold compaction for disableAutoCompaction: true providers', async (t) => {
    const kernel = await openBare(t)
    const makeWindowProvider = (id: string, c: { compactionCalls: number; streamCalls: number }): Provider =>
      makeTestProvider(id, [makeCustomModel(id, 'agent-1', { contextWindow: 40_000, maxTokens: 2_048 })], (model, ctx, opts) => {
        const first = ctx.messages[0]
        if (opts?.cacheRetention === 'none' && first?.role === 'system' && typeof first.content === 'string' && first.content.startsWith('You are a context summarization assistant.')) c.compactionCalls += 1
        else c.streamCalls += 1
        return emitReplyStream(model.provider, model.id, `reply #${c.streamCalls}`, { inputTokens: 30_000 })
      })

    const noCompact = { compactionCalls: 0, streamCalls: 0 }
    const llm = { compactionCalls: 0, streamCalls: 0 }
    await kernel.plugins.register(makeTestPlugin('test:no-compact', (ctx) => {
      ctx.provider(makeWindowProvider('no-compact', noCompact), { executionMode: 'agent_turn', disableAutoCompaction: true })
      ctx.provider(makeWindowProvider('normal-llm', llm))
    }))
    await kernel.start()

    const payload = 'context payload text '.repeat(5_000)
    const runThree = async (title: string, model: string) => {
      const conv = await kernel.conversations.createConversation({ title, model })
      for (let i = 1; i <= 3; i += 1) { await kernel.conversations.submitInput(conv.id, `turn ${i} ${payload}`); await kernel.conversations.waitForIdle(conv.id) }
      return conv.id
    }
    await runThree('normal auto compact conv', 'normal-llm/agent-1')
    assert.ok(llm.compactionCalls >= 1)
    const noCompactId = await runThree('no auto compact conv', 'no-compact/agent-1')
    assert.deepEqual(noCompact, { streamCalls: 3, compactionCalls: 0 })
    assert.equal((await kernel.conversations.getConversationDetail(noCompactId, { limit: 100 })).entries.some((e) => e.kind === 'pi.compaction'), false)
  })

  it('uses Pi default compaction thresholds for a 500k window under exclusive management', async (t) => {
    const kernel = await openBare(t)
    const calls: string[] = []
    const model = makeCustomModel('long', 'chat', { contextWindow: 500_000, maxTokens: 128_000 })
    const provider = makeTestProvider('long', [model], (m, ctx, opts) => {
      if (opts?.cacheRetention === 'none') {
        calls.push('summary')
        return emitReplyStream(m.provider, m.id, 'summary-marker')
      }
      const hasSummary = ctx.messages.some((msg) => extractContentText(msg.content).includes('summary-marker'))
      calls.push(hasSummary ? 'reply after summary' : 'reply')
      return emitReplyStream(m.provider, m.id, 'ok', { inputTokens: calls.length === 2 ? 485_000 : 100 })
    })
    await kernel.models.registerRuntimeProvider(provider)
    await kernel.start()
    assert.deepEqual(kernel.models.compactionSettings().modelOverrides, {})
    const conv = await kernel.conversations.createConversation({ model: 'long/chat' })
    await submitAndWait(kernel.conversations, conv.id, 'first turn')
    await submitAndWait(kernel.conversations, conv.id, 'recent text '.repeat(8_000))
    const host = await captureHostApi(kernel.plugins, 'test:compaction')
    const release = host.manageConversation(conv.id, { exclusive: true })
    await host.deliverAgentReport(conv.id, 'continue', { requestId: 'continue', meta: { renderer: 'test:compaction' } })
    await kernel.conversations.waitForIdle(conv.id)
    release()
    assert.deepEqual(calls, ['reply', 'reply', 'summary', 'reply after summary'])
  })

  it('populates read-only TurnRequestContext for turns, stays undefined for stateless calls', async (t) => {
    const dir = useTempDir(t, 'helmx-provider-turn-ctx-')
    const kernel = await openBare(t, dir)
    const observedTurns: Array<{ first?: TurnRequestContext; second?: TurnRequestContext; frozen: boolean }> = []
    const statelessResolutions: Array<TurnRequestContext | undefined> = []
    const streamEvents: ConversationStreamEvent[] = []
    let capturedResolve!: (signal?: AbortSignal) => TurnRequestContext | undefined
    let capturedCompleteText!: (input: { conversationId?: number; model?: string; systemPrompt: string; text: string }) => Promise<string>

    await kernel.plugins.register(makeTestPlugin('test:turn-ctx', (ctx) => {
      capturedResolve = (s) => ctx.host.resolveTurnRequest(s)
      capturedCompleteText = (i) => ctx.host.completeText(i)
      ctx.host.onEvent('conversation.stream', (ev) => { streamEvents.push(ev) })
      ctx.provider(makeTestProvider('turn-ctx-drv', [makeCustomModel('turn-ctx-drv', 'm1')], (m, _c, o) => {
        const first = ctx.host.resolveTurnRequest(o?.signal)
        const second = ctx.host.resolveTurnRequest(o?.signal)
        if (first !== undefined) observedTurns.push({ first, second, frozen: Object.isFrozen(first) })
        else statelessResolutions.push(first)
        return emitReplyStream(m.provider, m.id, 'hello', { withDeltas: true })
      }), { executionMode: 'agent_turn', disableAutoCompaction: true })
    }))
    await kernel.start()

    assert.deepEqual([capturedResolve(undefined), capturedResolve(new AbortController().signal)], [undefined, undefined])

    const rootConv = await kernel.conversations.createConversation({ title: 'root turn ctx', model: 'turn-ctx-drv/m1', cwd: dir })
    await submitAndWait(kernel.conversations, rootConv.id, 'hi root')
    const rootObs = observedTurns[0]!
    assert.ok(observedTurns.length === 1 && rootObs.frozen && rootObs.first === rootObs.second && Number.isSafeInteger(rootObs.first?.taskId) && (rootObs.first?.taskId ?? 0) > 0)
    assert.deepEqual(
      { conversationId: rootObs.first?.conversationId, attempt: rootObs.first?.attempt, nodeId: rootObs.first?.nodeId, cwd: rootObs.first?.cwd, profileId: rootObs.first?.profileId, parentConversationId: rootObs.first?.parentConversationId, ownedBy: rootObs.first?.ownedBy },
      { conversationId: rootConv.id, attempt: 1, nodeId: 'local', cwd: dir, profileId: 'assistant', parentConversationId: undefined, ownedBy: 'human' },
    )
    assert.ok(streamEvents.some((e) => e.conversationId === rootConv.id && e.kind === 'request_start') && streamEvents.some((e) => e.conversationId === rootConv.id && e.kind === 'response_end'))

    const childConv = await kernel.conversations.createConversation({ title: 'child turn ctx', parentConversationId: rootConv.id, ownedBy: 'helmx', model: 'turn-ctx-drv/m1', cwd: dir })
    await submitAndWait(kernel.conversations, childConv.id, 'hi child')
    assert.deepEqual([observedTurns.length, observedTurns[1]!.first?.conversationId, observedTurns[1]!.first?.parentConversationId, observedTurns[1]!.first?.ownedBy], [2, childConv.id, rootConv.id, 'helmx'])

    await assertRejectsCode(() => capturedCompleteText({ conversationId: rootConv.id, systemPrompt: 'sys', text: 'ping' }), 'stateless_completion_unsupported', 409)
    assert.equal(statelessResolutions.length, 0)

    await kernel.models.registerRuntimeProvider(fauxProvider({ provider: 'custom-code-drv', models: [{ id: 'm1' }] }).provider, 'test:custom-code', { executionMode: 'agent_turn', statelessCompletionErrorCode: 'custom_stateless_unsupported' })
    await assertRejectsCode(() => capturedCompleteText({ model: 'custom-code-drv/m1', systemPrompt: 'sys', text: 'ping' }), 'custom_stateless_unsupported', 409)

    let llmStatelessResolved: TurnRequestContext | undefined | 'unset' = 'unset'
    await kernel.models.registerRuntimeProvider(
      makeTestProvider('llm-stateless', [makeCustomModel('llm-stateless', 'm1')], (m, _c, o) => { llmStatelessResolved = capturedResolve(o?.signal); return emitReplyStream(m.provider, m.id, 'llm-ok') }),
      'test:llm-stateless',
    )
    assert.equal(await capturedCompleteText({ model: 'llm-stateless/m1', systemPrompt: 'sys', text: 'ping' }), 'llm-ok')
    assert.equal(llmStatelessResolved, undefined)

    await kernel.models.models.completeSimple(kernel.models.models.getModel('turn-ctx-drv', 'm1')!, { messages: [{ role: 'user', content: 'direct', timestamp: Date.now() }] }, { signal: new AbortController().signal })
    assert.deepEqual(statelessResolutions, [undefined])

    await kernel.plugins.disable('test:turn-ctx', { force: true })
    assert.throws(() => capturedResolve(undefined), isHelmxError('plugin_context_expired', 409))
  })
})
