/**
 * builtin:tiers unit & real createHelmx integration tests:
 * - Pure validation, tier reference protection, and `<available_model_tiers>` catalog rendering;
 * - Actions: list / set / remove / replace / save_template / apply_template / delete_template;
 * - `before_turn` injection (usable tiers only, zero injection when empty or `autoInjectCatalog: false`);
 * - Real kernel integration:
 *   - Reserved `tier` provider namespace enforcement across providers, filter, and modelThinkingLevels;
 *   - `createConversation` & `updateConversation` one-shot dereference & freeze (Prompt Cache & disable safety);
 *   - Symbolic inheritance (`defaultModel` / `Profile.model` -> `tier/<id>`) auto-realigns on template switch;
 *   - Thinking precedence (`effort > tier.thinkingLevel > modelThinkingLevels > Profile > global`);
 *   - Native `spawnAgent` (normal & `fork: true`) tier resolution, freeze, `404 model_tier_not_found`, `409 model_disabled`;
 *   - `completeConversationText` & `wrapModelsForCompaction` tier dereferencing;
 *   - `inUse()` disable protection (`409 plugin_in_use`) + clean unmount on disable (managed skill vanishes, frozen convs keep working).
 */
import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type ModelCatalog, type Profile } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createHelmx } from '../../hub/src/app.js'
import { wrapModelsForCompaction } from '@helmx/kernel/testing'
import { MODEL_TIERS_SKILL_ID, TIERS_PLUGIN_ID, TIERS_STATE_DOC, createTiersPlugin } from '../src/tiers.js'
import { assertConcreteModelRef, assertTierId, normalizeTierSpec, renderModelTiersCatalogSection } from '../src/tiers/validation.js'
import { getStarterTierPresets } from '../src/tiers/client/models.js'
import {
  MemoryDocStore,
  MemoryKvStore,
  assertRejectsCode,
  cleanupDir,
  makeConversationSummary,
  makeFauxProvider,
  makeTempDir,
  type FauxProviderHandle,
} from './helpers/plugin-test-env.js'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createEnvFabric } from '@helmx/envfabric'

const makeMultiModelFaux = (): FauxProviderHandle =>
  makeFauxProvider({
    models: [
      { id: 'fast', name: 'Fast', reasoning: true },
      { id: 'workhorse', name: 'Workhorse', reasoning: true },
      { id: 'flagship', name: 'Flagship', reasoning: true },
    ],
  })

async function waitTurnSettle(kernel: KernelRuntime, cid: number, prevSeq: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const snap = kernel.conversations.getConversation(cid)
    if (snap.completionSeq > prevSeq && snap.status !== 'working') return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`timed out waiting for conv ${cid}`)
}

const invokeTier = <T = unknown>(kernel: KernelRuntime, action: string, input: Record<string, unknown> = {}) =>
  kernel.plugins.invokeAction(TIERS_PLUGIN_ID, action, input) as Promise<T>

const runBeforeTurn = (kernel: KernelRuntime, convId: number) =>
  kernel.plugins.runHook('before_turn', {
    conversation: kernel.conversations.getConversation(convId),
    inputs: [],
    sections: [],
    tools: [],
    messages: [],
  })

async function openHelmxEnv(options: { defaultModel?: string } = {}) {
  const dataDir = await makeTempDir('helmx-tiers-it-')
  const faux = makeMultiModelFaux()
  const app = await createHelmx({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: dataDir,
    model: options.defaultModel ?? 'faux/workhorse',
    providers: [faux.provider],
  })
  return {
    dataDir,
    faux,
    app,
    async close() {
      await app.close().catch(() => {})
      await cleanupDir(dataDir)
    },
  }
}

let sharedEnv!: Awaited<ReturnType<typeof openHelmxEnv>>
beforeAll(async () => { sharedEnv = await openHelmxEnv() })
afterAll(async () => { await sharedEnv?.close() })

async function openColdRestartTiersKernel(
  dataDir: string,
  faux: FauxProviderHandle,
  options: { autoStart?: boolean } = {},
): Promise<KernelRuntime> {
  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: dataDir,
    providers: [faux.provider],
    autoResume: false,
  })
  try {
    await kernel.plugins.register(createTiersPlugin())
    if (options.autoStart !== false) await kernel.start()
    return kernel
  } catch (err) {
    await kernel.close().catch(() => {})
    throw err
  }
}

const isValidationError = (e: unknown): boolean => e instanceof HelmxError && e.code === 'validation_error'

test.each<[string, () => unknown]>([
  ['uppercase ID', () => assertTierId('BadUpper')],
  ['prefixed ID', () => assertTierId('tier/coder')],
  ['recursive tier target', () => assertConcreteModelRef('tier/scout')],
  ['model without slash', () => assertConcreteModelRef('no-slash')],
  ['invalid thinkingLevel', () => normalizeTierSpec({ model: 'faux/fast', thinkingLevel: 'bogus' })],
  ['overlong description', () => normalizeTierSpec({ model: 'faux/fast', description: 'x'.repeat(241) })],
  ['unsupported extraField', () => normalizeTierSpec({ model: 'faux/flagship', extraField: 'unsupported' })],
  ['unsupported thinkingLevels', () => normalizeTierSpec({ model: 'faux/flagship', thinkingLevels: ['high'] })],
])('validation: rejects %s', (_label, fn) => {
  assert.throws(fn, isValidationError)
})

test('starter tier descriptions express capability and cost without assigning task ownership', () => {
  const zhPresets = getStarterTierPresets('zh-CN')
  const enPresets = getStarterTierPresets('en')
  const descriptions = [...zhPresets, ...enPresets].map((preset) => preset.description)
  const joined = descriptions.join(' | ')

  assert.equal(zhPresets.length, 5)
  assert.equal(enPresets.length, 5)
  assert.ok(descriptions.every((description) => description !== undefined && description.length > 0))
  assert.doesNotMatch(joined, /首选|禁止用于|勿用|升级攻坚|仅在.*调用|default engineering workhorse|default implementation|first-step escalation|use selectively at review gates/)
  assert.match(zhPresets.find((preset) => preset.id === 'scout')!.description!, /检索.*吞吐高.*单位调用成本低/)
  assert.match(zhPresets.find((preset) => preset.id === 'coder')!.description!, /方案明确.*能力与成本较均衡/)
  assert.match(zhPresets.find((preset) => preset.id === 'architect')!.description!, /复杂架构分析.*调用成本高/)
})

test('validation: valid IDs and <available_model_tiers> catalog rendering', () => {
  assert.equal(assertTierId('coder'), 'coder')
  assert.equal(assertTierId('senior_2-a'), 'senior_2-a')
  const xml = renderModelTiersCatalogSection([
    { id: 'scout', model: 'faux/fast', thinkingLevel: 'low', description: 'Fast search', available: true },
    { id: 'broken', model: 'faux/missing', description: 'Should be hidden', available: false },
    { id: 'muted', model: 'faux/workhorse', description: 'Disabled', available: true, disabled: true },
  ])
  assert.ok(xml !== undefined)
  assert.match(xml, /<tier id="tier\/scout" effort="low">Fast search<\/tier>/)
  assert.match(xml, /never agentType or profileId/)
  assert.match(xml, /describe model capability and cost, not task ownership/)
  assert.match(xml, /decide whether to delegate independently/)
  assert.match(xml, /Do not delegate solely because another tier is a better fit/)
  assert.doesNotMatch(xml, /Divide & Conquer|Explore -> Decide -> Implement/)
  assert.doesNotMatch(xml, /tier\/broken/)
  assert.doesNotMatch(xml, /tier\/muted/)
  assert.equal(renderModelTiersCatalogSection([{ id: 'x', model: 'faux/fast', available: false }]), undefined)
})

test('integration: default enabled, managed skill, reserved namespace, CRUD actions, templates, and before_turn catalog', async () => {
  const { app: { kernel }, faux } = sharedEnv
  const summary = kernel.plugins.list().find((p) => p.id === TIERS_PLUGIN_ID)
  assert.ok(summary && summary.enabled, 'builtin:tiers must be registered and enabled by default')
  const skills = await kernel.skills.list()
  assert.ok(skills.some((s) => s.id === MODEL_TIERS_SKILL_ID && s.managedByPlugin === TIERS_PLUGIN_ID))
  const modelTiersSkill = await kernel.skills.readFile(MODEL_TIERS_SKILL_ID)
  assert.match(modelTiersSkill, /A tier describes model capability and cost; it does not decide who owns or performs a task/)
  assert.match(modelTiersSkill, /Only create another agent when the task independently warrants delegation/)
  assert.match(modelTiersSkill, /selecting or configuring semantic model tiers.*independently warranted/)
  assert.doesNotMatch(modelTiersSkill, /### 1\. Divide & Conquer/)
  const managerMod = await kernel.plugins.getClientModule(TIERS_PLUGIN_ID, 'manager.tsx')
  assert.match(managerMod.code, /TiersManagerScreen/)
  assert.doesNotMatch(managerMod.code, /TiersSettingsPanel/)
  const settingsMod = await kernel.plugins.getClientModule(TIERS_PLUGIN_ID, 'settings.tsx')
  assert.match(settingsMod.code, /TiersSettingsPanel/)
  assert.doesNotMatch(settingsMod.code, /TiersManagerScreen/)

  assert.deepEqual(kernel.plugins.getPublicDoc(TIERS_PLUGIN_ID, TIERS_STATE_DOC).value, { tiers: {}, templates: {} })
  assert.ok(kernel.plugins.listPublicDocs().some((d) => d.pluginId === TIERS_PLUGIN_ID && d.name === TIERS_STATE_DOC))
  assert.equal((await kernel.models.listModels()).modelTiers, undefined)

  const replaceManifest = kernel.plugins.listActions().find((a) => a.pluginId === TIERS_PLUGIN_ID && a.id === 'replace')
  assert.equal(replaceManifest?.visibility, 'ui')
  await assertRejectsCode(
    () => kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'replace', { tiers: {} }, {}, { surface: 'run_action' }),
    'action_visibility_forbidden',
  )

  await assertRejectsCode(() => kernel.models.setDisabledModels('tier', ['scout']), 'validation_error')
  await assertRejectsCode(() => kernel.models.setModelThinkingDefault('tier/scout', 'high'), 'validation_error')
  await assert.rejects(
    () => kernel.providers.save([{ id: 'tier', protocol: 'openai', baseUrl: 'http://127.0.0.1:9999', models: ['x'], enabled: true }]),
    /reserved/,
  )

  for (const tier of [
    { id: 'scout', model: 'faux/fast', thinkingLevel: 'low', description: 'Fast read-only scouting' },
    { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', description: 'Mainline coding' },
    { id: 'architect', model: 'faux/flagship', thinkingLevel: 'xhigh', description: 'Architecture decisions only' },
  ]) {
    await invokeTier(kernel, 'set', tier)
  }

  const cat = await kernel.models.listModels()
  assert.deepEqual(
    cat.modelTiers?.map((t) => ({ id: t.id, model: t.model, thinkingLevel: t.thinkingLevel, available: t.available })),
    [
      { id: 'scout', model: 'faux/fast', thinkingLevel: 'low', available: true },
      { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', available: true },
      { id: 'architect', model: 'faux/flagship', thinkingLevel: 'xhigh', available: true },
    ],
  )

  await invokeTier(kernel, 'save_template', { id: 'flagship-3', name: 'Flagship 3-tier', description: 'Full power roster' })
  await invokeTier(kernel, 'save_template', {
    id: 'budget-2',
    name: 'Budget 2-tier',
    tiers: {
      scout: { model: 'faux/fast', thinkingLevel: 'low', description: 'Fast scout' },
      coder: { model: 'faux/fast', thinkingLevel: 'high', description: 'Budget coder' },
    },
  })
  const applied = await invokeTier<{ tiers: Array<{ id: string; model: string }>; activeTemplate?: string }>(kernel, 'apply_template', { id: 'budget-2' })
  assert.equal(applied.activeTemplate, 'budget-2')
  assert.deepEqual(applied.tiers.map((t) => ({ id: t.id, model: t.model })), [
    { id: 'scout', model: 'faux/fast' },
    { id: 'coder', model: 'faux/fast' },
  ])
  const afterApplyDoc = kernel.plugins.getPublicDoc(TIERS_PLUGIN_ID, TIERS_STATE_DOC).value as {
    activeTemplate?: string
    tiers: Record<string, { model: string }>
    templates: Record<string, unknown>
  }
  assert.equal(afterApplyDoc.activeTemplate, 'budget-2')
  assert.equal(afterApplyDoc.tiers['coder']?.model, 'faux/fast')
  assert.ok('flagship-3' in afterApplyDoc.templates && 'budget-2' in afterApplyDoc.templates)

  await invokeTier(kernel, 'apply_template', { id: 'flagship-3' })
  const conv = await kernel.conversations.createConversation({ title: 'prompt-check' })
  const seqBefore = kernel.conversations.getConversation(conv.id).completionSeq
  faux.setResponses([fauxAssistantMessage('ok')])
  await kernel.conversations.submitInput(conv.id, 'hello')
  await waitTurnSettle(kernel, conv.id, seqBefore)

  const hookRes = await runBeforeTurn(kernel, conv.id)
  assert.equal(hookRes.action, 'transform')
  const tierSection = hookRes.value.sections.find((s) => s.id === 'tiers.catalog')
  assert.ok(tierSection)
  assert.match(tierSection.text, /tier\/architect/)
  assert.match(tierSection.text, /effort="xhigh"/)

  await kernel.plugins.setConfig(TIERS_PLUGIN_ID, { autoInjectCatalog: false })
  const hookOff = await runBeforeTurn(kernel, conv.id)
  assert.equal((hookOff.action === 'transform' ? hookOff.value.sections : []).some((s) => s.id === 'tiers.catalog'), false)

  const delRes = await invokeTier<{ deleted: string; templates: Array<{ id: string }> }>(kernel, 'delete_template', { id: 'budget-2' })
  assert.equal(delRes.deleted, 'budget-2')
  assert.equal(delRes.templates.some((t) => t.id === 'budget-2'), false)
  await kernel.plugins.setConfig(TIERS_PLUGIN_ID, { autoInjectCatalog: true })
})

test('integration: freeze-on-create, thinking precedence, symbolic inheritance, spawnAgent/fork, completeText, compaction, and inUse disable guard', async () => {
  const { app: { kernel }, faux } = sharedEnv
  await kernel.models.setModelThinkingDefault('faux/workhorse', 'low')
  await invokeTier(kernel, 'replace', {
    tiers: {
      scout: { model: 'faux/fast', thinkingLevel: 'low', description: 'Fast' },
      coder: { model: 'faux/workhorse', thinkingLevel: 'medium', description: 'Workhorse at medium' },
      architect: { model: 'faux/flagship', thinkingLevel: 'high', description: 'Architect' },
      clamped: { model: 'faux/flagship', thinkingLevel: 'xhigh', description: 'Exceeds faux max -> clamps to high' },
    },
  })

  const worker = await kernel.conversations.createConversation({ title: 'worker-1', model: 'tier/coder' })
  assert.equal(worker.model, 'faux/workhorse')
  assert.equal(worker.thinkingLevel, 'medium')
  assert.equal(worker.thinkingLevelOverride, 'medium')

  const clampedConv = await kernel.conversations.createConversation({ title: 'clamped-1', model: 'tier/clamped' })
  assert.equal(clampedConv.model, 'faux/flagship')
  assert.equal(clampedConv.thinkingLevel, 'high')
  assert.equal(clampedConv.thinkingLevelOverride, 'high')

  const upgraded = await kernel.conversations.updateConversation(worker.id, { model: 'tier/architect' })
  assert.equal(upgraded.model, 'faux/flagship')
  assert.equal(upgraded.thinkingLevel, 'high')
  assert.equal(upgraded.thinkingLevelOverride, 'high')

  const explicitEffort = await kernel.conversations.updateConversation(worker.id, { model: 'tier/architect', thinkingLevel: 'minimal' })
  assert.equal(explicitEffort.thinkingLevel, 'minimal')

  const existingProfile = await kernel.profiles.get('assistant')
  assert.ok(existingProfile)
  await kernel.profiles.save({ ...existingProfile, model: 'tier/coder' })
  const inheritedConv = await kernel.conversations.createConversation({ title: 'inherited' })
  assert.equal(inheritedConv.model, 'faux/workhorse')
  assert.equal(inheritedConv.thinkingLevel, 'medium')

  await invokeTier(kernel, 'set', { id: 'coder', model: 'faux/fast', thinkingLevel: 'low' })
  assert.equal(kernel.conversations.getConversation(inheritedConv.id).model, 'faux/fast')
  assert.equal(kernel.conversations.getConversation(inheritedConv.id).thinkingLevel, 'low')
  assert.equal(kernel.conversations.getConversation(worker.id).model, 'faux/flagship')

  const seedSeq = kernel.conversations.getConversation(worker.id).completionSeq
  faux.setResponses([fauxAssistantMessage('parent-ready'), fauxAssistantMessage('spawn-done'), fauxAssistantMessage('fork-done')])
  await kernel.conversations.submitInput(worker.id, 'seed parent history')
  await waitTurnSettle(kernel, worker.id, seedSeq)

  let spawnedChildId: number | undefined
  await kernel.agentSpawn.spawnAgent({
    parentConversationId: worker.id,
    prompt: 'do architecture',
    model: 'tier/architect',
    onResolved: (info) => { spawnedChildId = info.conversationId },
  })
  assert.ok(spawnedChildId !== undefined)
  const childSnap = kernel.conversations.getConversation(spawnedChildId!)
  assert.equal(childSnap.model, 'faux/flagship')
  assert.equal(childSnap.thinkingLevel, 'high')
  assert.equal(childSnap.thinkingLevelOverride, 'high')
  await invokeTier(kernel, 'set', { id: 'architect', model: 'faux/workhorse', thinkingLevel: 'low' })
  assert.equal(kernel.conversations.getConversation(spawnedChildId!).model, 'faux/flagship')
  await invokeTier(kernel, 'set', { id: 'architect', model: 'faux/flagship', thinkingLevel: 'high' })

  let forkedChildId: number | undefined
  await kernel.agentSpawn.spawnAgent({
    parentConversationId: worker.id,
    fork: true,
    prompt: 'consult scout',
    model: 'tier/scout',
    effort: 'high',
    onResolved: (info) => { forkedChildId = info.conversationId },
  })
  assert.ok(forkedChildId !== undefined)
  const forkSnap = kernel.conversations.getConversation(forkedChildId!)
  assert.equal(forkSnap.model, 'faux/fast')
  assert.equal(forkSnap.thinkingLevel, 'high')

  await assertRejectsCode(
    () => kernel.agentSpawn.spawnAgent({ parentConversationId: worker.id, prompt: 'should fail', model: 'tier/nonexistent' }),
    'model_tier_not_found',
  )

  await kernel.models.setDisabledModels('faux', ['flagship'])
  const archEntry = (await kernel.models.listModels()).modelTiers?.find((t) => t.id === 'architect')
  assert.equal(archEntry?.disabled, true)
  assert.equal(archEntry?.available, false)
  await assertRejectsCode(
    () => kernel.agentSpawn.spawnAgent({ parentConversationId: worker.id, prompt: 'disabled target', model: 'tier/architect' }),
    'model_disabled',
  )
  await kernel.models.setDisabledModels('faux', [])

  faux.setResponses([fauxAssistantMessage('completed-via-tier')])
  assert.equal(
    await kernel.conversations.completeConversationText({ conversationId: worker.id, model: 'tier/scout', systemPrompt: 'test', text: 'ping' }),
    'completed-via-tier',
  )

  const seenModels: Array<{ id: string; reasoning: unknown }> = []
  const baseModels = kernel.models.models
  const spyModels = new Proxy(baseModels, {
    get(target, prop) {
      if (prop === 'completeSimple') {
        return async (
          model: Parameters<typeof baseModels.completeSimple>[0],
          _ctx: Parameters<typeof baseModels.completeSimple>[1],
          opts?: Parameters<typeof baseModels.completeSimple>[2],
        ) => {
          seenModels.push({ id: `${model.provider}/${model.id}`, reasoning: opts?.reasoning })
          return fauxAssistantMessage('summary')
        }
      }
      return Reflect.get(target, prop, target)
    },
  })
  const wrapped = wrapModelsForCompaction(spyModels, () => ({
    model: 'tier/scout',
    resolveModelRef: (ref) => kernel.models.resolveModelRef(ref),
    isDisabled: (p, m) => kernel.models.isModelDisabled(p, m),
  }))
  await wrapped.completeSimple(
    baseModels.getModel('faux', 'flagship')!,
    { messages: [{ role: 'system', content: 'You are a context summarization assistant.' }, { role: 'user', content: 'summarize' }] } as never,
    { cacheRetention: 'none', reasoning: 'xhigh' } as never,
  )
  assert.deepEqual(seenModels, [{ id: 'faux/fast', reasoning: 'low' }])

  await assertRejectsCode(() => invokeTier(kernel, 'remove', { id: 'coder' }), 'model_tier_in_use')
  await assertRejectsCode(() => kernel.plugins.disable(TIERS_PLUGIN_ID), 'plugin_in_use')

  await kernel.profiles.save({ ...existingProfile, model: undefined })
  await kernel.plugins.disable(TIERS_PLUGIN_ID)
  assert.equal((await kernel.models.listModels()).modelTiers, undefined)
  assert.throws(
    () => kernel.plugins.getPublicDoc(TIERS_PLUGIN_ID, TIERS_STATE_DOC),
    (e: unknown) => e instanceof HelmxError && e.code === 'plugin_doc_not_found' && e.status === 404,
  )

  const afterSeq = kernel.conversations.getConversation(worker.id).completionSeq
  faux.setResponses([fauxAssistantMessage('still-alive')])
  await kernel.conversations.submitInput(worker.id, 'after disable')
  await waitTurnSettle(kernel, worker.id, afterSeq)
  assert.equal(kernel.conversations.getConversation(worker.id).model, 'faux/flagship')
  await kernel.plugins.enable(TIERS_PLUGIN_ID)
})

test('integration: two-phase cold restart with defaultModel/compactionModel/Profile.model targeting tier/* recovers cleanly (live #1, tombstoned #1, and force-disabled builtin:tiers)', async () => {
  const dataDir = await makeTempDir('helmx-tiers-cold-boot-')
  let kernel: KernelRuntime | undefined
  try {
    kernel = await openColdRestartTiersKernel(dataDir, makeMultiModelFaux())
    await invokeTier(kernel, 'replace', {
      tiers: {
        scout: { model: 'faux/fast', thinkingLevel: 'low', description: 'Fast scouting' },
        coder: { model: 'faux/workhorse', thinkingLevel: 'medium', description: 'Mainline coding' },
        architect: { model: 'faux/flagship', thinkingLevel: 'high', description: 'Architecture' },
      },
    })
    await kernel.models.setDefaultModel('tier/scout', undefined, 'tier/scout')
    await kernel.profiles.save({ id: 'specialist', name: 'Specialist', model: 'tier/coder' })
    const inheritedGlobal = await kernel.conversations.createConversation({ title: 'inherits-global-tier' })
    const inheritedProfile = await kernel.conversations.createConversation({ title: 'inherits-profile-tier', profileId: 'specialist' })
    const frozenExplicit = await kernel.conversations.createConversation({ title: 'frozen-explicit-tier', model: 'tier/architect' })
    assert.equal(kernel.conversations.getConversation(1).model, 'faux/fast')
    assert.equal(kernel.conversations.getConversation(1).thinkingLevel, 'low')
    assert.equal(inheritedGlobal.model, 'faux/fast')
    assert.equal(inheritedProfile.model, 'faux/workhorse')
    assert.equal(frozenExplicit.model, 'faux/flagship')
    await kernel.close()
    kernel = undefined

    const faux2 = makeMultiModelFaux()
    kernel = await openColdRestartTiersKernel(dataDir, faux2, { autoStart: false })
    await kernel.start()
    for (const [cid, model, level] of [
      [1, 'faux/fast', 'low'],
      [inheritedGlobal.id, 'faux/fast', 'low'],
      [inheritedProfile.id, 'faux/workhorse', 'medium'],
      [frozenExplicit.id, 'faux/flagship', 'high'],
    ] as const) {
      assert.equal(kernel.conversations.getConversation(cid).model, model)
      assert.equal(kernel.conversations.getConversation(cid).thinkingLevel, level)
    }
    const seq2 = kernel.conversations.getConversation(inheritedGlobal.id).completionSeq
    faux2.setResponses([fauxAssistantMessage('recovered-via-tier')])
    await kernel.conversations.submitInput(inheritedGlobal.id, 'ping after cold restart')
    await waitTurnSettle(kernel, inheritedGlobal.id, seq2)

    await kernel.conversations.deleteConversation(1)
    await kernel.close()
    kernel = undefined

    kernel = await openColdRestartTiersKernel(dataDir, makeMultiModelFaux(), { autoStart: false })
    await kernel.start()
    assert.equal(kernel.conversations.listConversations().some((c) => c.id === 1), false)
    assert.equal(kernel.conversations.getConversation(inheritedGlobal.id).model, 'faux/fast')
    assert.equal(kernel.conversations.getConversation(inheritedProfile.id).model, 'faux/workhorse')

    await kernel.plugins.disable(TIERS_PLUGIN_ID, { force: true })
    await kernel.close()
    kernel = undefined

    const faux4 = makeMultiModelFaux()
    kernel = await openColdRestartTiersKernel(dataDir, faux4, { autoStart: false })
    await kernel.start()
    const assistantProfile = await kernel.profiles.get('assistant')
    assert.ok(assistantProfile)
    await kernel.profiles.save({ ...assistantProfile, name: 'updated while tiers disabled' })
    await kernel.conversations.alignProfileConversations('assistant')

    const frozenSeq = kernel.conversations.getConversation(frozenExplicit.id).completionSeq
    faux4.setResponses([fauxAssistantMessage('frozen-still-works')])
    await kernel.conversations.submitInput(frozenExplicit.id, 'still works')
    await waitTurnSettle(kernel, frozenExplicit.id, frozenSeq)

    await assertRejectsCode(() => kernel!.conversations.submitInput(inheritedGlobal.id, 'should fail honestly'), 'model_tier_not_found')
  } finally {
    await kernel?.close().catch(() => {})
    await cleanupDir(dataDir)
  }
})

test('integration: KernelRuntime.start() aligns initial & recovered tier conversations even when a custom tier plugin mounts in prepare() without notifyChanged()', async () => {
  const dataDir = await makeTempDir('helmx-tiers-custom-prepare-')
  let kernel: KernelRuntime | undefined
  try {
    kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir,
      cwd: dataDir,
      model: 'tier/custom',
      providers: [makeMultiModelFaux().provider],
      autoResume: false,
    })
    await kernel.plugins.register({
      id: 'test:silent-tiers',
      definePlugin(ctx) {
        ctx.service({
          id: 'mount-only',
          prepare() { ctx.provide('helmx.model-tiers', { getTiers: () => ({ custom: { model: 'faux/fast', thinkingLevel: 'low' } }) }) },
          start() {},
          stop() {},
        })
      },
    })
    await kernel.start()
    const root = kernel.conversations.getConversation(1)
    assert.equal(root.model, 'faux/fast')
    assert.equal(root.thinkingLevel, 'low')
  } finally {
    await kernel?.close().catch(() => {})
    await cleanupDir(dataDir)
  }
})

test('plugin factory sanity & client bundle purification', async () => {
  const def = createTiersPlugin()
  assert.equal(def.id, TIERS_PLUGIN_ID)
  assert.equal(def.icon, 'layers')
  const catalogCheck: ModelCatalog = { models: [], thinkingLevels: {} }
  const profilesCheck: Profile[] = []
  assert.ok(catalogCheck && profilesCheck)

  const manifest = sharedEnv.app.kernel.plugins.getManifest(TIERS_PLUGIN_ID)
  assert.equal(manifest.tools.length, 0)
  assert.equal(manifest.ui.some((u) => u.surface === 'tool.view'), false)
  assert.equal(manifest.ui.some((u) => u.surface === 'plugin.slot'), false)
  const indexMod = await sharedEnv.app.kernel.plugins.getClientModule(TIERS_PLUGIN_ID, 'index.tsx')
  assert.match(indexMod.code, /TiersManagerScreen/)
  assert.match(indexMod.code, /TiersSettingsPanel/)
})

test('performance: tiers write actions reuse a single ModelCatalog fetch per set/replace/remove', async () => {
  const { kernel } = sharedEnv.app
  let listModelsCalls = 0
  const origListModels = kernel.models.listModels.bind(kernel.models)
  kernel.models.listModels = async () => {
    listModelsCalls += 1
    return origListModels()
  }
  try {
    for (const [action, input] of [
      ['set', { id: 'scout', model: 'faux/fast', thinkingLevel: 'low' }],
      ['replace', { tiers: { scout: { model: 'faux/fast', thinkingLevel: 'low' }, coder: { model: 'faux/workhorse', thinkingLevel: 'medium' } } }],
      ['remove', { id: 'coder' }],
    ] as const) {
      listModelsCalls = 0
      await invokeTier(kernel, action, input)
      assert.equal(listModelsCalls, 1, `tiers ${action} must reuse one ModelCatalog fetch`)
    }
  } finally {
    kernel.models.listModels = origListModels
  }
})

test('performance: tiers readState caches sanitized TiersStateDoc across getTiers/before_turn and invalidates on mutation', async () => {
  const { PluginHost } = await import('@helmx/kernel')
  const { createPluginHostBackendFixture } = await import('@helmx/kernel/testing')
  const docs = new MemoryDocStore()
  let docGetCalls = 0
  const origGet = docs.get.bind(docs)
  docs.get = <T>(key: string, initial: T): T => {
    if (key === `${TIERS_PLUGIN_ID}:${TIERS_STATE_DOC}`) docGetCalls += 1
    return origGet(key, initial)
  }
  const dataDir = await makeTempDir('helmx-tiers-cache-')
  const baseFixture = createPluginHostBackendFixture()
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    docs,
    kv: new MemoryKvStore(),
    host: {
      ...baseFixture,
      emitEvent: () => {},
      onEvent: () => () => {},
      skills: { ...baseFixture.skills, ensureSkill: async () => {} },
      listModels: async () => ({
        models: [{ modelId: 'faux/fast', provider: 'faux', id: 'fast', name: 'Fast', available: true, reasoning: true, input: ['text'], contextWindow: 8000, maxTokens: 1000 }],
        thinkingLevels: { 'faux/fast': ['low', 'medium'] },
      }),
    },
  })
  try {
    await host.register(createTiersPlugin())
    const writesAfterInit = docGetCalls
    for (let i = 0; i < 15; i += 1) {
      await host.runHook('before_turn', {
        conversation: makeConversationSummary({ id: 1 }),
        inputs: [],
        messages: [],
        sections: [],
        tools: [{ name: 'subagent', description: 's', inputSchema: {} }],
      } as never)
    }
    assert.equal(docGetCalls, writesAfterInit)
    await host.invokeAction(TIERS_PLUGIN_ID, 'set', { id: 'scout', model: 'faux/fast', thinkingLevel: 'low' })
    const state = (await host.invokeAction(TIERS_PLUGIN_ID, 'list', {})) as { tiers: Array<{ id: string }> }
    assert.equal(state.tiers.some((t) => t.id === 'scout'), true)
  } finally {
    await host.dispose().catch(() => {})
    await cleanupDir(dataDir)
  }
})

test('T1 tiers: supports acp/<agentId>/<modelId> targets and propagates executionMode, defaultNodeId, defaultCwd on ModelTierCatalogEntry', async () => {
  const { PluginHost } = await import('@helmx/kernel')
  const { createPluginHostBackendFixture } = await import('@helmx/kernel/testing')
  const dataDir = await makeTempDir('helmx-tiers-acp-t1-')
  const baseFixture = createPluginHostBackendFixture()
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    docs: new MemoryDocStore(),
    kv: new MemoryKvStore(),
    host: {
      ...baseFixture,
      emitEvent: () => {},
      onEvent: () => () => {},
      skills: { ...baseFixture.skills, ensureSkill: async () => {} },
      profiles: { ...baseFixture.profiles, list: async () => [] },
      listModels: async () => ({
        models: [
          {
            provider: 'acp',
            modelId: 'fake/m1',
            available: true,
            executionMode: 'agent_turn',
            defaultNodeId: 'remote-box',
            defaultCwd: '/srv/work',
            turnTrace: { pluginId: 'builtin:acp', liveDoc: 'acp_runtime', archiveDoc: 'acp_turns' },
          },
          {
            provider: 'acp',
            modelId: 'fake/default',
            available: true,
            executionMode: 'agent_turn',
          },
          {
            provider: 'faux',
            modelId: 'fast',
            available: true,
          },
        ],
        thinkingLevels: {
          'acp/fake/m1': ['off', 'low', 'high'],
          'faux/fast': ['off', 'low'],
        },
      }),
    },
  })
  try {
    await host.register(createTiersPlugin())
    const setRes = (await host.invokeAction(TIERS_PLUGIN_ID, 'set', {
      id: 'coding',
      model: 'acp/fake/m1',
      thinkingLevel: 'high',
      description: 'External ACP coding agent',
    })) as { tier: Record<string, unknown> }
    assert.equal(setRes.tier['id'], 'coding')
    assert.equal(setRes.tier['model'], 'acp/fake/m1')
    assert.equal(setRes.tier['available'], true)
    assert.equal(setRes.tier['executionMode'], 'agent_turn')
    assert.equal(setRes.tier['defaultNodeId'], 'remote-box')
    assert.equal(setRes.tier['defaultCwd'], '/srv/work')
    assert.deepEqual(setRes.tier['turnTrace'], {
      pluginId: 'builtin:acp',
      liveDoc: 'acp_runtime',
      archiveDoc: 'acp_turns',
    })
    assert.deepEqual(setRes.tier['thinkingLevels'], ['off', 'low', 'high'])

    await host.invokeAction(TIERS_PLUGIN_ID, 'set', { id: 'default-acp', model: 'acp/fake/default' })
    await host.invokeAction(TIERS_PLUGIN_ID, 'set', { id: 'fast', model: 'faux/fast', thinkingLevel: 'low' })

    const listed = (await host.invokeAction(TIERS_PLUGIN_ID, 'list', {})) as {
      tiers: Array<Record<string, unknown>>
    }
    const coding = listed.tiers.find((t) => t['id'] === 'coding')
    const defaultAcp = listed.tiers.find((t) => t['id'] === 'default-acp')
    const fast = listed.tiers.find((t) => t['id'] === 'fast')
    assert.equal(coding?.['executionMode'], 'agent_turn')
    assert.deepEqual(coding?.['turnTrace'], {
      pluginId: 'builtin:acp',
      liveDoc: 'acp_runtime',
      archiveDoc: 'acp_turns',
    })
    assert.equal(defaultAcp?.['executionMode'], 'agent_turn')
    assert.equal(defaultAcp?.['available'], true)
    assert.equal(fast?.['available'], true)
    assert.equal(fast?.['executionMode'], undefined)
    assert.equal(fast?.['turnTrace'], undefined)
  } finally {
    await host.dispose().catch(() => {})
    await cleanupDir(dataDir)
  }
})

