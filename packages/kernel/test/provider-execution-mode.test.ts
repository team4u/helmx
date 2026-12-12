/**
 * Unit & integration tests for Phase 1 generic kernel mechanisms:
 * - `ctx.provider(provider, options?)` & `ModelRegistry.registerRuntimeProvider(..., options?)` validation,
 *   forwarding, rollback preservation, and `ModelCatalogEntry` / `ModelTierCatalogEntry` propagation;
 * - Generic runtime model location hints (`helmxDefaultNodeId` / `helmxDefaultCwd` -> `defaultNodeId` / `defaultCwd`);
 * - `setDefaultModel` `compactionModel` gate (`400 compaction_model_unsupported`) for `agent_turn` models/tiers;
 * - Dynamic `Harness.open` `settings` disabling auto-compaction for `disableAutoCompaction: true` providers;
 * - `HookBridge` `WeakMap<AbortSignal, TurnRequestContext>` + `ctx.host.resolveTurnRequest(signal)`.
 */
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import type { Api, AssistantMessage, Context, Model, Provider, SimpleStreamOptions } from '@earendil-works/pi-ai'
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
import { openTestRuntime } from './helpers/runtime-fixture.js'

function makeCustomModel(
  providerId: string,
  modelId: string,
  extra: Partial<Model<Api>> & HelmxModelSourceMeta = {},
): Model<Api> {
  return {
    id: modelId,
    name: modelId,
    api: 'custom-turn-api' as Api,
    provider: providerId,
    baseUrl: 'http://localhost:0',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
    ...extra,
  } as Model<Api>
}

function makeAssistantReply(provider: string, model: string, text: string, inputTokens = 50): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'custom-turn-api' as Api,
    provider,
    model,
    usage: {
      input: inputTokens,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: inputTokens + 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  }
}

function makeTestProvider(
  id: string,
  models: Model<Api>[],
  streamSimple: (
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ) => ReturnType<typeof createAssistantMessageEventStream> = () => createAssistantMessageEventStream(),
): Provider {
  return createProvider({
    id,
    name: `Provider ${id}`,
    baseUrl: 'http://localhost:0',
    auth: { apiKey: { name: 'local', resolve: async () => ({ auth: { apiKey: 'ok' }, source: 'test' }) } },
    models,
    api: { stream: () => createAssistantMessageEventStream(), streamSimple },
  })
}

describe('PluginProviderOptions: executionMode, location hints, tiers, and compactionModel gate', () => {
  it('rejects invalid PluginProviderOptions at ctx.provider and registerRuntimeProvider boundaries', async (t) => {
    const kernel = await openTestRuntime(t, { useFaux: false, autoResume: false })
    const p = fauxProvider({ provider: 'bad-opt-p', models: [{ id: 'm1' }] }).provider
    const badPluginOptions: unknown[] = [
      { executionMode: 'invalid' },
      { disableAutoCompaction: 'yes' },
      { statelessCompletionErrorCode: 'bad code!' },
      ...[
        null,
        'not-an-object',
        [],
        {},
        { liveDoc: '', archiveDoc: 'archive' },
        { liveDoc: '   ', archiveDoc: 'archive' },
        { liveDoc: 'live', archiveDoc: '' },
        { liveDoc: 'live', archiveDoc: '   ' },
        { liveDoc: 123, archiveDoc: 'archive' },
      ].map((turnTrace) => ({ turnTrace })),
    ]
    for (let i = 0; i < badPluginOptions.length; i += 1) {
      const opt = badPluginOptions[i] as PluginProviderOptions
      await assertRejectsCode(
        () => kernel.plugins.register({ id: `test:bad-opt-${i}`, definePlugin: (ctx) => { ctx.provider(p, opt) } }),
        'invalid_provider_spec',
        400,
      )
    }
    await assertRejectsCode(
      () =>
        kernel.models.registerRuntimeProvider(
          p,
          'test:direct',
          'not-an-object' as unknown as PluginProviderOptions,
        ),
      'invalid_provider_spec',
      400,
    )
    await assertRejectsCode(
      () =>
        kernel.models.registerRuntimeProvider(p, undefined, {
          turnTrace: { liveDoc: 'turn-live', archiveDoc: 'turn-archive' },
        }),
      'invalid_provider_spec',
      400,
    )
  })

  it('propagates executionMode, location hints, tiers, and enforces compactionModel gate', async (t) => {
    const kernel = await openTestRuntime(t, { useFaux: false, autoResume: false })
    const llmFaux = fauxProvider({ provider: 'llm-fx', models: [{ id: 'fast' }] })
    await kernel.models.registerRuntimeProvider(llmFaux.provider, 'test:llm')

    const agentModel = makeCustomModel('agent-drv', 'worker/m1', {
      helmxContextWindowKnown: false,
      helmxDefaultNodeId: 'node-west',
      helmxDefaultCwd: '/srv/workspace',
    })
    const agentProvider = makeTestProvider('agent-drv', [agentModel])

    let tiersMap: Record<string, ModelTierSpec> = {
      coding: { model: 'agent-drv/worker/m1', description: 'Stateful agent tier' },
      fast: { model: 'llm-fx/fast', description: 'Stateless LLM tier' },
    }

    await kernel.plugins.register({
      id: 'test:agent-provider',
      definePlugin(ctx) {
        ctx.provider(agentProvider, {
          executionMode: 'agent_turn',
          disableAutoCompaction: true,
          // Caller-supplied pluginId must be ignored and overwritten with the registering plugin's real ID.
          turnTrace: {
            liveDoc: ' turn-live ',
            archiveDoc: ' turn-archive ',
            pluginId: 'evil:spoofed',
          } as unknown as PluginProviderOptions['turnTrace'],
        })
      },
    })
    await kernel.plugins.register({
      id: 'test:tiers',
      definePlugin(ctx) {
        const cap: ModelTiersCapability = { getTiers: () => tiersMap }
        ctx.provide(MODEL_TIERS_CAPABILITY_ID, cap)
      },
    })
    await kernel.start()

    const catalog = await kernel.models.listModels()
    const llmEntry = catalog.models.find((m) => m.provider === 'llm-fx' && m.modelId === 'fast')
    assert.ok(llmEntry)
    for (const key of ['executionMode', 'defaultNodeId', 'defaultCwd', 'turnTrace']) {
      assert.equal(Object.hasOwn(llmEntry, key), false, `llm model must omit ${key}`)
    }

    const expectedTurnTrace = { pluginId: 'test:agent-provider', liveDoc: 'turn-live', archiveDoc: 'turn-archive' }
    const agentEntry = catalog.models.find((m) => m.provider === 'agent-drv' && m.modelId === 'worker/m1')
    assert.ok(agentEntry)
    assert.equal(agentEntry.available, true)
    assert.equal(agentEntry.executionMode, 'agent_turn')
    assert.equal(agentEntry.contextWindow, undefined, 'helmxContextWindowKnown: false must omit contextWindow')
    assert.equal(agentEntry.defaultNodeId, 'node-west')
    assert.equal(agentEntry.defaultCwd, '/srv/workspace')
    assert.deepEqual(agentEntry.turnTrace, expectedTurnTrace)

    const codingTier = catalog.modelTiers?.find((tier) => tier.id === 'coding')
    assert.ok(codingTier)
    assert.equal(codingTier.available, true)
    assert.equal(codingTier.executionMode, 'agent_turn')
    assert.equal(codingTier.defaultNodeId, 'node-west')
    assert.equal(codingTier.defaultCwd, '/srv/workspace')
    assert.deepEqual(codingTier.turnTrace, expectedTurnTrace)

    const fastTier = catalog.modelTiers?.find((tier) => tier.id === 'fast')
    assert.ok(fastTier)
    assert.equal(fastTier.available, true)
    assert.equal(Object.hasOwn(fastTier, 'executionMode'), false, 'llm tier must omit executionMode')
    assert.equal(Object.hasOwn(fastTier, 'turnTrace'), false, 'llm tier must omit turnTrace')

    // resolveModelRef propagates executionMode and turnTrace for both concrete and tier refs.
    assert.equal(kernel.models.resolveModelRef('agent-drv/worker/m1').executionMode, 'agent_turn')
    assert.deepEqual(kernel.models.resolveModelRef('agent-drv/worker/m1').turnTrace, expectedTurnTrace)
    assert.equal(kernel.models.resolveModelRef('tier/coding').executionMode, 'agent_turn')
    assert.deepEqual(kernel.models.resolveModelRef('tier/coding').turnTrace, expectedTurnTrace)
    assert.equal(kernel.models.resolveModelRef('tier/fast').executionMode, undefined)
    assert.equal(kernel.models.resolveModelRef('tier/fast').turnTrace, undefined)

    // Default model MAY be an agent_turn model or tier.
    await kernel.models.setDefaultModel('tier/coding')
    assert.equal(kernel.models.defaultModel, 'tier/coding')

    // compactionModel MUST reject direct agent_turn models and tiers resolving to agent_turn models with 400.
    for (const ref of ['agent-drv/worker/m1', 'tier/coding']) {
      await assertRejectsCode(
        () => kernel.models.setDefaultModel(undefined, undefined, ref),
        'compaction_model_unsupported',
        400,
      )
    }
    await kernel.models.setDefaultModel(undefined, undefined, 'tier/fast')
    assert.equal(kernel.models.defaultCompactionModel, 'tier/fast')
    await kernel.models.setDefaultModel(undefined, undefined, 'llm-fx/fast')
    assert.equal(kernel.models.defaultCompactionModel, 'llm-fx/fast')

    assert.deepEqual(kernel.models.listAutoCompactionDisabledModelRefs(), ['agent-drv/worker/m1'])

    // Disabling the plugin removes catalog entries, clears auto-compaction list, and marks tier unavailable.
    await kernel.plugins.disable('test:agent-provider', { force: true })
    assert.deepEqual(kernel.models.listAutoCompactionDisabledModelRefs(), [])
    const afterDisable = await kernel.models.listModels()
    assert.equal(afterDisable.models.some((m) => m.provider === 'agent-drv'), false)
    const disabledTier = afterDisable.modelTiers?.find((tier) => tier.id === 'coding')
    assert.ok(disabledTier)
    assert.equal(disabledTier.available, false)
    for (const key of ['executionMode', 'defaultNodeId', 'turnTrace']) {
      assert.equal(Object.hasOwn(disabledTier, key), false)
    }
    assert.equal(kernel.models.turnTraceOf('agent-drv'), undefined)
    tiersMap = {}
  })

  it('preserves executionMode, disableAutoCompaction, and turnTrace on unregister rollback', async (t) => {
    const dir = await useTempDir(t, 'helmx-provider-rollback-')
    const kernel = await openTestRuntime(t, { dir, useFaux: false, autoResume: false })
    const p = fauxProvider({ provider: 'rb-agent', models: [{ id: 'm1' }] }).provider
    const unregister = await kernel.models.registerRuntimeProvider(p, 'test:rb', {
      executionMode: 'agent_turn',
      disableAutoCompaction: true,
      turnTrace: { liveDoc: 'rb-live', archiveDoc: 'rb-archive' },
    })
    const expectedTrace = { pluginId: 'test:rb', liveDoc: 'rb-live', archiveDoc: 'rb-archive' }
    assert.equal(kernel.models.executionModeOf('rb-agent'), 'agent_turn')
    assert.deepEqual(kernel.models.turnTraceOf('rb-agent'), expectedTrace)
    assert.deepEqual(kernel.models.listAutoCompactionDisabledModelRefs(), ['rb-agent/m1'])

    await writeFile(join(dir, 'models-store.json'), '{corrupt')
    await assert.rejects(unregister(), { code: 'models_store_corrupted' })
    assert.equal(kernel.models.executionModeOf('rb-agent'), 'agent_turn')
    assert.deepEqual(kernel.models.turnTraceOf('rb-agent'), expectedTrace)
    assert.deepEqual(kernel.models.listAutoCompactionDisabledModelRefs(), ['rb-agent/m1'])

    await writeFile(join(dir, 'models-store.json'), '{}')
    const catalogBeforeUnreg = await kernel.models.listModels()
    assert.deepEqual(
      catalogBeforeUnreg.models.find((m) => m.provider === 'rb-agent' && m.modelId === 'm1')?.turnTrace,
      expectedTrace,
    )
    await unregister()
    assert.equal(kernel.models.executionModeOf('rb-agent'), 'llm')
    assert.equal(kernel.models.turnTraceOf('rb-agent'), undefined)
    assert.deepEqual(kernel.models.listAutoCompactionDisabledModelRefs(), [])
  })
})

describe('Dynamic Harness settings (disableAutoCompaction) and TurnRequestContext (resolveTurnRequest)', () => {
  it('suppresses automatic threshold compaction for disableAutoCompaction: true providers', async (t) => {
    const kernel = await openTestRuntime(t, { useFaux: false, autoResume: false })
    const makeSmallWindowProvider = (
      id: string,
      counters: { compactionCalls: number; streamCalls: number },
    ): Provider =>
      makeTestProvider(id, [makeCustomModel(id, 'agent-1', { contextWindow: 40_000, maxTokens: 2_048 })], (
        model,
        ctx,
        opts,
      ) => {
        const firstMsg = ctx.messages[0]
        if (
          opts?.cacheRetention === 'none' &&
          firstMsg?.role === 'system' &&
          typeof firstMsg.content === 'string' &&
          firstMsg.content.startsWith('You are a context summarization assistant.')
        ) {
          counters.compactionCalls += 1
        } else {
          counters.streamCalls += 1
        }
        const stream = createAssistantMessageEventStream()
        queueMicrotask(() => {
          const msg = makeAssistantReply(model.provider, model.id, `reply #${counters.streamCalls}`, 30_000)
          stream.push({ type: 'start', partial: msg })
          stream.push({ type: 'done', reason: 'stop', message: msg })
          stream.end(msg)
        })
        return stream
      })

    const noCompactCounters = { compactionCalls: 0, streamCalls: 0 }
    const llmCounters = { compactionCalls: 0, streamCalls: 0 }
    await kernel.plugins.register({
      id: 'test:no-compact',
      definePlugin(ctx) {
        ctx.provider(makeSmallWindowProvider('no-compact', noCompactCounters), {
          executionMode: 'agent_turn',
          disableAutoCompaction: true,
        })
        ctx.provider(makeSmallWindowProvider('normal-llm', llmCounters))
      },
    })
    await kernel.start()

    const largeUserMessage = 'context payload text '.repeat(5_000)
    const runThreeTurns = async (title: string, model: string) => {
      const conv = await kernel.conversations.createConversation({ title, model })
      for (let i = 1; i <= 3; i += 1) {
        await kernel.conversations.submitInput(conv.id, `turn ${i} ${largeUserMessage}`)
        await kernel.conversations.waitForIdle(conv.id)
      }
      return conv.id
    }

    await runThreeTurns('normal auto compact conv', 'normal-llm/agent-1')
    assert.ok(llmCounters.compactionCalls >= 1, 'positive control must trigger threshold compaction')

    const noCompactId = await runThreeTurns('no auto compact conv', 'no-compact/agent-1')
    assert.equal(noCompactCounters.streamCalls, 3, 'all 3 turns must execute via streamSimple')
    assert.equal(noCompactCounters.compactionCalls, 0, 'disableAutoCompaction: true must suppress compaction')
    const detail = await kernel.conversations.getConversationDetail(noCompactId, { limit: 100 })
    assert.equal(detail.entries.some((e) => e.kind === 'pi.compaction'), false)
  })

  it('populates read-only TurnRequestContext for turns, stays undefined for stateless calls', async (t) => {
    const dir = await useTempDir(t, 'helmx-provider-turn-ctx-')
    const kernel = await openTestRuntime(t, { dir, useFaux: false, autoResume: false })
    const observedTurns: Array<{
      first: TurnRequestContext | undefined
      second: TurnRequestContext | undefined
      frozen: boolean
    }> = []
    const statelessResolutions: Array<TurnRequestContext | undefined> = []
    const streamEvents: ConversationStreamEvent[] = []
    let capturedResolve!: (signal?: AbortSignal) => TurnRequestContext | undefined
    let capturedCompleteText!: (input: {
      conversationId?: number
      model?: string
      systemPrompt: string
      text: string
    }) => Promise<string>

    await kernel.plugins.register({
      id: 'test:turn-ctx',
      definePlugin(ctx) {
        capturedResolve = (signal) => ctx.host.resolveTurnRequest(signal)
        capturedCompleteText = (input) => ctx.host.completeText(input)
        ctx.host.onEvent('conversation.stream', (ev) => { streamEvents.push(ev) })
        const provider = makeTestProvider('turn-ctx-drv', [makeCustomModel('turn-ctx-drv', 'm1')], (
          model,
          _context,
          options,
        ) => {
          const first = ctx.host.resolveTurnRequest(options?.signal)
          const second = ctx.host.resolveTurnRequest(options?.signal)
          if (first !== undefined) observedTurns.push({ first, second, frozen: Object.isFrozen(first) })
          else statelessResolutions.push(first)
          const stream = createAssistantMessageEventStream()
          queueMicrotask(() => {
            const partial = makeAssistantReply(model.provider, model.id, '')
            stream.push({ type: 'start', partial })
            partial.content = [{ type: 'text', text: '' }]
            stream.push({ type: 'text_start', contentIndex: 0, partial })
            stream.push({ type: 'text_delta', contentIndex: 0, delta: 'hello', partial })
            stream.push({ type: 'text_end', contentIndex: 0, content: 'hello', partial })
            const doneMsg = makeAssistantReply(model.provider, model.id, 'hello')
            stream.push({ type: 'done', reason: 'stop', message: doneMsg })
            stream.end(doneMsg)
          })
          return stream
        })
        ctx.provider(provider, { executionMode: 'agent_turn', disableAutoCompaction: true })
      },
    })
    await kernel.start()

    // 1. Unknown/missing signal returns undefined.
    assert.equal(capturedResolve(undefined), undefined)
    assert.equal(capturedResolve(new AbortController().signal), undefined)

    // 2. Active turn on human root conversation populates full TurnRequestContext.
    const rootConv = await kernel.conversations.createConversation({
      title: 'root turn ctx',
      model: 'turn-ctx-drv/m1',
      cwd: dir,
    })
    await kernel.conversations.submitInput(rootConv.id, 'hi root')
    await kernel.conversations.waitForIdle(rootConv.id)

    assert.equal(observedTurns.length, 1)
    const rootObserved = observedTurns[0]!
    assert.equal(rootObserved.frozen, true, 'TurnRequestContext must be read-only (frozen)')
    assert.strictEqual(rootObserved.first, rootObserved.second, 'resolveTurnRequest must not consume-once')
    assert.equal(rootObserved.first?.conversationId, rootConv.id)
    assert.ok(Number.isSafeInteger(rootObserved.first?.taskId) && (rootObserved.first?.taskId ?? 0) > 0)
    assert.equal(rootObserved.first?.attempt, 1)
    assert.equal(rootObserved.first?.nodeId, 'local')
    assert.equal(rootObserved.first?.cwd, dir)
    assert.equal(rootObserved.first?.profileId, 'assistant')
    assert.equal(rootObserved.first?.parentConversationId, undefined)
    assert.equal(rootObserved.first?.ownedBy, 'human')
    assert.ok(streamEvents.some((e) => e.conversationId === rootConv.id && e.kind === 'request_start'))
    assert.ok(streamEvents.some((e) => e.conversationId === rootConv.id && e.kind === 'response_end'))

    // 3. Active turn on helmx-owned child conversation includes parentConversationId and ownedBy: 'helmx'.
    const childConv = await kernel.conversations.createConversation({
      title: 'child turn ctx',
      parentConversationId: rootConv.id,
      ownedBy: 'helmx',
      model: 'turn-ctx-drv/m1',
      cwd: dir,
    })
    await kernel.conversations.submitInput(childConv.id, 'hi child')
    await kernel.conversations.waitForIdle(childConv.id)

    assert.equal(observedTurns.length, 2)
    assert.equal(observedTurns[1]!.first?.conversationId, childConv.id)
    assert.equal(observedTurns[1]!.first?.parentConversationId, rootConv.id)
    assert.equal(observedTurns[1]!.first?.ownedBy, 'helmx')

    // 4. Stateless completeText on agent_turn model is intercepted BEFORE completeSimple with 409.
    await assertRejectsCode(
      () => capturedCompleteText({ conversationId: rootConv.id, systemPrompt: 'sys', text: 'ping' }),
      'stateless_completion_unsupported',
      409,
    )
    assert.equal(statelessResolutions.length, 0, 'completeText must intercept agent_turn before streamSimple')

    const customCodeProvider = fauxProvider({ provider: 'custom-code-drv', models: [{ id: 'm1' }] }).provider
    await kernel.models.registerRuntimeProvider(customCodeProvider, 'test:custom-code', {
      executionMode: 'agent_turn',
      statelessCompletionErrorCode: 'custom_stateless_unsupported',
    })
    await assertRejectsCode(
      () => capturedCompleteText({ model: 'custom-code-drv/m1', systemPrompt: 'sys', text: 'ping' }),
      'custom_stateless_unsupported',
      409,
    )

    let llmStatelessResolved: TurnRequestContext | undefined | 'unset' = 'unset'
    const llmProvider = makeTestProvider('llm-stateless', [makeCustomModel('llm-stateless', 'm1')], (
      model,
      _context,
      options,
    ) => {
      llmStatelessResolved = capturedResolve(options?.signal)
      const stream = createAssistantMessageEventStream()
      queueMicrotask(() => {
        const msg = makeAssistantReply(model.provider, model.id, 'llm-ok')
        stream.push({ type: 'start', partial: msg })
        stream.push({ type: 'done', reason: 'stop', message: msg })
        stream.end(msg)
      })
      return stream
    })
    await kernel.models.registerRuntimeProvider(llmProvider, 'test:llm-stateless')
    assert.equal(
      await capturedCompleteText({ model: 'llm-stateless/m1', systemPrompt: 'sys', text: 'ping' }),
      'llm-ok',
    )
    assert.equal(llmStatelessResolved, undefined, 'stateless completeText must never populate TurnRequestContext')

    const modelObj = kernel.models.models.getModel('turn-ctx-drv', 'm1')!
    await kernel.models.models.completeSimple(
      modelObj,
      { messages: [{ role: 'user', content: 'direct', timestamp: Date.now() }] },
      { signal: new AbortController().signal },
    )
    assert.equal(statelessResolutions.length, 1)
    assert.equal(statelessResolutions[0], undefined)

    // 5. Disabling the plugin invalidates stale resolveTurnRequest handles with 409 plugin_context_expired.
    await kernel.plugins.disable('test:turn-ctx', { force: true })
    assert.throws(
      () => capturedResolve(undefined),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_context_expired' && err.status === 409,
    )
  })

  it('forwards PluginProviderOptions through direct fauxProvider / PluginHost lifecycle cleanly', async (t) => {
    const kernel = await openTestRuntime(t, { useFaux: false, autoResume: false })
    const p = fauxProvider({ provider: 're-enable-drv', models: [{ id: 'm1' }] })
    p.setResponses([fauxAssistantMessage('ok')])
    await kernel.plugins.register({
      id: 'test:re-enable',
      definePlugin(ctx) {
        ctx.provider(p.provider, { executionMode: 'agent_turn', disableAutoCompaction: true })
      },
    })
    await kernel.start()
    assert.equal(kernel.models.executionModeOf('re-enable-drv'), 'agent_turn')
    await kernel.plugins.disable('test:re-enable')
    assert.equal(kernel.models.executionModeOf('re-enable-drv'), 'llm')
    await kernel.plugins.enable('test:re-enable')
    assert.equal(kernel.models.executionModeOf('re-enable-drv'), 'agent_turn')
    assert.deepEqual(kernel.models.listAutoCompactionDisabledModelRefs(), ['re-enable-drv/m1'])
  })
})
