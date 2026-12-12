/**
 * Integration tests for symmetric transient runtime model overrides (`setConversationRuntimeModel`)
 * and native one-turn `submitInput` (`POST /api/conversations/:id/input` & `core:conversations.send`)
 * overrides across real `KernelRuntime`, SQLite, `pi-durable`, `HookBridge`, and `faux` providers.
 */
import assert from 'node:assert/strict'
import { afterAll, beforeAll, describe, it, type TestContext } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, createProvider } from '@earendil-works/pi-ai/models'
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationSummary, ModelTiersCapability } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import type { KernelRuntime } from '../src/runtime/index.js'
import { getSdkConversation } from '../src/runtime/sdk-ids.js'
import { assertRejectsCode, deferred, useTempDir, waitFor } from './helpers.js'
import { apiCall } from './helpers/http-api.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

let savedModel: string | undefined
beforeAll(() => {
  savedModel = process.env['HELMX_MODEL']
  delete process.env['HELMX_MODEL']
})
afterAll(() => {
  if (savedModel === undefined) delete process.env['HELMX_MODEL']
  else process.env['HELMX_MODEL'] = savedModel
})

const FULL_THINKING_MAP = {
  off: null,
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

function makeFauxProviderWithThinking(
  providerId: string,
  modelSpecs: Array<{ id: string; name: string }>,
  thinkingMapFor: (modelId: string) => Record<string, string | null>,
) {
  const core = createFauxCore({ provider: providerId, models: modelSpecs })
  const provider = createProvider({
    id: core.provider,
    auth: { apiKey: { name: providerId, resolve: async () => ({ auth: {} }) } },
    models: core.models.map((m) => ({ ...m, reasoning: true, thinkingLevelMap: thinkingMapFor(m.id) })),
    api: {
      stream: core.stream as never,
      streamSimple: core.streamSimple as never,
      fetchDeferred: core.fetchDeferred as never,
      cancelDeferred: core.cancelDeferred as never,
    },
  })
  return { core, provider }
}

function buildFauxCatalog() {
  const { core, provider } = makeFauxProviderWithThinking(
    'faux',
    [
      { id: 'base', name: 'Base Model' },
      { id: 'alt', name: 'Alt Model' },
      { id: 'disabled-one', name: 'Disabled Model' },
    ],
    (id) => (id === 'base' ? { ...FULL_THINKING_MAP, xhigh: null, max: null } : FULL_THINKING_MAP),
  )
  const models = createModels()
  models.setProvider(provider)
  return { models, core, provider }
}

async function sdkAgent(kernel: KernelRuntime, id: number) {
  const harness = (kernel as unknown as { harness: Parameters<typeof getSdkConversation>[0] }).harness
  const conv = await getSdkConversation(harness, id, BACKGROUND_CONTEXT)
  assert.ok(conv)
  return conv.agent(BACKGROUND_CONTEXT)
}

async function openFixture(t: TestContext, dir?: string) {
  const { models, core } = buildFauxCatalog()
  const kernel = await openTestRuntime(t, {
    dir,
    prefix: 'helmx-runtime-override-',
    model: 'faux/base',
    models: models as never,
  })
  await kernel.models.setDefaultModel('faux/base', 'low')
  await kernel.models.setDisabledModels('faux', ['disabled-one'])
  await kernel.plugins.register({
    id: 'test:tiers',
    definePlugin(ctx) {
      ctx.provide<ModelTiersCapability>('helmx.model-tiers', {
        getTiers: () => ({
          deep: { model: 'faux/alt', thinkingLevel: 'max', description: 'Deep alt model' },
          disabled: { model: 'faux/disabled-one', thinkingLevel: 'high' },
        }),
      })
    },
  })
  return { kernel, core }
}

describe('transient setConversationRuntimeModel & one-turn submitInput overrides', () => {
  it('setConversationRuntimeModel switches concrete & tier targets symmetrically', async (t) => {
    const { kernel } = await openFixture(t)
    const conv = await kernel.conversations.createConversation({ title: 'runtime-switch', model: 'faux/base' })
    await kernel.conversations.updateConversation(conv.id, { thinkingLevel: 'low' })
    const baseline = kernel.conversations.getConversation(conv.id) as ConversationSummary & {
      thinkingLevelOverride?: string
    }
    assert.equal(baseline.model, 'faux/base')
    assert.equal(baseline.modelOverride, 'faux/base')
    assert.equal(baseline.thinkingLevel, 'low')
    assert.equal(baseline.thinkingLevelOverride, 'low')
    assert.equal(baseline.runtimeModelOverride, undefined)
    const seqBefore = baseline.stateChangeSeq

    // 1. Switch to tier/<id>
    const switchedTier = (await kernel.conversations.setConversationRuntimeModel(conv.id, {
      model: 'tier/deep',
    })) as ConversationSummary & { thinkingLevelOverride?: string }
    assert.equal(switchedTier.model, 'faux/alt')
    assert.equal(switchedTier.thinkingLevel, 'max')
    assert.equal(switchedTier.modelOverride, 'faux/base')
    assert.equal(switchedTier.thinkingLevelOverride, 'low')
    assert.equal(switchedTier.runtimeModelOverride, true)
    assert.equal(switchedTier.stateChangeSeq, seqBefore)
    assert.equal(switchedTier.effectiveModelRef, 'tier/deep')
    assert.equal(kernel.conversations.getConversation(conv.id).effectiveModelRef, 'tier/deep')
    const agentAfterTier = await sdkAgent(kernel, conv.id)
    assert.equal(`${agentAfterTier.model?.provider}/${agentAfterTier.model?.modelId}`, 'faux/alt')
    assert.equal(agentAfterTier.thinkingLevel, 'max')

    // 2. Switch concrete target with explicit thinkingLevel
    const switchedConcrete = await kernel.conversations.setConversationRuntimeModel(conv.id, {
      model: 'faux/alt',
      thinkingLevel: 'medium',
    })
    assert.equal(switchedConcrete.model, 'faux/alt')
    assert.equal(switchedConcrete.thinkingLevel, 'medium')
    assert.equal(switchedConcrete.runtimeModelOverride, true)
    assert.equal(switchedConcrete.stateChangeSeq, seqBefore)
    assert.equal(switchedConcrete.effectiveModelRef, undefined)
    assert.equal(kernel.conversations.getConversation(conv.id).effectiveModelRef, undefined)

    // 3. Rejects unknown / disabled targets honestly without mutating active state
    for (const [model, code, status] of [
      ['tier/missing', 'model_tier_not_found', 404],
      ['faux/missing', 'model_not_found', 404],
      ['tier/disabled', 'model_disabled', 409],
    ] as const) {
      await assertRejectsCode(() => kernel.conversations.setConversationRuntimeModel(conv.id, { model }), code, status)
    }

    // 4. Null restores baseline cleanly without bumping stateChangeSeq
    const restored = (await kernel.conversations.setConversationRuntimeModel(conv.id, null)) as ConversationSummary & {
      thinkingLevelOverride?: string
    }
    assert.equal(restored.model, 'faux/base')
    assert.equal(restored.thinkingLevel, 'low')
    assert.equal(restored.modelOverride, 'faux/base')
    assert.equal(restored.thinkingLevelOverride, 'low')
    assert.equal(restored.runtimeModelOverride, undefined)
    assert.equal(restored.stateChangeSeq, seqBefore)
    assert.equal(restored.effectiveModelRef, undefined)
    const agentRestored = await sdkAgent(kernel, conv.id)
    assert.equal(`${agentRestored.model?.provider}/${agentRestored.model?.modelId}`, 'faux/base')
    assert.equal(agentRestored.thinkingLevel, 'low')

    // 5. updateConversation & resetConversation clear active runtimeModelOverride
    await kernel.conversations.setConversationRuntimeModel(conv.id, { model: 'faux/alt', thinkingLevel: 'high' })
    assert.equal(kernel.conversations.getConversation(conv.id).runtimeModelOverride, true)
    const patched = await kernel.conversations.updateConversation(conv.id, { thinkingLevel: 'medium' })
    assert.equal(patched.runtimeModelOverride, undefined)
    assert.equal(patched.model, 'faux/base')
    assert.equal(patched.thinkingLevel, 'medium')

    await kernel.conversations.setConversationRuntimeModel(conv.id, { model: 'faux/alt', thinkingLevel: 'max' })
    const afterReset = await kernel.conversations.resetConversation(conv.id)
    assert.equal(afterReset.runtimeModelOverride, undefined)
    assert.equal(afterReset.model, 'faux/base')
    assert.equal(afterReset.thinkingLevel, 'medium')
    const agentAfterReset = await sdkAgent(kernel, conv.id)
    assert.equal(`${agentAfterReset.model?.provider}/${agentAfterReset.model?.modelId}`, 'faux/base')
    assert.equal(agentAfterReset.thinkingLevel, 'medium')
  })

  it('POST /api/conversations/:id/input one-turn tier override survives tool rounds & resets', async (t) => {
    const { kernel, core } = await openFixture(t)
    const conv = await kernel.conversations.createConversation({ title: 'one-turn-tool-round' })
    const seqBefore = kernel.conversations.getConversation(conv.id).stateChangeSeq

    const observedTurns: Array<{ model: string; thinking: string; runtimeOverride?: boolean }> = []
    await kernel.plugins.register({
      id: 'test:observer',
      definePlugin(ctx) {
        ctx.hook.onBeforeTurn((payload) => {
          observedTurns.push({
            model: payload.conversation.model,
            thinking: payload.conversation.thinkingLevel,
            runtimeOverride: payload.conversation.runtimeModelOverride,
          })
          return { action: 'continue' }
        })
      },
    })

    const toolStarted = deferred<void>()
    const releaseTool = deferred<void>()
    t.onTestFinished(() => releaseTool.resolve())
    await kernel.plugins.register({
      id: 'test:slow-tool',
      definePlugin(ctx) {
        ctx.tool({
          name: 'slow_probe',
          description: 'Waits for test gate',
          inputSchema: { type: 'object', additionalProperties: false },
          async execute() {
            toolStarted.resolve()
            await releaseTool.promise
            return { content: [{ type: 'text', text: 'probe-ok' }] }
          },
        })
      },
    })

    core.setResponses([
      fauxAssistantMessage([fauxToolCall('slow_probe', {})], { stopReason: 'toolUse' }),
      fauxAssistantMessage('turn-1-answer'),
      fauxAssistantMessage('turn-2-baseline-answer'),
    ])

    const httpRes = await apiCall(kernel, 'POST', `/api/conversations/${conv.id}/input`, {
      text: 'run with deep tier once',
      model: 'tier/deep',
    })
    assert.equal(httpRes.status, 202)
    await toolStarted.promise

    const midRun = kernel.conversations.getConversation(conv.id)
    assert.equal(midRun.model, 'faux/alt')
    assert.equal(midRun.thinkingLevel, 'max')
    assert.equal(midRun.runtimeModelOverride, true)

    await kernel.conversations.submitInput(conv.id, 'follow up on baseline', { whenBusy: 'followUp' })
    releaseTool.resolve()

    await kernel.conversations.waitForIdle(conv.id)
    await waitFor(
      () =>
        kernel.conversations.getConversation(conv.id).status === 'done' &&
        kernel.conversations.getConversation(conv.id).runtimeModelOverride === undefined,
    )

    assert.deepEqual(observedTurns, [
      { model: 'faux/alt', thinking: 'max', runtimeOverride: true },
      { model: 'faux/alt', thinking: 'max', runtimeOverride: true },
      { model: 'faux/base', thinking: 'low', runtimeOverride: undefined },
    ])

    const finalSummary = kernel.conversations.getConversation(conv.id)
    assert.equal(finalSummary.model, 'faux/base')
    assert.equal(finalSummary.thinkingLevel, 'low')
    assert.equal(finalSummary.runtimeModelOverride, undefined)
    assert.equal(finalSummary.modelOverride, undefined)
    assert.ok(finalSummary.stateChangeSeq >= seqBefore)
    const agent = await sdkAgent(kernel, conv.id)
    assert.equal(`${agent.model?.provider}/${agent.model?.modelId}`, 'faux/base')
    assert.equal(agent.thinkingLevel, 'low')
  })

  it('supports thinkingLevel-only override, pre-hook guards, hook block safety, rollback, abort/err', async (t) => {
    const { kernel, core } = await openFixture(t)
    const conv = await kernel.conversations.createConversation({ title: 'one-turn-guards' })

    let inputHookCount = 0
    let blockNextInput = false
    const observedThinking: string[] = []
    await kernel.plugins.register({
      id: 'test:guard-hooks',
      definePlugin(ctx) {
        ctx.hook.onInput(() => {
          inputHookCount += 1
          return blockNextInput ? { action: 'block', reason: 'blocked by policy' } : { action: 'continue' }
        })
        ctx.hook.onBeforeTurn((payload) => {
          observedThinking.push(`${payload.conversation.model}@${payload.conversation.thinkingLevel}`)
          return { action: 'continue' }
        })
      },
    })

    // 1. Pre-hook validation rejects disabled model BEFORE running input hooks
    await assertRejectsCode(
      () => kernel.conversations.submitInput(conv.id, 'bad model', { model: 'faux/disabled-one' }),
      'model_disabled',
      409,
    )
    assert.equal(inputHookCount, 0)
    assert.equal(kernel.conversations.getConversation(conv.id).runtimeModelOverride, undefined)

    // 2. input hook block leaves zero dirty runtimeModelOverride
    blockNextInput = true
    await assertRejectsCode(
      () => kernel.conversations.submitInput(conv.id, 'blocked', { model: 'faux/alt', thinkingLevel: 'high' }),
      'input_blocked',
    )
    blockNextInput = false
    assert.equal(inputHookCount, 1)
    assert.equal(kernel.conversations.getConversation(conv.id).runtimeModelOverride, undefined)
    assert.equal(kernel.conversations.getConversation(conv.id).model, 'faux/base')

    // 3. thinkingLevel-only override applies on top of baseline model and resets on run end
    core.setResponses([fauxAssistantMessage('thoughtful reply')])
    await kernel.conversations.submitInput(conv.id, 'think high once', { thinkingLevel: 'high' })
    await kernel.conversations.waitForIdle(conv.id)
    assert.deepEqual(observedThinking, ['faux/base@high'])
    assert.equal(kernel.conversations.getConversation(conv.id).model, 'faux/base')
    assert.equal(kernel.conversations.getConversation(conv.id).thinkingLevel, 'low')
    assert.equal(kernel.conversations.getConversation(conv.id).runtimeModelOverride, undefined)

    // 4. Busy guard rejects 409 conversation_busy BEFORE running input hooks when ask pending
    const pendingAskPromise = kernel.asks.createAsk({
      id: 'ask-busy-1',
      conversationId: conv.id,
      ownerPluginId: 'test:guard-hooks',
      title: 'Need confirmation',
      fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
      expectedStateSeq: kernel.conversations.getConversation(conv.id).stateChangeSeq,
    })
    await waitFor(() => kernel.conversations.getConversation(conv.id).status === 'blocked')
    const hooksBeforeAskBusy = inputHookCount
    await assertRejectsCode(
      () => kernel.conversations.submitInput(conv.id, 'while ask pending', { model: 'faux/alt' }),
      'conversation_busy',
      409,
    )
    assert.equal(inputHookCount, hooksBeforeAskBusy)
    await kernel.asks.cancelAsk('ask-busy-1', 'cancelled')
    await pendingAskPromise

    // 4b. Core action `core:conversations.send` forwards one-turn model + thinkingLevel
    const helmxConv = await kernel.conversations.createConversation({ title: 'action-send', ownedBy: 'helmx' })
    core.setResponses([fauxAssistantMessage('action-one-turn-ok')])
    const actionRes = await apiCall(kernel, 'POST', '/api/actions/core%3Aconversations/send', {
      input: {
        conversationId: helmxConv.id,
        text: 'via core action',
        model: 'tier/deep',
        thinkingLevel: 'high',
        wait: true,
      },
    })
    assert.equal(actionRes.status, 200)
    assert.equal(observedThinking.at(-1), 'faux/alt@high')
    await kernel.conversations.waitForIdle(helmxConv.id)
    assert.equal(kernel.conversations.getConversation(helmxConv.id).runtimeModelOverride, undefined)
    assert.equal(kernel.conversations.getConversation(helmxConv.id).model, 'faux/base')

    // 5. Failed turn resets runtimeModelOverride cleanly back to baseline
    core.setResponses([fauxAssistantMessage('err', { errorMessage: 'upstream down', stopReason: 'error' })])
    await kernel.conversations.submitInput(conv.id, 'failing one-turn', { model: 'faux/alt', thinkingLevel: 'max' })
    await kernel.conversations.waitForIdle(conv.id).catch(() => {})
    await waitFor(
      () =>
        kernel.conversations.getConversation(conv.id).status === 'error' &&
        kernel.conversations.getConversation(conv.id).runtimeModelOverride === undefined,
    )
    assert.equal(kernel.conversations.getConversation(conv.id).model, 'faux/base')
    assert.equal(kernel.conversations.getConversation(conv.id).thinkingLevel, 'low')

    // 6. Mid-turn abort resets runtimeModelOverride cleanly back to baseline
    const slowToolEntered = deferred<void>()
    await kernel.plugins.register({
      id: 'test:abort-tool',
      definePlugin(ctx) {
        ctx.tool({
          name: 'hang_until_abort',
          description: 'Waits for abort signal',
          inputSchema: { type: 'object', additionalProperties: false },
          async execute(_args, toolCtx) {
            slowToolEntered.resolve()
            await new Promise<void>((resolve) => {
              toolCtx.signal?.addEventListener('abort', () => resolve(), { once: true })
            })
            return { content: [{ type: 'text', text: 'aborted' }] }
          },
        })
      },
    })
    core.setResponses([fauxAssistantMessage([fauxToolCall('hang_until_abort', {})], { stopReason: 'toolUse' })])
    await kernel.conversations.submitInput(conv.id, 'abortable turn', { model: 'faux/alt', thinkingLevel: 'high' })
    await slowToolEntered.promise
    assert.equal(kernel.conversations.getConversation(conv.id).runtimeModelOverride, true)

    const hooksBeforeWorkingBusy = inputHookCount
    await assertRejectsCode(
      () => kernel.conversations.submitInput(conv.id, 'while working', { model: 'faux/alt' }),
      'conversation_busy',
      409,
    )
    assert.equal(inputHookCount, hooksBeforeWorkingBusy)

    await kernel.conversations.abortConversation(conv.id)
    await kernel.conversations.waitForIdle(conv.id).catch(() => {})
    assert.equal(kernel.conversations.getConversation(conv.id).runtimeModelOverride, undefined)
    assert.equal(kernel.conversations.getConversation(conv.id).model, 'faux/base')
    assert.equal(kernel.conversations.getConversation(conv.id).thinkingLevel, 'low')
    const agent = await sdkAgent(kernel, conv.id)
    assert.equal(`${agent.model?.provider}/${agent.model?.modelId}`, 'faux/base')
    assert.equal(agent.thinkingLevel, 'low')

    // 7. Dispatch error (invalid replaceFromEntryId) rolls back cleanly
    await assert.rejects(
      () => kernel.conversations.submitInput(conv.id, 'bad rewind', { model: 'faux/alt', replaceFromEntryId: 999999 }),
      (err: unknown) => err instanceof HelmxError,
    )
    assert.equal(kernel.conversations.getConversation(conv.id).runtimeModelOverride, undefined)
    assert.equal(kernel.conversations.getConversation(conv.id).model, 'faux/base')
  })

  it('cold restart re-aligns idle conversations whose transient SDK override was not persisted', async (t) => {
    const dir = await useTempDir(t, 'helmx-runtime-restart-')
    const kernel1 = await openRuntime(dir, { model: 'faux/base', models: buildFauxCatalog().models as never })
    let convId = 0
    try {
      await kernel1.models.setDefaultModel('faux/base', 'low')
      const conv = await kernel1.conversations.createConversation({ title: 'restart-align' })
      convId = conv.id
      const switched = await kernel1.conversations.setConversationRuntimeModel(convId, {
        model: 'faux/alt',
        thinkingLevel: 'max',
      })
      assert.equal(switched.runtimeModelOverride, true)
      assert.equal(switched.model, 'faux/alt')
    } finally {
      await kernel1.close()
    }

    const kernel2 = await openTestRuntime(t, { dir, model: 'faux/base', models: buildFauxCatalog().models as never })
    const recovered = kernel2.conversations.getConversation(convId)
    assert.equal(recovered.runtimeModelOverride, undefined)
    assert.equal(recovered.model, 'faux/base')
    assert.equal(recovered.thinkingLevel, 'low')
    const agent = await sdkAgent(kernel2, convId)
    assert.equal(`${agent.model?.provider}/${agent.model?.modelId}`, 'faux/base')
    assert.equal(agent.thinkingLevel, 'low')
  })
})

describe('symbolic effectiveModelRef, tier freezing & Profile/cold-restart alignment', () => {
  it('freezes tier/<id> on explicit writes while propagating Profile effectiveModelRef', async (t) => {
    const { models, core } = buildFauxCatalog()
    const kernel = await openTestRuntime(t, {
      prefix: 'helmx-effective-ref-',
      model: 'faux/base',
      models: models as never,
    })

    await kernel.plugins.register({
      id: 'test:plain-tiers',
      definePlugin(ctx) {
        ctx.provide<ModelTiersCapability>('helmx.model-tiers', {
          getTiers: () => ({ plain: { model: 'faux/alt', thinkingLevel: 'high' } }),
        })
      },
    })

    // 1. Direct conversation selection freezes tier/<id> -> concrete canonicalRef
    const humanTop = (await kernel.conversations.createConversation({
      title: 'human-plain',
      model: 'tier/plain',
    })) as ConversationSummary & { thinkingLevelOverride?: string }
    assert.equal(humanTop.model, 'faux/alt')
    assert.equal(humanTop.modelOverride, 'faux/alt')
    assert.equal(humanTop.effectiveModelRef, undefined)
    assert.equal(humanTop.thinkingLevel, 'high')
    assert.equal(humanTop.thinkingLevelOverride, 'high')

    const patchedToConcrete = (await kernel.conversations.updateConversation(humanTop.id, {
      model: 'faux/base',
      thinkingLevel: 'low',
    })) as ConversationSummary & { thinkingLevelOverride?: string }
    assert.equal(patchedToConcrete.model, 'faux/base')
    assert.equal(patchedToConcrete.modelOverride, 'faux/base')
    assert.equal(patchedToConcrete.effectiveModelRef, undefined)
    assert.equal(patchedToConcrete.thinkingLevel, 'low')
    assert.equal(patchedToConcrete.thinkingLevelOverride, 'low')

    const patchedBackToTier = (await kernel.conversations.updateConversation(humanTop.id, {
      model: 'tier/plain',
    })) as ConversationSummary & { thinkingLevelOverride?: string }
    assert.equal(patchedBackToTier.model, 'faux/alt')
    assert.equal(patchedBackToTier.modelOverride, 'faux/alt')
    assert.equal(patchedBackToTier.effectiveModelRef, undefined)
    assert.equal(patchedBackToTier.thinkingLevel, 'high')
    assert.equal(patchedBackToTier.thinkingLevelOverride, 'high')

    // 2. Child, helmx-owned, fork, and spawned fork freeze 'tier/plain' -> 'faux/alt'
    const child = await kernel.conversations.createConversation({
      title: 'child',
      parentConversationId: humanTop.id,
      model: 'tier/plain',
    })
    assert.equal(child.modelOverride, 'faux/alt')
    assert.equal(child.effectiveModelRef, undefined)

    const helmxTop = await kernel.conversations.createConversation({
      title: 'helmx-top',
      ownedBy: 'helmx',
      model: 'tier/plain',
    })
    assert.equal(helmxTop.modelOverride, 'faux/alt')
    assert.equal(helmxTop.effectiveModelRef, undefined)

    core.setResponses([fauxAssistantMessage('seed reply')])
    await kernel.conversations.submitInput(humanTop.id, 'seed turn')
    await kernel.conversations.waitForIdle(humanTop.id)
    const forked = await kernel.conversations.forkConversation(humanTop.id)
    assert.equal(forked.model, 'faux/alt')
    assert.equal(forked.modelOverride, 'faux/alt')
    assert.equal(forked.effectiveModelRef, undefined)

    core.setResponses([fauxAssistantMessage('child reply')])
    await kernel.agentSpawn.spawnAgent({ parentConversationId: humanTop.id, prompt: 'subtask', fork: true })
    const spawnedSummary = kernel.conversations
      .listConversations()
      .find((c) => c.parentConversationId === humanTop.id && c.ownedBy === 'helmx')
    assert.ok(spawnedSummary !== undefined)
    assert.equal(spawnedSummary.model, 'faux/alt')
    assert.equal(spawnedSummary.modelOverride, 'faux/alt')
    assert.equal(spawnedSummary.effectiveModelRef, undefined)

    // 3. Profile model switches between 'faux/alt' and 'tier/plain' propagate effectiveModelRef & emit upsert
    await kernel.services.profiles.save({ id: 'tier-prof', name: 'Tier Profile', model: 'faux/alt' })
    const inherited = await kernel.conversations.createConversation({ title: 'inherited', profileId: 'tier-prof' })
    assert.equal(inherited.effectiveModelRef, undefined)

    const upserts: ConversationSummary[] = []
    t.onTestFinished(
      kernel.events.subscribe((frame) => {
        if (
          frame.event.type === 'conversation.upsert' &&
          'conversation' in frame.event &&
          frame.event.conversation.id === inherited.id
        ) {
          upserts.push(frame.event.conversation)
        }
      }),
    )

    await kernel.services.profiles.save({ id: 'tier-prof', name: 'Tier Profile', model: 'tier/plain' })
    await kernel.conversations.alignProfileConversations('tier-prof')
    const afterProfileTier = kernel.conversations.getConversation(inherited.id)
    assert.equal(afterProfileTier.modelOverride, undefined)
    assert.equal(afterProfileTier.model, 'faux/alt')
    assert.equal(afterProfileTier.effectiveModelRef, 'tier/plain')
    assert.equal(upserts.at(-1)?.effectiveModelRef, 'tier/plain')

    await kernel.services.profiles.save({ id: 'tier-prof', name: 'Tier Profile', model: 'faux/alt' })
    await kernel.conversations.alignProfileConversations('tier-prof')
    assert.equal(kernel.conversations.getConversation(inherited.id).effectiveModelRef, undefined)
    assert.equal(upserts.at(-1)?.effectiveModelRef, undefined)
  })

  it('repopulates effectiveModelRef on cold restart without bumping stateChangeSeq', async (t) => {
    const dir = await useTempDir(t, 'helmx-effective-ref-boot-')
    const registerTiers = (kernel: KernelRuntime) =>
      kernel.plugins.register({
        id: 'test:boot-tiers',
        definePlugin(ctx) {
          ctx.provide<ModelTiersCapability>('helmx.model-tiers', {
            getTiers: () => ({ plain: { model: 'faux/base' } }),
          })
        },
      })

    let directId = 0
    let fromProfileId = 0
    let directSeq = 0
    let profileSeq = 0
    const kernel1 = await openRuntime(dir, { model: 'faux/base', models: buildFauxCatalog().models as never })
    try {
      await registerTiers(kernel1)
      await kernel1.services.profiles.save({ id: 'boot-prof', name: 'Boot Profile', model: 'tier/plain' })
      const direct = await kernel1.conversations.createConversation({ title: 'direct-plain', model: 'tier/plain' })
      const fromProfile = await kernel1.conversations.createConversation({
        title: 'profile-plain',
        profileId: 'boot-prof',
      })
      directId = direct.id
      fromProfileId = fromProfile.id
      directSeq = direct.stateChangeSeq
      profileSeq = fromProfile.stateChangeSeq
    } finally {
      await kernel1.close()
    }

    const kernel2 = await openTestRuntime(t, {
      dir,
      model: 'faux/base',
      models: buildFauxCatalog().models as never,
      autoResume: false,
    })
    await registerTiers(kernel2)
    await kernel2.start()

    const recoveredDirect = kernel2.conversations.getConversation(directId)
    const recoveredProfile = kernel2.conversations.getConversation(fromProfileId)
    assert.equal(recoveredDirect.modelOverride, 'faux/base')
    assert.equal(recoveredDirect.effectiveModelRef, undefined)
    assert.equal(recoveredDirect.stateChangeSeq, directSeq)
    assert.equal(recoveredProfile.effectiveModelRef, 'tier/plain')
    assert.equal(recoveredProfile.stateChangeSeq, profileSeq)
  })

  it('tier/model alignment, runtime switches, and metadata PATCH preserve updatedAt', async (t) => {
    const { kernel, core } = await openFixture(t)
    const store = (kernel as unknown as {
      store: { getConv(id: number): Record<string, unknown> | undefined; upsertConv(meta: Record<string, unknown>): void }
    }).store

    let tierListeners: Array<() => void> = []
    let mediumSupported = true
    const buildDynamicProvider = () =>
      makeFauxProviderWithThinking('dyn-cap', [{ id: 'glm-like', name: 'GLM Like' }], () => ({
        ...FULL_THINKING_MAP,
        medium: mediumSupported ? 'medium' : null,
        xhigh: null,
        max: null,
      })).provider

    const models = (kernel.models as unknown as { models: ReturnType<typeof createModels> }).models
    models.setProvider(buildDynamicProvider())

    await kernel.plugins.register({
      id: 'test:mutable-tiers',
      definePlugin(ctx) {
        ctx.provide<ModelTiersCapability>('helmx.model-tiers', {
          getTiers: () => ({ fast: { model: 'faux/base', thinkingLevel: 'low' } }),
          onChanged: (listener) => {
            tierListeners.push(listener)
            return () => { tierListeners = tierListeners.filter((fn) => fn !== listener) }
          },
        })
      },
    })

    await kernel.models.setDefaultModel('dyn-cap/glm-like', 'medium')
    const oldConv = await kernel.conversations.createConversation({ title: 'old-glm-thread', profileId: 'assistant' })
    assert.equal(oldConv.thinkingLevel, 'medium')
    const recentConv = await kernel.conversations.createConversation({
      title: 'recent-assistant-thread',
      profileId: 'assistant',
      model: 'faux/base',
    })

    store.upsertConv({ ...store.getConv(1)!, updatedAt: 500 })
    store.upsertConv({ ...store.getConv(oldConv.id)!, updatedAt: 1_000 })
    store.upsertConv({ ...store.getConv(recentConv.id)!, updatedAt: 5_000 })

    mediumSupported = false
    models.setProvider(buildDynamicProvider())
    const seqBeforeAlign = kernel.conversations.getConversation(oldConv.id).stateChangeSeq
    for (const notify of tierListeners) notify()
    await waitFor(() => kernel.conversations.getConversation(oldConv.id).thinkingLevel === 'high')

    const afterTierAlign = kernel.conversations.getConversation(oldConv.id)
    assert.equal(afterTierAlign.thinkingLevel, 'high')
    assert.ok(afterTierAlign.stateChangeSeq > seqBeforeAlign)
    assert.equal(afterTierAlign.updatedAt, 1_000)
    assert.equal(await kernel.triggers.resolveDefaultTriggerTarget(), recentConv.id)

    await kernel.services.profiles.save({ id: 'assistant', name: 'Assistant', thinkingLevel: 'low' })
    await kernel.conversations.alignProfileConversations('assistant')
    assert.equal(kernel.conversations.getConversation(oldConv.id).thinkingLevel, 'low')
    assert.equal(kernel.conversations.getConversation(oldConv.id).updatedAt, 1_000)

    await kernel.conversations.setConversationRuntimeModel(oldConv.id, { model: 'faux/alt', thinkingLevel: 'high' })
    assert.equal(kernel.conversations.getConversation(oldConv.id).updatedAt, 1_000)
    await kernel.conversations.setConversationRuntimeModel(oldConv.id, null)
    assert.equal(kernel.conversations.getConversation(oldConv.id).updatedAt, 1_000)

    await kernel.conversations.updateConversation(oldConv.id, { unread: false, pinned: true })
    await kernel.conversations.updateConversation(oldConv.id, { tags: ['helmx:archived'] })
    await kernel.conversations.updateConversation(oldConv.id, { tags: [], title: 'tidied-old-thread' })
    await kernel.conversations.updateConversation(oldConv.id, { model: 'faux/base', thinkingLevel: 'low' })
    assert.equal(kernel.conversations.getConversation(oldConv.id).updatedAt, 1_000)

    core.setResponses([fauxAssistantMessage('real turn reply')])
    await kernel.conversations.submitInput(oldConv.id, 'hello again')
    await kernel.conversations.waitForIdle(oldConv.id)
    assert.ok(kernel.conversations.getConversation(oldConv.id).updatedAt > 5_000)
  })

  it('cold restart defers alignment for unmounted plugin providers without superseding AskDoc', async (t) => {
    const dir = await useTempDir(t, 'helmx-cold-provider-align-')
    const registerClampingGatewayPlugin = async (kernel: KernelRuntime) => {
      const { provider } = makeFauxProviderWithThinking('dyn-magpie', [{ id: 'glm-5.4', name: 'GLM 5.4' }], () => ({
        ...FULL_THINKING_MAP,
        medium: null,
        xhigh: null,
        max: null,
      }))
      await kernel.plugins.register({ id: 'test:dyn-magpie', definePlugin(ctx) { ctx.provider(provider) } })
    }

    const openOpts = { useFaux: false, autoResume: false, nodeJoinGraceMs: 0, externalSkillRoots: [] as string[] }
    let convId = 0
    let declaredSeq = 0
    let seqBeforeRestart = 0
    const kernel1 = await openRuntime(dir, openOpts)
    try {
      await registerClampingGatewayPlugin(kernel1)
      await kernel1.start()
      await kernel1.models.setDefaultModel('dyn-magpie/glm-5.4', 'medium')

      const conv = await kernel1.conversations.createConversation({ title: 'clamped-conv' })
      convId = conv.id
      assert.equal(conv.model, 'dyn-magpie/glm-5.4')
      assert.equal(conv.thinkingLevel, 'high')

      const store1 = (
        kernel1 as unknown as {
          store: {
            getConv(id: number): Record<string, unknown> | undefined
            upsertConv(meta: Record<string, unknown>): void
          }
        }
      ).store
      store1.upsertConv({ ...store1.getConv(convId)!, updatedAt: 2_000 })

      declaredSeq = kernel1.conversations.getConversation(convId).stateChangeSeq
      let askUpserted = false
      const unsub1 = kernel1.events.subscribe((frame) => {
        if (frame.event.type === 'ask.upsert' && 'ask' in frame.event && frame.event.ask.conversationId === convId) {
          askUpserted = true
        }
      })
      void kernel1.asks
        .createAsk({
          id: 'ask-across-provider-boot',
          conversationId: convId,
          ownerPluginId: 'test:dyn-magpie',
          title: 'Approve deployment?',
          expectedStateSeq: declaredSeq,
          fields: [{ name: 'confirm', label: 'Confirm', type: 'confirm' }],
        })
        .catch(() => {})
      await waitFor(() => askUpserted)
      unsub1()

      store1.upsertConv({ ...store1.getConv(convId)!, updatedAt: 2_000 })
      seqBeforeRestart = kernel1.conversations.getConversation(convId).stateChangeSeq
    } finally {
      await kernel1.close()
    }

    const kernel2 = await openTestRuntime(t, { dir, ...openOpts })
    await registerClampingGatewayPlugin(kernel2)
    await kernel2.start()

    const recovered = kernel2.conversations.getConversation(convId)
    assert.equal(recovered.thinkingLevel, 'high')
    assert.equal(recovered.updatedAt, 2_000)
    assert.equal(recovered.stateChangeSeq, seqBeforeRestart)
    const settledAsk = await kernel2.asks.answerAsk('ask-across-provider-boot', { confirm: 'true' }, declaredSeq)
    assert.equal(settledAsk.status, 'answered')
  })

  it('submitInput with modelScope: session persists override, preserves CAS, rolls back on fail', async (t) => {
    const { kernel, core } = await openFixture(t)
    const observedModels: string[] = []
    let blockNextInput = false

    await kernel.plugins.register({
      id: 'test:session-scope-probe',
      definePlugin(ctx) {
        ctx.hook.onInput(() =>
          blockNextInput ? { action: 'block', reason: 'blocked by probe' } : { action: 'continue' },
        )
        ctx.hook.onBeforeTurn((payload) => {
          observedModels.push(`${payload.conversation.model}@${payload.conversation.thinkingLevel}`)
          return { action: 'continue' }
        })
      },
    })

    const conv = await kernel.conversations.createConversation({ title: 'session-scope' })
    assert.equal(conv.model, 'faux/base')
    assert.equal(conv.thinkingLevel, 'low')

    // 1. Validation
    await assertRejectsCode(
      () => kernel.conversations.submitInput(conv.id, 'no model', { modelScope: 'session' }),
      'validation_error',
      400,
    )
    await assertRejectsCode(
      () => kernel.conversations.submitInput(conv.id, 'bad scope', { model: 'faux/alt', modelScope: 'forever' as never }),
      'validation_error',
      400,
    )
    assert.equal(
      (await apiCall(kernel, 'POST', `/api/conversations/${conv.id}/input`, { text: 'missing', modelScope: 'session' }))
        .status,
      400,
    )

    // 2. Apply sticky transient override, then submit with modelScope: 'session'
    await kernel.conversations.setConversationRuntimeModel(conv.id, { model: 'faux/base', thinkingLevel: 'medium' })
    assert.equal(kernel.conversations.getConversation(conv.id).runtimeModelOverride, true)

    core.setResponses([fauxAssistantMessage('turn 1 ok'), fauxAssistantMessage('turn 2 ok')])
    await kernel.conversations.submitInput(conv.id, 'switch to alt persistently', {
      model: 'faux/alt',
      thinkingLevel: 'high',
      modelScope: 'session',
    })
    await kernel.conversations.waitForIdle(conv.id)

    const afterTurn1 = kernel.conversations.getConversation(conv.id)
    assert.equal(afterTurn1.model, 'faux/alt')
    assert.equal(afterTurn1.thinkingLevel, 'high')
    assert.equal(afterTurn1.modelOverride, 'faux/alt')
    assert.equal(afterTurn1.thinkingLevelOverride, 'high')
    assert.equal(afterTurn1.runtimeModelOverride, undefined)

    await kernel.conversations.submitInput(conv.id, 'follow-up turn')
    await kernel.conversations.waitForIdle(conv.id)
    assert.deepEqual(observedModels, ['faux/alt@high', 'faux/alt@high'])

    // 3. Dispatch failure & blocked input hook roll back cleanly
    await assert.rejects(
      () =>
        kernel.conversations.submitInput(conv.id, 'bad rewind', {
          model: 'faux/base',
          thinkingLevel: 'low',
          modelScope: 'session',
          replaceFromEntryId: 999999,
        }),
      (err: unknown) => err instanceof HelmxError,
    )
    const afterRewindFail = kernel.conversations.getConversation(conv.id)
    assert.equal(afterRewindFail.model, 'faux/alt')
    assert.equal(afterRewindFail.thinkingLevel, 'high')
    assert.equal(afterRewindFail.modelOverride, 'faux/alt')

    blockNextInput = true
    await assertRejectsCode(
      () =>
        kernel.conversations.submitInput(conv.id, 'blocked', {
          model: 'faux/base',
          thinkingLevel: 'low',
          modelScope: 'session',
        }),
      'input_blocked',
    )
    blockNextInput = false
    assert.equal(kernel.conversations.getConversation(conv.id).model, 'faux/alt')

    // 4. Busy guard rejects 409 conversation_busy when ask pending
    const pendingAsk = kernel.asks.createAsk({
      id: 'ask-session-scope-busy',
      conversationId: conv.id,
      ownerPluginId: 'test:session-scope-probe',
      title: 'Confirm',
      fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
      expectedStateSeq: kernel.conversations.getConversation(conv.id).stateChangeSeq,
    })
    await waitFor(() => kernel.conversations.getConversation(conv.id).status === 'blocked')
    await assertRejectsCode(
      () =>
        kernel.conversations.submitInput(conv.id, 'while ask pending', {
          model: 'faux/base',
          modelScope: 'session',
        }),
      'conversation_busy',
      409,
    )
    await kernel.asks.cancelAsk('ask-session-scope-busy', 'cancelled')
    await pendingAsk

    // 5. Guarded submission with expectedStateSeq CAS
    const helmxConv = await kernel.conversations.createConversation({ title: 'guarded-session', ownedBy: 'helmx' })
    const initialSeq = kernel.conversations.getConversation(helmxConv.id).stateChangeSeq
    await assert.rejects(
      () =>
        kernel.conversations.submitInputGuarded(
          helmxConv.id,
          'stale cas',
          { origin: 'agent', model: 'faux/alt', modelScope: 'session' },
          { expectedStateSeq: initialSeq + 99 },
        ),
      (err: unknown) => err instanceof HelmxError && err.status === 409,
    )

    core.setResponses([fauxAssistantMessage('guarded session ok')])
    await kernel.conversations.submitInputGuarded(
      helmxConv.id,
      'apply session via guarded',
      { origin: 'agent', model: 'tier/deep', modelScope: 'session' },
      { expectedStateSeq: initialSeq },
    )
    await kernel.conversations.waitForIdle(helmxConv.id)
    const guardedAfter = kernel.conversations.getConversation(helmxConv.id)
    assert.equal(guardedAfter.model, 'faux/alt')
    assert.equal(guardedAfter.thinkingLevel, 'max')
    assert.ok(guardedAfter.stateChangeSeq > initialSeq)
  })
})
