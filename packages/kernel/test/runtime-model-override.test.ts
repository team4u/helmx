/** Integration tests for transient `setConversationRuntimeModel`, one-turn/session `submitInput` overrides, and `effectiveModelRef` / tier freezing. */
import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'vitest'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type ConversationSummary, type ModelTierSpec, type ModelTiersCapability } from '@helmx/protocol'
import type { KernelRuntime } from '../src/runtime/index.js'
import { assertRejectsCode, deferred, useTempDir, waitFor } from './helpers.js'
import { FULL_THINKING_MAP, createReasoningFauxProvider, installCleanModelEnv, recordUpserts, sdkAgent } from './helpers/conv-fixture.js'
import { apiCall } from './helpers/http-api.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

installCleanModelEnv()

type ExtSummary = ConversationSummary & { thinkingLevelOverride?: string }
type RawStore = { getConv(id: number): Record<string, unknown> | undefined; upsertConv(meta: Record<string, unknown>): void }
const rawStore = (k: KernelRuntime) => (k as unknown as { store: RawStore }).store

const regTiers = (k: KernelRuntime, getTiers: () => Record<string, ModelTierSpec>, id = 'test:tiers', onChanged?: ModelTiersCapability['onChanged']) =>
  k.plugins.register({ id, definePlugin: (ctx) => { ctx.provide<ModelTiersCapability>('helmx.model-tiers', { getTiers, ...(onChanged ? { onChanged } : {}) }) } })

function buildFauxCatalog() {
  const { core, provider } = createReasoningFauxProvider({
    provider: 'faux',
    models: [
      { id: 'base', name: 'Base Model', reasoning: true, thinkingLevelMap: { ...FULL_THINKING_MAP, xhigh: null, max: null } },
      { id: 'alt', name: 'Alt Model', reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
      { id: 'disabled-one', name: 'Disabled Model', reasoning: true, thinkingLevelMap: FULL_THINKING_MAP },
    ],
  })
  const models = createModels()
  models.setProvider(provider)
  return { models, core, provider }
}

async function openFixture(t: TestContext, dir?: string) {
  const { models, core } = buildFauxCatalog()
  const kernel = await openTestRuntime(t, { dir, prefix: 'helmx-runtime-override-', model: 'faux/base', models: models as never })
  await kernel.models.setDefaultModel('faux/base', 'low')
  await kernel.models.setDisabledModels('faux', ['disabled-one'])
  await regTiers(kernel, () => ({
    deep: { model: 'faux/alt', thinkingLevel: 'max', description: 'Deep alt model' },
    disabled: { model: 'faux/disabled-one', thinkingLevel: 'high' },
  }))
  return { kernel, convs: kernel.conversations, core }
}

async function assertSdkState(kernel: KernelRuntime, id: number, model: string, thinking: string) {
  const agent = await sdkAgent(kernel, id)
  assert.deepEqual([`${agent.model?.provider}/${agent.model?.modelId}`, agent.thinkingLevel], [model, thinking])
}

function assertConvFields(s: ConversationSummary, expected: Partial<Record<keyof ExtSummary, unknown>>) {
  const actual: Record<string, unknown> = {}
  for (const k of Object.keys(expected)) actual[k] = (s as unknown as Record<string, unknown>)[k]
  assert.deepEqual(actual, expected)
}

async function withPendingAsk(kernel: KernelRuntime, convId: number, askId: string, ownerPluginId: string, fn: () => Promise<void>) {
  const pending = kernel.asks.createAsk({
    id: askId, conversationId: convId, ownerPluginId, title: 'Confirm',
    kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', title: 'OK' } } },
    expectedStateSeq: kernel.conversations.getConversation(convId).stateChangeSeq,
  })
  await waitFor(() => kernel.conversations.getConversation(convId).status === 'blocked')
  try { await fn() } finally { await kernel.asks.cancelAsk(askId, 'cancelled'); await pending }
}

describe('transient setConversationRuntimeModel & one-turn submitInput overrides', () => {
  it('setConversationRuntimeModel switches concrete & tier targets symmetrically', async (t) => {
    const { kernel, convs } = await openFixture(t)
    const conv = await convs.createConversation({ title: 'runtime-switch', model: 'faux/base' })
    await convs.updateConversation(conv.id, { thinkingLevel: 'low' })
    const baseline = convs.getConversation(conv.id)
    assertConvFields(baseline, { model: 'faux/base', modelOverride: 'faux/base', thinkingLevel: 'low', thinkingLevelOverride: 'low', runtimeModelOverride: undefined })
    const seqBefore = baseline.stateChangeSeq

    assertConvFields(await convs.setConversationRuntimeModel(conv.id, { model: 'tier/deep' }), {
      model: 'faux/alt', thinkingLevel: 'max', modelOverride: 'faux/base', thinkingLevelOverride: 'low',
      runtimeModelOverride: true, stateChangeSeq: seqBefore, effectiveModelRef: 'tier/deep',
    })
    assert.equal(convs.getConversation(conv.id).effectiveModelRef, 'tier/deep')
    await assertSdkState(kernel, conv.id, 'faux/alt', 'max')

    assertConvFields(await convs.setConversationRuntimeModel(conv.id, { model: 'faux/alt', thinkingLevel: 'medium' }), {
      model: 'faux/alt', thinkingLevel: 'medium', runtimeModelOverride: true, stateChangeSeq: seqBefore, effectiveModelRef: undefined,
    })
    assert.equal(convs.getConversation(conv.id).effectiveModelRef, undefined)

    for (const [model, code, status] of [
      ['tier/missing', 'model_tier_not_found', 404], ['faux/missing', 'model_not_found', 404], ['tier/disabled', 'model_disabled', 409],
    ] as const) await assertRejectsCode(() => convs.setConversationRuntimeModel(conv.id, { model }), code, status)

    assertConvFields(await convs.setConversationRuntimeModel(conv.id, null), {
      model: 'faux/base', thinkingLevel: 'low', modelOverride: 'faux/base', thinkingLevelOverride: 'low',
      runtimeModelOverride: undefined, stateChangeSeq: seqBefore, effectiveModelRef: undefined,
    })
    await assertSdkState(kernel, conv.id, 'faux/base', 'low')

    await convs.setConversationRuntimeModel(conv.id, { model: 'faux/alt', thinkingLevel: 'high' })
    assert.equal(convs.getConversation(conv.id).runtimeModelOverride, true)
    assertConvFields(await convs.updateConversation(conv.id, { thinkingLevel: 'medium' }), { runtimeModelOverride: undefined, model: 'faux/base', thinkingLevel: 'medium' })

    await convs.setConversationRuntimeModel(conv.id, { model: 'faux/alt', thinkingLevel: 'max' })
    assertConvFields(await convs.resetConversation(conv.id), { runtimeModelOverride: undefined, model: 'faux/base', thinkingLevel: 'medium' })
    await assertSdkState(kernel, conv.id, 'faux/base', 'medium')
  })

  it('POST /api/conversations/:id/input one-turn tier override survives tool rounds & resets', async (t) => {
    const { kernel, convs, core } = await openFixture(t)
    const conv = await convs.createConversation({ title: 'one-turn-tool-round' })
    const seqBefore = convs.getConversation(conv.id).stateChangeSeq

    const observedTurns: Array<{ model: string; thinking: string; runtimeOverride?: boolean }> = []
    const toolStarted = deferred<void>()
    const releaseTool = deferred<void>()
    t.onTestFinished(() => releaseTool.resolve())
    await kernel.plugins.register({
      id: 'test:observer-and-tool',
      definePlugin(ctx) {
        ctx.hook.onBeforeTurn((p) => { observedTurns.push({ model: p.conversation.model, thinking: p.conversation.thinkingLevel, runtimeOverride: p.conversation.runtimeModelOverride }); return { action: 'continue' } })
        ctx.tool({
          name: 'slow_probe', description: 'Waits for test gate', inputSchema: { type: 'object', additionalProperties: false },
          async execute() { toolStarted.resolve(); await releaseTool.promise; return { content: [{ type: 'text', text: 'probe-ok' }] } },
        })
      },
    })

    core.setResponses([fauxAssistantMessage([fauxToolCall('slow_probe', {})], { stopReason: 'toolUse' }), fauxAssistantMessage('turn-1-answer'), fauxAssistantMessage('turn-2-baseline-answer')])
    assert.equal((await apiCall(kernel, 'POST', `/api/conversations/${conv.id}/input`, { text: 'run with deep tier once', model: 'tier/deep' })).status, 202)
    await toolStarted.promise
    assertConvFields(convs.getConversation(conv.id), { model: 'faux/alt', thinkingLevel: 'max', runtimeModelOverride: true })

    await convs.submitInput(conv.id, 'follow up on baseline', { whenBusy: 'followUp' })
    releaseTool.resolve()
    await convs.waitForIdle(conv.id)
    await waitFor(() => convs.getConversation(conv.id).status === 'done' && convs.getConversation(conv.id).runtimeModelOverride === undefined)

    assert.deepEqual(observedTurns, [
      { model: 'faux/alt', thinking: 'max', runtimeOverride: true },
      { model: 'faux/alt', thinking: 'max', runtimeOverride: true },
      { model: 'faux/base', thinking: 'low', runtimeOverride: undefined },
    ])
    const finalSummary = convs.getConversation(conv.id)
    assertConvFields(finalSummary, { model: 'faux/base', thinkingLevel: 'low', runtimeModelOverride: undefined, modelOverride: undefined })
    assert.ok(finalSummary.stateChangeSeq >= seqBefore)
    await assertSdkState(kernel, conv.id, 'faux/base', 'low')
  })

  it('supports thinkingLevel-only override, pre-hook guards, hook block safety, rollback, abort/err', async (t) => {
    const { kernel, convs, core } = await openFixture(t)
    const conv = await convs.createConversation({ title: 'one-turn-guards' })
    let inputHookCount = 0
    let blockNextInput = false
    const observedThinking: string[] = []
    const slowToolEntered = deferred<void>()
    await kernel.plugins.register({
      id: 'test:guard-hooks',
      definePlugin(ctx) {
        ctx.hook.onInput(() => { inputHookCount += 1; return blockNextInput ? { action: 'block', reason: 'blocked by policy' } : { action: 'continue' } })
        ctx.hook.onBeforeTurn((p) => { observedThinking.push(`${p.conversation.model}@${p.conversation.thinkingLevel}`); return { action: 'continue' } })
        ctx.tool({
          name: 'hang_until_abort', description: 'Waits for abort', inputSchema: { type: 'object', additionalProperties: false },
          async execute(_a, tc) { slowToolEntered.resolve(); await new Promise<void>((r) => tc.signal?.addEventListener('abort', () => r(), { once: true })); return { content: [{ type: 'text', text: 'aborted' }] } },
        })
      },
    })

    await assertRejectsCode(() => convs.submitInput(conv.id, 'bad model', { model: 'faux/disabled-one' }), 'model_disabled', 409)
    assert.deepEqual([inputHookCount, convs.getConversation(conv.id).runtimeModelOverride], [0, undefined])

    blockNextInput = true
    await assertRejectsCode(() => convs.submitInput(conv.id, 'blocked', { model: 'faux/alt', thinkingLevel: 'high' }), 'input_blocked')
    blockNextInput = false
    assert.equal(inputHookCount, 1)
    assertConvFields(convs.getConversation(conv.id), { runtimeModelOverride: undefined, model: 'faux/base' })

    core.setResponses([fauxAssistantMessage('thoughtful reply')])
    await convs.submitInput(conv.id, 'think high once', { thinkingLevel: 'high' })
    await convs.waitForIdle(conv.id)
    assert.deepEqual(observedThinking, ['faux/base@high'])
    assertConvFields(convs.getConversation(conv.id), { model: 'faux/base', thinkingLevel: 'low', runtimeModelOverride: undefined })

    await withPendingAsk(kernel, conv.id, 'ask-busy-1', 'test:guard-hooks', async () => {
      const before = inputHookCount
      await assertRejectsCode(() => convs.submitInput(conv.id, 'while ask pending', { model: 'faux/alt' }), 'conversation_busy', 409)
      assert.equal(inputHookCount, before)
    })

    const helmxConv = await convs.createConversation({ title: 'action-send', ownedBy: 'helmx' })
    core.setResponses([fauxAssistantMessage('action-one-turn-ok')])
    const actionRes = await apiCall(kernel, 'POST', '/api/actions/core%3Aconversations/send', {
      input: { conversationId: helmxConv.id, text: 'via core action', model: 'tier/deep', thinkingLevel: 'high', wait: true },
    })
    assert.deepEqual([actionRes.status, observedThinking.at(-1)], [200, 'faux/alt@high'])
    await convs.waitForIdle(helmxConv.id)
    assertConvFields(convs.getConversation(helmxConv.id), { runtimeModelOverride: undefined, model: 'faux/base' })

    core.setResponses([fauxAssistantMessage('err', { errorMessage: 'upstream down', stopReason: 'error' })])
    await convs.submitInput(conv.id, 'failing one-turn', { model: 'faux/alt', thinkingLevel: 'max' })
    await convs.waitForIdle(conv.id).catch(() => {})
    await waitFor(() => convs.getConversation(conv.id).status === 'error' && convs.getConversation(conv.id).runtimeModelOverride === undefined)
    assertConvFields(convs.getConversation(conv.id), { model: 'faux/base', thinkingLevel: 'low' })

    core.setResponses([fauxAssistantMessage([fauxToolCall('hang_until_abort', {})], { stopReason: 'toolUse' })])
    await convs.submitInput(conv.id, 'abortable turn', { model: 'faux/alt', thinkingLevel: 'high' })
    await slowToolEntered.promise
    assert.equal(convs.getConversation(conv.id).runtimeModelOverride, true)
    const hooksBeforeWorking = inputHookCount
    await assertRejectsCode(() => convs.submitInput(conv.id, 'while working', { model: 'faux/alt' }), 'conversation_busy', 409)
    assert.equal(inputHookCount, hooksBeforeWorking)
    await convs.abortConversation(conv.id)
    await convs.waitForIdle(conv.id).catch(() => {})
    assertConvFields(convs.getConversation(conv.id), { runtimeModelOverride: undefined, model: 'faux/base', thinkingLevel: 'low' })
    await assertSdkState(kernel, conv.id, 'faux/base', 'low')

    await assert.rejects(() => convs.submitInput(conv.id, 'bad rewind', { model: 'faux/alt', replaceFromEntryId: 999999 }), (e: unknown) => e instanceof HelmxError)
    assertConvFields(convs.getConversation(conv.id), { runtimeModelOverride: undefined, model: 'faux/base' })
  })

  it('rejects a temporary model while stopped inputs remain queued, then sends after withdrawal', async (t) => {
    const { kernel, convs, core } = await openFixture(t)
    const { id } = await convs.createConversation({ title: 'stopped retained queue' })
    const started = deferred<void>()
    const release = deferred<void>()
    t.onTestFinished(() => release.resolve())
    const models: string[] = []
    core.setResponses([
      async (_context, options, _state, model) => {
        models.push(`${model.id}/${options?.reasoning}`)
        started.resolve()
        options?.signal?.addEventListener('abort', () => release.resolve(), { once: true })
        await release.promise
        return fauxAssistantMessage('stopped')
      },
      (_context, options, _state, model) => {
        models.push(`${model.id}/${options?.reasoning}`)
        return fauxAssistantMessage('temporary reply')
      },
    ])
    await convs.submitInput(id, 'initial')
    await started.promise
    const steer = await convs.submitInput(id, 'pending steer', { whenBusy: 'steer' })
    const follow = await convs.submitInput(id, 'pending follow-up', { whenBusy: 'followUp' })
    assert.ok(steer.status === 'accepted' && follow.status === 'accepted')
    await convs.abortConversation(id)
    await convs.waitForIdle(id)

    const preset = { model: 'faux/alt', thinkingLevel: 'max' }
    await assertRejectsCode(() => convs.submitInput(id, 'new draft', preset), 'conversation_busy', 409)
    await assertSdkState(kernel, id, 'faux/base', 'low')
    assert.equal(convs.getConversation(id).runtimeModelOverride, undefined)
    assert.equal((await convs.withdrawQueuedInput(id, { submissionId: steer.submissionId })).input?.text, 'pending steer')
    await assertRejectsCode(() => convs.submitInput(id, 'retry', { ...preset, modelScope: 'session' }), 'conversation_busy', 409)
    assert.equal((await convs.withdrawQueuedInput(id, { submissionId: follow.submissionId })).input?.text, 'pending follow-up')
    const upserts = recordUpserts(kernel, id)
    t.onTestFinished(upserts.stop)
    await convs.submitInput(id, 'new draft', preset)
    await convs.waitForIdle(id)
    const firstWorking = upserts.frames.find((frame) => frame.status === 'working')
    assert.deepEqual([firstWorking?.model, firstWorking?.thinkingLevel], ['faux/alt', 'max'])
    await assertSdkState(kernel, id, 'faux/base', 'low')
    assert.deepEqual(models, ['base/low', 'alt/max'])
  })

  it('cold restart re-aligns idle conversations whose transient SDK override was not persisted', async (t) => {
    const dir = useTempDir(t, 'helmx-runtime-restart-')
    const k1 = await openRuntime(dir, { model: 'faux/base', models: buildFauxCatalog().models as never })
    let convId = 0
    try {
      await k1.models.setDefaultModel('faux/base', 'low')
      convId = (await k1.conversations.createConversation({ title: 'restart-align' })).id
      assertConvFields(await k1.conversations.setConversationRuntimeModel(convId, { model: 'faux/alt', thinkingLevel: 'max' }), { runtimeModelOverride: true, model: 'faux/alt' })
    } finally { await k1.close() }
    const k2 = await openTestRuntime(t, { dir, model: 'faux/base', models: buildFauxCatalog().models as never })
    assertConvFields(k2.conversations.getConversation(convId), { runtimeModelOverride: undefined, model: 'faux/base', thinkingLevel: 'low' })
    await assertSdkState(k2, convId, 'faux/base', 'low')
  })
})

describe('symbolic effectiveModelRef, tier freezing & Profile/cold-restart alignment', () => {
  it('freezes tier/<id> on explicit writes while propagating Profile effectiveModelRef', async (t) => {
    const { models, core } = buildFauxCatalog()
    const kernel = await openTestRuntime(t, { prefix: 'helmx-effective-ref-', model: 'faux/base', models: models as never })
    const convs = kernel.conversations
    await regTiers(kernel, () => ({ plain: { model: 'faux/alt', thinkingLevel: 'high' } }), 'test:plain-tiers')

    const frozenAlt = { model: 'faux/alt', modelOverride: 'faux/alt', effectiveModelRef: undefined }
    const humanTop = await convs.createConversation({ title: 'human-plain', model: 'tier/plain' })
    assertConvFields(humanTop, { ...frozenAlt, thinkingLevel: 'high', thinkingLevelOverride: 'high' })
    assertConvFields(await convs.updateConversation(humanTop.id, { model: 'faux/base', thinkingLevel: 'low' }), { model: 'faux/base', modelOverride: 'faux/base', effectiveModelRef: undefined, thinkingLevel: 'low', thinkingLevelOverride: 'low' })
    assertConvFields(await convs.updateConversation(humanTop.id, { model: 'tier/plain' }), { ...frozenAlt, thinkingLevel: 'high', thinkingLevelOverride: 'high' })

    for (const c of [
      await convs.createConversation({ title: 'child', parentConversationId: humanTop.id, model: 'tier/plain' }),
      await convs.createConversation({ title: 'helmx-top', ownedBy: 'helmx', model: 'tier/plain' }),
    ]) assertConvFields(c, { modelOverride: 'faux/alt', effectiveModelRef: undefined })

    core.setResponses([fauxAssistantMessage('seed reply'), fauxAssistantMessage('child reply')])
    await convs.submitInput(humanTop.id, 'seed turn')
    await convs.waitForIdle(humanTop.id)
    assertConvFields(await convs.forkConversation(humanTop.id), frozenAlt)
    await kernel.agentSpawn.spawnAgent({ parentConversationId: humanTop.id, prompt: 'subtask', fork: true })
    assertConvFields(convs.listConversations().find((c) => c.parentConversationId === humanTop.id && c.ownedBy === 'helmx')!, frozenAlt)

    await kernel.services.profiles.save({ id: 'tier-prof', name: 'Tier Profile', model: 'faux/alt' })
    const inherited = await convs.createConversation({ title: 'inherited', profileId: 'tier-prof' })
    assert.equal(inherited.effectiveModelRef, undefined)
    const upserts = recordUpserts(kernel, inherited.id)
    t.onTestFinished(upserts.stop)

    for (const [model, expectedRef] of [['tier/plain', 'tier/plain'], ['faux/alt', undefined]] as const) {
      await kernel.services.profiles.save({ id: 'tier-prof', name: 'Tier Profile', model })
      await convs.alignProfileConversations('tier-prof')
      assertConvFields(convs.getConversation(inherited.id), { modelOverride: undefined, model: 'faux/alt', effectiveModelRef: expectedRef })
      assert.equal(upserts.frames.at(-1)?.effectiveModelRef, expectedRef)
    }
  })

  it('repopulates effectiveModelRef on cold restart without bumping stateChangeSeq', async (t) => {
    const dir = useTempDir(t, 'helmx-effective-ref-boot-')
    let directId = 0, fromProfileId = 0, directSeq = 0, profileSeq = 0
    const k1 = await openRuntime(dir, { model: 'faux/base', models: buildFauxCatalog().models as never })
    try {
      await regTiers(k1, () => ({ plain: { model: 'faux/base' } }), 'test:boot-tiers')
      await k1.services.profiles.save({ id: 'boot-prof', name: 'Boot Profile', model: 'tier/plain' })
      const direct = await k1.conversations.createConversation({ title: 'direct-plain', model: 'tier/plain' })
      const fromProfile = await k1.conversations.createConversation({ title: 'profile-plain', profileId: 'boot-prof' })
      ;[directId, fromProfileId, directSeq, profileSeq] = [direct.id, fromProfile.id, direct.stateChangeSeq, fromProfile.stateChangeSeq]
    } finally { await k1.close() }

    const k2 = await openTestRuntime(t, { dir, model: 'faux/base', models: buildFauxCatalog().models as never, autoResume: false })
    await regTiers(k2, () => ({ plain: { model: 'faux/base' } }), 'test:boot-tiers')
    await k2.start()
    assertConvFields(k2.conversations.getConversation(directId), { modelOverride: 'faux/base', effectiveModelRef: undefined, stateChangeSeq: directSeq })
    assertConvFields(k2.conversations.getConversation(fromProfileId), { effectiveModelRef: 'tier/plain', stateChangeSeq: profileSeq })
  })

  it('tier/model alignment, runtime switches, and metadata PATCH preserve updatedAt', async (t) => {
    const { kernel, convs, core } = await openFixture(t)
    const store = rawStore(kernel)
    let tierListeners: Array<() => void> = []
    let mediumSupported = true
    const buildDyn = () => createReasoningFauxProvider({
      provider: 'dyn-cap',
      models: [{ id: 'glm-like', name: 'GLM Like', reasoning: true, thinkingLevelMap: { ...FULL_THINKING_MAP, medium: mediumSupported ? 'medium' : null, xhigh: null, max: null } }],
    }).provider
    const models = (kernel.models as unknown as { models: ReturnType<typeof createModels> }).models
    models.setProvider(buildDyn())
    await regTiers(kernel, () => ({ fast: { model: 'faux/base', thinkingLevel: 'low' } }), 'test:mutable-tiers', (fn) => {
      tierListeners.push(fn); return () => { tierListeners = tierListeners.filter((x) => x !== fn) }
    })

    await kernel.models.setDefaultModel('dyn-cap/glm-like', 'medium')
    const oldConv = await convs.createConversation({ title: 'old-glm-thread', profileId: 'assistant' })
    assert.equal(oldConv.thinkingLevel, 'medium')
    const recentConv = await convs.createConversation({ title: 'recent-assistant-thread', profileId: 'assistant', model: 'faux/base' })
    for (const [id, ts] of [[1, 500], [oldConv.id, 1_000], [recentConv.id, 5_000]] as const) store.upsertConv({ ...store.getConv(id)!, updatedAt: ts })

    mediumSupported = false
    models.setProvider(buildDyn())
    const seqBefore = convs.getConversation(oldConv.id).stateChangeSeq
    for (const notify of tierListeners) notify()
    await waitFor(() => convs.getConversation(oldConv.id).thinkingLevel === 'high')

    const afterTier = convs.getConversation(oldConv.id)
    assert.ok(afterTier.stateChangeSeq > seqBefore)
    assert.deepEqual([afterTier.thinkingLevel, afterTier.updatedAt, await kernel.triggers.resolveDefaultTriggerTarget()], ['high', 1_000, recentConv.id])

    await kernel.services.profiles.save({ id: 'assistant', name: 'Assistant', thinkingLevel: 'low' })
    await convs.alignProfileConversations('assistant')
    assertConvFields(convs.getConversation(oldConv.id), { thinkingLevel: 'low', updatedAt: 1_000 })

    await convs.setConversationRuntimeModel(oldConv.id, { model: 'faux/alt', thinkingLevel: 'high' })
    assert.equal(convs.getConversation(oldConv.id).updatedAt, 1_000)
    await convs.setConversationRuntimeModel(oldConv.id, null)
    for (const patch of [{ unread: false, pinned: true }, { tags: ['helmx:archived'] }, { tags: [], title: 'tidied-old-thread' }, { model: 'faux/base', thinkingLevel: 'low' }]) {
      await convs.updateConversation(oldConv.id, patch)
    }
    assert.equal(convs.getConversation(oldConv.id).updatedAt, 1_000)

    core.setResponses([fauxAssistantMessage('real turn reply')])
    await convs.submitInput(oldConv.id, 'hello again')
    await convs.waitForIdle(oldConv.id)
    assert.ok(convs.getConversation(oldConv.id).updatedAt > 5_000)
  })

  it('cold restart defers alignment for unmounted plugin providers without superseding AskDoc', async (t) => {
    const dir = useTempDir(t, 'helmx-cold-provider-align-')
    const regDynPlugin = (k: KernelRuntime) => k.plugins.register({
      id: 'test:dyn-magpie',
      definePlugin(ctx) {
        ctx.provider(createReasoningFauxProvider({
          provider: 'dyn-magpie',
          models: [{ id: 'glm-5.4', name: 'GLM 5.4', reasoning: true, thinkingLevelMap: { ...FULL_THINKING_MAP, medium: null, xhigh: null, max: null } }],
        }).provider)
      },
    })
    const openOpts = { useFaux: false, autoResume: false, nodeJoinGraceMs: 0, externalSkillRoots: [] as string[] }
    let convId = 0, declaredSeq = 0, seqBeforeRestart = 0
    const k1 = await openRuntime(dir, openOpts)
    try {
      await regDynPlugin(k1)
      await k1.start()
      await k1.models.setDefaultModel('dyn-magpie/glm-5.4', 'medium')
      const conv = await k1.conversations.createConversation({ title: 'clamped-conv' })
      convId = conv.id
      assertConvFields(conv, { model: 'dyn-magpie/glm-5.4', thinkingLevel: 'high' })
      rawStore(k1).upsertConv({ ...rawStore(k1).getConv(convId)!, updatedAt: 2_000 })

      declaredSeq = k1.conversations.getConversation(convId).stateChangeSeq
      let askUpserted = false
      const unsub = k1.events.subscribe((f) => { if (f.event.type === 'ask.upsert' && 'ask' in f.event && f.event.ask.conversationId === convId) askUpserted = true })
      void k1.asks.createAsk({ id: 'ask-across-provider-boot', conversationId: convId, ownerPluginId: 'test:dyn-magpie', title: 'Approve?', expectedStateSeq: declaredSeq, kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { confirm: { type: 'boolean', title: 'Confirm' } } } }).catch(() => {})
      await waitFor(() => askUpserted)
      unsub()
      rawStore(k1).upsertConv({ ...rawStore(k1).getConv(convId)!, updatedAt: 2_000 })
      seqBeforeRestart = k1.conversations.getConversation(convId).stateChangeSeq
    } finally { await k1.close() }

    const k2 = await openTestRuntime(t, { dir, ...openOpts })
    await regDynPlugin(k2)
    await k2.start()
    assertConvFields(k2.conversations.getConversation(convId), { thinkingLevel: 'high', updatedAt: 2_000, stateChangeSeq: seqBeforeRestart })
    assert.equal((await k2.asks.answerAsk('ask-across-provider-boot', { answers: { confirm: true }, expectedStateSeq: declaredSeq })).status, 'answered')
  })

  it('submitInput with modelScope: session persists override, preserves CAS, rolls back on fail', async (t) => {
    const { kernel, convs, core } = await openFixture(t)
    const observedModels: string[] = []
    let blockNextInput = false
    await kernel.plugins.register({
      id: 'test:session-scope-probe',
      definePlugin(ctx) {
        ctx.hook.onInput(() => (blockNextInput ? { action: 'block', reason: 'blocked by probe' } : { action: 'continue' }))
        ctx.hook.onBeforeTurn((p) => { observedModels.push(`${p.conversation.model}@${p.conversation.thinkingLevel}`); return { action: 'continue' } })
      },
    })

    const conv = await convs.createConversation({ title: 'session-scope' })
    assertConvFields(conv, { model: 'faux/base', thinkingLevel: 'low' })
    for (const opts of [{ modelScope: 'session' as const }, { model: 'faux/alt', modelScope: 'forever' as never }]) {
      await assertRejectsCode(() => convs.submitInput(conv.id, 'bad', opts), 'validation_error', 400)
    }
    assert.equal((await apiCall(kernel, 'POST', `/api/conversations/${conv.id}/input`, { text: 'missing', modelScope: 'session' })).status, 400)

    await convs.setConversationRuntimeModel(conv.id, { model: 'faux/base', thinkingLevel: 'medium' })
    assert.equal(convs.getConversation(conv.id).runtimeModelOverride, true)
    core.setResponses([fauxAssistantMessage('turn 1 ok'), fauxAssistantMessage('turn 2 ok')])
    await convs.submitInput(conv.id, 'switch to alt persistently', { model: 'faux/alt', thinkingLevel: 'high', modelScope: 'session' })
    await convs.waitForIdle(conv.id)
    assertConvFields(convs.getConversation(conv.id), { model: 'faux/alt', thinkingLevel: 'high', modelOverride: 'faux/alt', thinkingLevelOverride: 'high', runtimeModelOverride: undefined })

    await convs.submitInput(conv.id, 'follow-up turn')
    await convs.waitForIdle(conv.id)
    assert.deepEqual(observedModels, ['faux/alt@high', 'faux/alt@high'])

    await assert.rejects(() => convs.submitInput(conv.id, 'bad rewind', { model: 'faux/base', thinkingLevel: 'low', modelScope: 'session', replaceFromEntryId: 999999 }), (e: unknown) => e instanceof HelmxError)
    assertConvFields(convs.getConversation(conv.id), { model: 'faux/alt', thinkingLevel: 'high', modelOverride: 'faux/alt' })
    blockNextInput = true
    await assertRejectsCode(() => convs.submitInput(conv.id, 'blocked', { model: 'faux/base', thinkingLevel: 'low', modelScope: 'session' }), 'input_blocked')
    blockNextInput = false
    assert.equal(convs.getConversation(conv.id).model, 'faux/alt')

    await withPendingAsk(kernel, conv.id, 'ask-session-scope-busy', 'test:session-scope-probe', async () => {
      await assertRejectsCode(() => convs.submitInput(conv.id, 'while ask pending', { model: 'faux/base', modelScope: 'session' }), 'conversation_busy', 409)
    })

    const helmxConv = await convs.createConversation({ title: 'guarded-session', ownedBy: 'helmx' })
    const initialSeq = convs.getConversation(helmxConv.id).stateChangeSeq
    await assert.rejects(
      () => convs.submitInputGuarded(helmxConv.id, 'stale cas', { origin: 'agent', model: 'faux/alt', modelScope: 'session' }, { expectedStateSeq: initialSeq + 99 }),
      (e: unknown) => e instanceof HelmxError && e.status === 409,
    )
    core.setResponses([fauxAssistantMessage('guarded session ok')])
    await convs.submitInputGuarded(helmxConv.id, 'apply session via guarded', { origin: 'agent', model: 'tier/deep', modelScope: 'session' }, { expectedStateSeq: initialSeq })
    await convs.waitForIdle(helmxConv.id)
    const guardedAfter = convs.getConversation(helmxConv.id)
    assertConvFields(guardedAfter, { model: 'faux/alt', thinkingLevel: 'max' })
    assert.ok(guardedAfter.stateChangeSeq > initialSeq)
  })
})
