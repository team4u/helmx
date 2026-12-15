/** Thinking level resolution & capability clamping on model switches (real SQLite + pi-durable + faux). */
import assert from 'node:assert/strict'
import { it, type TestContext } from 'vitest'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { resolveInheritedModelAndThinking } from '../src/runtime/spawn-fork.js'
import {
  FULL_THINKING_MAP,
  assertThinking,
  createReasoningFauxProvider,
  installCleanModelEnv,
} from './helpers/conv-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

installCleanModelEnv()

async function openFixture(t: TestContext) {
  const models = createModels()
  const capA = createReasoningFauxProvider({
    provider: 'faux-cap-a',
    models: [{ id: 'model-a', reasoning: true, thinkingLevelMap: FULL_THINKING_MAP }],
  })
  const capB = createReasoningFauxProvider({
    provider: 'faux-cap-b',
    models: [{ id: 'model-b', reasoning: true, thinkingLevelMap: { ...FULL_THINKING_MAP, xhigh: null, max: null } }],
  })
  const legacyFaux = createReasoningFauxProvider({
    provider: 'faux-legacy',
    models: [{ id: 'legacy-1', reasoning: false }],
  })
  for (const p of [capA.provider, capB.provider, legacyFaux.provider]) models.setProvider(p)
  const kernel = await openTestRuntime(t, { prefix: 'helmx-thinking-clamp-', models: models as never })
  return { kernel, models, capA, capB, legacyFaux }
}

async function spawnForId(
  kernel: Awaited<ReturnType<typeof openFixture>>['kernel'],
  req: Omit<Parameters<Awaited<ReturnType<typeof openFixture>>['kernel']['agentSpawn']['spawnAgent']>[0], 'parentConversationId' | 'onResolved'>,
): Promise<number> {
  let childId = 0
  await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, ...req, onResolved: (info) => { childId = info.conversationId ?? 0 } })
  assert.ok(childId > 0)
  return childId
}

it('explicit override clamps while model stays; model switch without thinking change clears stale override', async (t) => {
  const { kernel } = await openFixture(t)
  await kernel.models.setDefaultModel('faux-cap-a/model-a')
  const conv = await kernel.conversations.createConversation()
  await kernel.conversations.updateConversation(conv.id, { thinkingLevel: 'max' })
  await assertThinking(kernel, conv.id, 'max', 'max')

  await kernel.conversations.updateConversation(conv.id, { title: 'Updated title' })
  await assertThinking(kernel, conv.id, 'max', 'max')

  await kernel.conversations.updateConversation(conv.id, { model: 'faux-cap-b/model-b' })
  await assertThinking(kernel, conv.id, '', undefined)
  await kernel.conversations.updateConversation(conv.id, { model: 'faux-cap-a/model-a' })
  await assertThinking(kernel, conv.id, '', undefined)

  await kernel.conversations.updateConversation(conv.id, { model: 'faux-cap-b/model-b', thinkingLevel: 'max' })
  await assertThinking(kernel, conv.id, 'high', 'high')
})

it('model switch clears old override so new model per-model default takes effect', async (t) => {
  const { kernel } = await openFixture(t)
  await kernel.models.setDefaultModel('faux-cap-a/model-a')
  await kernel.models.setModelThinkingDefault('faux-cap-b/model-b', 'minimal')
  const conv = await kernel.conversations.createConversation()
  await kernel.conversations.updateConversation(conv.id, { thinkingLevel: 'max' })
  await assertThinking(kernel, conv.id, 'max', 'max')

  await kernel.conversations.updateConversation(conv.id, { model: 'faux-cap-b/model-b' })
  await assertThinking(kernel, conv.id, 'minimal', undefined)
  await kernel.conversations.updateConversation(conv.id, { model: 'faux-cap-a/model-a' })
  await assertThinking(kernel, conv.id, '', undefined)
})

it('inheritance chain clamps on B and recovers on A; empty/off/unknown-capability contracts preserved', async (t) => {
  const { kernel } = await openFixture(t)
  await kernel.models.setDefaultModel('faux-cap-b/model-b', 'max')
  const conv = await kernel.conversations.createConversation()
  await assertThinking(kernel, conv.id, 'high', undefined)
  await kernel.conversations.updateConversation(conv.id, { model: 'faux-cap-a/model-a' })
  await assertThinking(kernel, conv.id, 'max', undefined)

  // Unconfigured ('') is not clamped to 'off'; explicit 'off' is not clamped up to 'minimal'.
  await kernel.models.setDefaultModel('faux-cap-b/model-b', '')
  const unconf = await kernel.conversations.createConversation()
  await assertThinking(kernel, unconf.id, '', undefined)
  await kernel.conversations.updateConversation(unconf.id, { thinkingLevel: 'off' })
  await assertThinking(kernel, unconf.id, 'off', 'off')
  await kernel.conversations.updateConversation(unconf.id, { thinkingLevel: '' })
  await assertThinking(kernel, unconf.id, '', undefined)

  // Unknown capability (default faux: reasoning: false, no map) passes through verbatim.
  await kernel.models.setDefaultModel('faux-legacy/legacy-1', 'max')
  const legacy = await kernel.conversations.createConversation()
  await assertThinking(kernel, legacy.id, 'max', undefined)
  await kernel.conversations.updateConversation(legacy.id, { thinkingLevel: 'xhigh' })
  await assertThinking(kernel, legacy.id, 'xhigh', 'xhigh')
})

it('Profile level and explicit override clamp on Profile model A->B alignment and Profile switches', async (t) => {
  const { kernel } = await openFixture(t)
  await kernel.models.setDefaultModel('faux-cap-a/model-a')
  await kernel.services.profiles.save({ id: 'expert', name: 'Expert', model: 'faux-cap-a/model-a', thinkingLevel: 'max' })
  const inherited = await kernel.conversations.createConversation({ profileId: 'expert' })
  await assertThinking(kernel, inherited.id, 'max', undefined)

  await kernel.services.profiles.save({ id: 'expert', name: 'Expert', model: 'faux-cap-b/model-b', thinkingLevel: 'max' })
  await kernel.conversations.alignProfileConversations('expert')
  await assertThinking(kernel, inherited.id, 'high', undefined)

  await kernel.services.profiles.save({ id: 'reviewer', name: 'Reviewer', model: 'faux-cap-a/model-a', thinkingLevel: 'high' })
  await kernel.conversations.updateConversation(inherited.id, { profileId: 'reviewer' })
  await assertThinking(kernel, inherited.id, 'high', undefined)

  // Explicit max override + Profile model A->B alignment clamps override/effective/SDK and persists.
  await kernel.services.profiles.save({ id: 'expert2', name: 'Expert2', model: 'faux-cap-a/model-a', thinkingLevel: 'medium' })
  const ov = await kernel.conversations.createConversation({ profileId: 'expert2' })
  await kernel.conversations.updateConversation(ov.id, { thinkingLevel: 'max' })
  await assertThinking(kernel, ov.id, 'max', 'max')

  await kernel.services.profiles.save({ id: 'expert2', name: 'Expert2', model: 'faux-cap-b/model-b', thinkingLevel: 'medium' })
  await kernel.conversations.alignProfileConversations('expert2')
  await assertThinking(kernel, ov.id, 'high', 'high')

  await kernel.conversations.updateConversation(ov.id, { title: 'Updated title' })
  await assertThinking(kernel, ov.id, 'high', 'high')
  await kernel.conversations.updateConversation(ov.id, { model: 'faux-cap-a/model-a' })
  await assertThinking(kernel, ov.id, 'medium', undefined)
})

it('spawn/resume clamping and tier preset clamping align between ConversationService and spawnAgent', async (t) => {
  const { kernel, models, capA, capB } = await openFixture(t)
  await kernel.models.setDefaultModel('faux-cap-a/model-a', 'low')
  capA.core.setResponses([fauxAssistantMessage('A done'), fauxAssistantMessage('A resume')])
  capB.core.setResponses([fauxAssistantMessage('B done'), fauxAssistantMessage('tier B done')])

  const childA = await spawnForId(kernel, { prompt: 'task A', model: 'faux-cap-a/model-a', effort: 'max' })
  await assertThinking(kernel, childA, 'max', 'max')

  const childB = await spawnForId(kernel, { prompt: 'task B', model: 'faux-cap-b/model-b', effort: 'max' })
  await assertThinking(kernel, childB, 'high', 'high')

  await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'resume A', resume: String(childB), model: 'faux-cap-a/model-a' })
  await assertThinking(kernel, childB, 'low', undefined)

  await kernel.models.setDefaultModel('faux-cap-a/model-a', 'medium')
  await kernel.plugins.register({
    id: 'test:tiers',
    definePlugin(ctx) {
      ctx.provide('helmx.model-tiers', { getTiers: () => ({ heavy: { model: 'faux-cap-b/model-b', thinkingLevel: 'max' } }) })
    },
  })
  const tierConv = await kernel.conversations.createConversation({ model: 'tier/heavy' })
  await assertThinking(kernel, tierConv.id, 'high', 'high')
  const tierChild = await spawnForId(kernel, { prompt: 'tier spawn', model: 'tier/heavy' })
  await assertThinking(kernel, tierChild, 'high', 'high')

  const fallback = resolveInheritedModelAndThinking({
    request: {},
    forkSameProfile: false,
    profile: { model: 'faux-cap-b/model-b', thinkingLevel: '' },
    parentSummary: undefined,
    defaultModel: () => ({ provider: 'faux-cap-a', modelId: 'model-a' }),
    defaultThinkingLevel: () => 'max',
    modelsForClamp: models,
  })
  assert.equal(fallback.thinkingLevel, 'high')
  assert.equal(fallback.thinkingLevelOverride, undefined)
})
