import assert from 'node:assert/strict'
import { afterAll, beforeAll, test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type ModelCatalog, type Profile } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { PluginHost, type KernelRuntime } from '@helmx/kernel'
import { createPluginHostBackendFixture, wrapModelsForCompaction } from '@helmx/kernel/testing'
import { MODEL_TIERS_SKILL_ID, TIERS_PLUGIN_ID, TIERS_STATE_DOC, createTiersPlugin } from '../src/tiers.ts'
import { assertConcreteModelRef, assertTierId, normalizeTierSpec, renderModelTiersCatalogSection } from '../src/tiers/validation.js'
import { getStarterTierPresets } from '../src/tiers/client/models.js'
import { MemoryDocStore, MemoryKvStore, assertRejectsCode, cleanupDir, createTempDir, makeConversationSummary, makeFauxProvider, makeTempDir, openMinimalRuntime, waitFor, type FauxProviderHandle } from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

const makeMultiModelFaux = (): FauxProviderHandle => makeFauxProvider({
  models: [{ id: 'fast', name: 'Fast', reasoning: true }, { id: 'workhorse', name: 'Workhorse', reasoning: true }, { id: 'flagship', name: 'Flagship', reasoning: true }],
})
const waitTurnSettle = (kernel: KernelRuntime, cid: number, prevSeq: number) =>
  waitFor(() => { const s = kernel.conversations.getConversation(cid); return s.completionSeq > prevSeq && s.status !== 'working' }, { timeoutMs: 10_000, intervalMs: 20 })
const invokeTier = <T = unknown>(kernel: KernelRuntime, action: string, input: Record<string, unknown> = {}) =>
  kernel.plugins.invokeAction(TIERS_PLUGIN_ID, action, input) as Promise<T>
const runBeforeTurn = (kernel: KernelRuntime, convId: number) =>
  kernel.plugins.runHook('before_turn', { conversation: kernel.conversations.getConversation(convId), inputs: [], sections: [], tools: [], messages: [] })

let sharedEnv!: Awaited<ReturnType<typeof openHelmxApp>> & { closeAll(): Promise<void> }
beforeAll(async () => {
  const dataDir = await makeTempDir('helmx-tiers-it-')
  const h = await openHelmxApp({ dataDir, faux: makeMultiModelFaux(), model: 'faux/workhorse' })
  sharedEnv = { ...h, async closeAll() { await h.close(); await cleanupDir(dataDir) } }
})
afterAll(async () => { await sharedEnv?.closeAll() })

const openColdRestartTiersKernel = (t: TestContext, dataDir: string, faux: FauxProviderHandle, autoStart = true) =>
  openMinimalRuntime([createTiersPlugin()], { t, dataDir, faux, providers: [faux.provider], model: '', autoStart })

async function openTiersPluginHost(t: TestContext, prefix: string, listModels: () => Promise<Record<string, unknown>>, docs = new MemoryDocStore()) {
  const base = createPluginHostBackendFixture()
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir: createTempDir(t, prefix), docs, kv: new MemoryKvStore(),
    host: { ...base, emitEvent: () => {}, onEvent: () => () => {}, skills: { ...base.skills, ensureSkill: async () => {} }, profiles: { ...base.profiles, list: async () => [] }, listModels: listModels as never },
  })
  t.onTestFinished(() => host.dispose().catch(() => {}))
  await host.register(createTiersPlugin())
  return host
}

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
  assert.throws(fn, (e: unknown) => e instanceof HelmxError && e.code === 'validation_error')
})

test('validation, starter descriptions, and <available_model_tiers> rendering', () => {
  assert.deepEqual([assertTierId('coder'), assertTierId('senior_2-a')], ['coder', 'senior_2-a'])
  const zh = getStarterTierPresets('zh-CN'), en = getStarterTierPresets('en')
  const descs = [...zh, ...en].map((p) => p.description)
  assert.deepEqual([zh.length, en.length], [5, 5])
  assert.ok(descs.every((d) => d && d.length > 0))
  assert.doesNotMatch(descs.join(' | '), /首选|禁止用于|勿用|升级攻坚|仅在.*调用|default engineering workhorse|default implementation|first-step escalation|use selectively at review gates/)
  assert.match(zh.find((p) => p.id === 'scout')!.description!, /检索.*吞吐高.*单位调用成本低/)
  assert.match(zh.find((p) => p.id === 'coder')!.description!, /方案明确.*能力与成本较均衡/)
  assert.match(zh.find((p) => p.id === 'architect')!.description!, /复杂架构分析.*调用成本高/)

  const xml = renderModelTiersCatalogSection([
    { id: 'scout', model: 'faux/fast', thinkingLevel: 'low', description: 'Fast search', available: true },
    { id: 'broken', model: 'faux/missing', description: 'Should be hidden', available: false },
    { id: 'muted', model: 'faux/workhorse', description: 'Disabled', available: true, disabled: true },
  ])
  assert.ok(xml)
  for (const re of [/<tier id="tier\/scout" effort="low">Fast search<\/tier>/, /never agentType or profileId/, /describe model capability and cost, not task ownership/, /decide whether to delegate independently/, /Do not delegate solely because another tier is a better fit/]) {
    assert.match(xml, re)
  }
  for (const re of [/Divide & Conquer|Explore -> Decide -> Implement/, /tier\/broken/, /tier\/muted/]) assert.doesNotMatch(xml, re)
  assert.equal(renderModelTiersCatalogSection([{ id: 'x', model: 'faux/fast', available: false }]), undefined)
})

test('integration: default enabled, managed skill, client bundles, reserved namespace, CRUD, templates, before_turn & catalog fetch perf', async () => {
  const { app: { kernel }, faux } = sharedEnv
  assert.ok(kernel.plugins.list().find((p) => p.id === TIERS_PLUGIN_ID)?.enabled)
  assert.ok((await kernel.skills.list()).some((s) => s.id === MODEL_TIERS_SKILL_ID && s.managedByPlugin === TIERS_PLUGIN_ID))
  const skillMd = await kernel.skills.readFile(MODEL_TIERS_SKILL_ID)
  assert.match(skillMd, /A tier describes model capability and cost; it does not decide who owns or performs a task/)
  assert.match(skillMd, /Only create another agent when the task independently warrants delegation/)
  assert.match(skillMd, /selecting or configuring semantic model tiers.*independently warranted/)
  assert.doesNotMatch(skillMd, /### 1\. Divide & Conquer/)

  const def = createTiersPlugin()
  assert.deepEqual([def.id, def.icon], [TIERS_PLUGIN_ID, 'layers'])
  const _types: [ModelCatalog, Profile[]] = [{ models: [], thinkingLevels: {} }, []]
  assert.ok(_types)
  const manifest = kernel.plugins.getManifest(TIERS_PLUGIN_ID)
  assert.deepEqual([manifest.tools.length, manifest.ui.some((u) => u.surface === 'tool.view'), manifest.ui.some((u) => u.surface === 'plugin.slot')], [0, false, false])
  // Single navigation entry: the manager screen only (no summary settings panel duplicating "Open view").
  assert.deepEqual(manifest.ui.map((u) => u.surface).sort(), ['commandPalette', 'screen', 'sidebar.item'])
  const managerMod = await kernel.plugins.getClientModule(TIERS_PLUGIN_ID, 'manager.tsx')
  assert.ok(/TiersManagerScreen/.test(managerMod.code) && !/TiersSettingsPanel/.test(managerMod.code))

  assert.deepEqual(kernel.plugins.getPublicDoc(TIERS_PLUGIN_ID, TIERS_STATE_DOC).value, { tiers: {}, templates: {} })
  assert.ok(kernel.plugins.listPublicDocs().some((d) => d.pluginId === TIERS_PLUGIN_ID && d.name === TIERS_STATE_DOC))
  assert.equal((await kernel.models.listModels()).modelTiers, undefined)
  assert.equal(kernel.plugins.listActions().find((a) => a.pluginId === TIERS_PLUGIN_ID && a.id === 'replace')?.visibility, 'ui')
  await assertRejectsCode(() => kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'replace', { tiers: {} }, {}, { surface: 'run_action' }), 'action_visibility_forbidden')
  await assertRejectsCode(() => kernel.models.setDisabledModels('tier', ['scout']), 'validation_error')
  await assertRejectsCode(() => kernel.models.setModelThinkingDefault('tier/scout', 'high'), 'validation_error')
  await assert.rejects(() => kernel.providers.save([{ id: 'tier', protocol: 'openai', baseUrl: 'http://127.0.0.1:9999', models: ['x'], enabled: true }]), /reserved/)

  for (const tier of [
    { id: 'scout', model: 'faux/fast', thinkingLevel: 'low', description: 'Fast read-only scouting' },
    { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', description: 'Mainline coding' },
    { id: 'architect', model: 'faux/flagship', thinkingLevel: 'xhigh', description: 'Architecture decisions only' },
  ]) await invokeTier(kernel, 'set', tier)
  assert.deepEqual((await kernel.models.listModels()).modelTiers?.map((t) => ({ id: t.id, model: t.model, thinkingLevel: t.thinkingLevel, available: t.available })), [
    { id: 'scout', model: 'faux/fast', thinkingLevel: 'low', available: true },
    { id: 'coder', model: 'faux/workhorse', thinkingLevel: 'high', available: true },
    { id: 'architect', model: 'faux/flagship', thinkingLevel: 'xhigh', available: true },
  ])

  await invokeTier(kernel, 'save_template', { id: 'flagship-3', name: 'Flagship 3-tier', description: 'Full power roster' })
  await invokeTier(kernel, 'save_template', { id: 'budget-2', name: 'Budget 2-tier', tiers: { scout: { model: 'faux/fast', thinkingLevel: 'low', description: 'Fast scout' }, coder: { model: 'faux/fast', thinkingLevel: 'high', description: 'Budget coder' } } })
  const applied = await invokeTier<{ tiers: Array<{ id: string; model: string }>; activeTemplate?: string }>(kernel, 'apply_template', { id: 'budget-2' })
  assert.equal(applied.activeTemplate, 'budget-2')
  assert.deepEqual(applied.tiers.map((t) => [t.id, t.model]), [['scout', 'faux/fast'], ['coder', 'faux/fast']])
  const doc = kernel.plugins.getPublicDoc(TIERS_PLUGIN_ID, TIERS_STATE_DOC).value as { activeTemplate?: string; tiers: Record<string, { model: string }>; templates: Record<string, unknown> }
  assert.ok(doc.activeTemplate === 'budget-2' && doc.tiers['coder']?.model === 'faux/fast' && 'flagship-3' in doc.templates && 'budget-2' in doc.templates)

  await invokeTier(kernel, 'apply_template', { id: 'flagship-3' })
  const conv = await kernel.conversations.createConversation({ title: 'prompt-check' })
  const seq0 = kernel.conversations.getConversation(conv.id).completionSeq
  faux.setResponses([fauxAssistantMessage('ok')])
  await kernel.conversations.submitInput(conv.id, 'hello')
  await waitTurnSettle(kernel, conv.id, seq0)

  const hookOn = await runBeforeTurn(kernel, conv.id)
  assert.equal(hookOn.action, 'transform')
  const sec = hookOn.value.sections.find((s) => s.id === 'tiers.catalog')
  assert.ok(sec && /tier\/architect/.test(sec.text) && /effort="xhigh"/.test(sec.text))
  await kernel.plugins.setConfig(TIERS_PLUGIN_ID, { autoInjectCatalog: false })
  const hookOff = await runBeforeTurn(kernel, conv.id)
  assert.equal((hookOff.action === 'transform' ? hookOff.value.sections : []).some((s) => s.id === 'tiers.catalog'), false)
  const del = await invokeTier<{ deleted: string; templates: Array<{ id: string }> }>(kernel, 'delete_template', { id: 'budget-2' })
  assert.ok(del.deleted === 'budget-2' && !del.templates.some((t) => t.id === 'budget-2'))
  await kernel.plugins.setConfig(TIERS_PLUGIN_ID, { autoInjectCatalog: true })

  let listModelsCalls = 0
  const origListModels = kernel.models.listModels.bind(kernel.models)
  kernel.models.listModels = async () => { listModelsCalls += 1; return origListModels() }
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
  } finally { kernel.models.listModels = origListModels }
})

test('integration: freeze-on-create, thinking precedence, symbolic inheritance, spawnAgent/fork, completeText, compaction, and inUse guard', async () => {
  const { app: { kernel }, faux } = sharedEnv
  await kernel.models.setModelThinkingDefault('faux/workhorse', 'low')
  await invokeTier(kernel, 'replace', {
    tiers: {
      scout: { model: 'faux/fast', thinkingLevel: 'low', description: 'Fast' },
      coder: { model: 'faux/workhorse', thinkingLevel: 'medium', description: 'Workhorse' },
      architect: { model: 'faux/flagship', thinkingLevel: 'high', description: 'Architect' },
      clamped: { model: 'faux/flagship', thinkingLevel: 'xhigh', description: 'Clamps to high' },
    },
  })
  const worker = await kernel.conversations.createConversation({ title: 'worker-1', model: 'tier/coder' })
  assert.deepEqual([worker.model, worker.thinkingLevel, worker.thinkingLevelOverride], ['faux/workhorse', 'medium', 'medium'])
  const clamped = await kernel.conversations.createConversation({ title: 'clamped-1', model: 'tier/clamped' })
  assert.deepEqual([clamped.model, clamped.thinkingLevel, clamped.thinkingLevelOverride], ['faux/flagship', 'high', 'high'])
  const upgraded = await kernel.conversations.updateConversation(worker.id, { model: 'tier/architect' })
  assert.deepEqual([upgraded.model, upgraded.thinkingLevel, upgraded.thinkingLevelOverride], ['faux/flagship', 'high', 'high'])
  assert.equal((await kernel.conversations.updateConversation(worker.id, { model: 'tier/architect', thinkingLevel: 'minimal' })).thinkingLevel, 'minimal')

  const existingProfile = (await kernel.profiles.get('assistant'))!
  await kernel.profiles.save({ ...existingProfile, model: 'tier/coder' })
  const inherited = await kernel.conversations.createConversation({ title: 'inherited' })
  assert.deepEqual([inherited.model, inherited.thinkingLevel], ['faux/workhorse', 'medium'])
  await invokeTier(kernel, 'set', { id: 'coder', model: 'faux/fast', thinkingLevel: 'low' })
  assert.deepEqual([kernel.conversations.getConversation(inherited.id).model, kernel.conversations.getConversation(inherited.id).thinkingLevel, kernel.conversations.getConversation(worker.id).model], ['faux/fast', 'low', 'faux/flagship'])

  const seedSeq = kernel.conversations.getConversation(worker.id).completionSeq
  faux.setResponses([fauxAssistantMessage('parent-ready'), fauxAssistantMessage('spawn-done'), fauxAssistantMessage('fork-done')])
  await kernel.conversations.submitInput(worker.id, 'seed')
  await waitTurnSettle(kernel, worker.id, seedSeq)

  let spawnedId: number | undefined, forkedId: number | undefined
  await kernel.agentSpawn.spawnAgent({ parentConversationId: worker.id, prompt: 'arch', model: 'tier/architect', onResolved: (i) => { spawnedId = i.conversationId } })
  const childSnap = kernel.conversations.getConversation(spawnedId!)
  assert.deepEqual([childSnap.model, childSnap.thinkingLevel, childSnap.thinkingLevelOverride], ['faux/flagship', 'high', 'high'])
  await invokeTier(kernel, 'set', { id: 'architect', model: 'faux/workhorse', thinkingLevel: 'low' })
  assert.equal(kernel.conversations.getConversation(spawnedId!).model, 'faux/flagship')
  await invokeTier(kernel, 'set', { id: 'architect', model: 'faux/flagship', thinkingLevel: 'high' })

  await kernel.agentSpawn.spawnAgent({ parentConversationId: worker.id, fork: true, prompt: 'scout', model: 'tier/scout', effort: 'high', onResolved: (i) => { forkedId = i.conversationId } })
  assert.deepEqual([kernel.conversations.getConversation(forkedId!).model, kernel.conversations.getConversation(forkedId!).thinkingLevel], ['faux/fast', 'high'])
  await assertRejectsCode(() => kernel.agentSpawn.spawnAgent({ parentConversationId: worker.id, prompt: 'bad', model: 'tier/nonexistent' }), 'model_tier_not_found')

  await kernel.models.setDisabledModels('faux', ['flagship'])
  const archEntry = (await kernel.models.listModels()).modelTiers?.find((t) => t.id === 'architect')
  assert.deepEqual([archEntry?.disabled, archEntry?.available], [true, false])
  await assertRejectsCode(() => kernel.agentSpawn.spawnAgent({ parentConversationId: worker.id, prompt: 'dis', model: 'tier/architect' }), 'model_disabled')
  await kernel.models.setDisabledModels('faux', [])

  faux.setResponses([fauxAssistantMessage('completed-via-tier')])
  assert.equal(await kernel.conversations.completeConversationText({ conversationId: worker.id, model: 'tier/scout', systemPrompt: 'test', text: 'ping' }), 'completed-via-tier')

  const seenModels: Array<{ id: string; reasoning: unknown }> = []
  const baseModels = kernel.models.models
  const wrapped = wrapModelsForCompaction(new Proxy(baseModels, {
    get(target, prop) {
      if (prop === 'completeSimple') return async (m: Parameters<typeof baseModels.completeSimple>[0], _c: unknown, o?: { reasoning?: unknown }) => { seenModels.push({ id: `${m.provider}/${m.id}`, reasoning: o?.reasoning }); return fauxAssistantMessage('summary') }
      return Reflect.get(target, prop, target)
    },
  }), () => ({ model: 'tier/scout', resolveModelRef: (ref) => kernel.models.resolveModelRef(ref), isDisabled: (p, m) => kernel.models.isModelDisabled(p, m) }))
  await wrapped.completeSimple(baseModels.getModel('faux', 'flagship')!, { messages: [{ role: 'system', content: 'You are a context summarization assistant.' }, { role: 'user', content: 'summarize' }] } as never, { cacheRetention: 'none', reasoning: 'xhigh' } as never)
  assert.deepEqual(seenModels, [{ id: 'faux/fast', reasoning: 'low' }])

  await assertRejectsCode(() => invokeTier(kernel, 'remove', { id: 'coder' }), 'model_tier_in_use')
  await assertRejectsCode(() => kernel.plugins.disable(TIERS_PLUGIN_ID), 'plugin_in_use')
  await kernel.profiles.save({ ...existingProfile, model: undefined })
  await kernel.plugins.disable(TIERS_PLUGIN_ID)
  assert.equal((await kernel.models.listModels()).modelTiers, undefined)
  assert.throws(() => kernel.plugins.getPublicDoc(TIERS_PLUGIN_ID, TIERS_STATE_DOC), (e: unknown) => e instanceof HelmxError && e.code === 'plugin_doc_not_found' && e.status === 404)

  const afterSeq = kernel.conversations.getConversation(worker.id).completionSeq
  faux.setResponses([fauxAssistantMessage('still-alive')])
  await kernel.conversations.submitInput(worker.id, 'after disable')
  await waitTurnSettle(kernel, worker.id, afterSeq)
  assert.equal(kernel.conversations.getConversation(worker.id).model, 'faux/flagship')
  await kernel.plugins.enable(TIERS_PLUGIN_ID)
})

test('integration: cold restart recovery (live #1, tombstoned #1, force-disabled) & custom prepare() provider alignment', async (t) => {
  const dataDir = createTempDir(t, 'helmx-tiers-cold-boot-')
  const r1 = await openColdRestartTiersKernel(t, dataDir, makeMultiModelFaux())
  await invokeTier(r1.kernel, 'replace', { tiers: { scout: { model: 'faux/fast', thinkingLevel: 'low' }, coder: { model: 'faux/workhorse', thinkingLevel: 'medium' }, architect: { model: 'faux/flagship', thinkingLevel: 'high' } } })
  await r1.kernel.models.setDefaultModel('tier/scout', undefined, 'tier/scout')
  await r1.kernel.profiles.save({ id: 'specialist', name: 'Specialist', model: 'tier/coder' })
  const inhG = await r1.kernel.conversations.createConversation({ title: 'g' })
  const inhP = await r1.kernel.conversations.createConversation({ title: 'p', profileId: 'specialist' })
  const frozen = await r1.kernel.conversations.createConversation({ title: 'f', model: 'tier/architect' })
  assert.deepEqual([r1.kernel.conversations.getConversation(1).model, r1.kernel.conversations.getConversation(1).thinkingLevel, inhG.model, inhP.model, frozen.model], ['faux/fast', 'low', 'faux/fast', 'faux/workhorse', 'faux/flagship'])
  await r1.close()

  const faux2 = makeMultiModelFaux()
  const r2 = await openColdRestartTiersKernel(t, dataDir, faux2, false)
  await r2.kernel.start()
  for (const [cid, model, lvl] of [[1, 'faux/fast', 'low'], [inhG.id, 'faux/fast', 'low'], [inhP.id, 'faux/workhorse', 'medium'], [frozen.id, 'faux/flagship', 'high']] as const) {
    assert.deepEqual([r2.kernel.conversations.getConversation(cid).model, r2.kernel.conversations.getConversation(cid).thinkingLevel], [model, lvl])
  }
  const seq2 = r2.kernel.conversations.getConversation(inhG.id).completionSeq
  faux2.setResponses([fauxAssistantMessage('recovered')])
  await r2.kernel.conversations.submitInput(inhG.id, 'ping')
  await waitTurnSettle(r2.kernel, inhG.id, seq2)
  await r2.kernel.conversations.deleteConversation(1)
  await r2.close()

  const r3 = await openColdRestartTiersKernel(t, dataDir, makeMultiModelFaux(), false)
  await r3.kernel.start()
  assert.equal(r3.kernel.conversations.listConversations().some((c) => c.id === 1), false)
  assert.deepEqual([r3.kernel.conversations.getConversation(inhG.id).model, r3.kernel.conversations.getConversation(inhP.id).model], ['faux/fast', 'faux/workhorse'])
  await r3.kernel.plugins.disable(TIERS_PLUGIN_ID, { force: true })
  await r3.close()

  const faux4 = makeMultiModelFaux()
  const r4 = await openColdRestartTiersKernel(t, dataDir, faux4, false)
  await r4.kernel.start()
  const ap = (await r4.kernel.profiles.get('assistant'))!
  await r4.kernel.profiles.save({ ...ap, name: 'updated while disabled' })
  await r4.kernel.conversations.alignProfileConversations('assistant')
  const frozenSeq = r4.kernel.conversations.getConversation(frozen.id).completionSeq
  faux4.setResponses([fauxAssistantMessage('frozen-ok')])
  await r4.kernel.conversations.submitInput(frozen.id, 'ok')
  await waitTurnSettle(r4.kernel, frozen.id, frozenSeq)
  await assertRejectsCode(() => r4.kernel.conversations.submitInput(inhG.id, 'fail'), 'model_tier_not_found')

  const { kernel: customK } = await openMinimalRuntime([{
    id: 'test:silent-tiers',
    definePlugin(ctx) { ctx.service({ id: 'mount-only', prepare() { ctx.provide('helmx.model-tiers', { getTiers: () => ({ custom: { model: 'faux/fast', thinkingLevel: 'low' } }) }) }, start() {}, stop() {} }) },
  }], { t, prefix: 'helmx-tiers-custom-prepare-', faux: makeMultiModelFaux(), model: 'tier/custom', autoStart: true })
  assert.deepEqual([customK.conversations.getConversation(1).model, customK.conversations.getConversation(1).thinkingLevel], ['faux/fast', 'low'])
})

test('source host compiles the tiers barrel outside the declared manager entry', async (t) => {
  const host = await openTiersPluginHost(t, 'helmx-tiers-source-', async () => ({ models: [] }))
  const { code } = await host.getClientModule(TIERS_PLUGIN_ID, 'index.tsx')
  assert.match(code, /TiersManagerScreen/)
  assert.doesNotMatch(code, /TiersSettingsPanel/)
})

test('readState caching & T1 ACP target metadata propagation on ModelTierCatalogEntry', async (t) => {
  const docs = new MemoryDocStore()
  let docGetCalls = 0
  const origGet = docs.get.bind(docs)
  docs.get = <T>(k: string, init: T): T => { if (k === `${TIERS_PLUGIN_ID}:${TIERS_STATE_DOC}`) docGetCalls += 1; return origGet(k, init) }
  const host = await openTiersPluginHost(t, 'helmx-tiers-cache-acp-', async () => ({
    models: [
      { provider: 'acp', modelId: 'fake/m1', available: true, executionMode: 'agent_turn', defaultNodeId: 'remote-box', defaultCwd: '/srv/work', turnTrace: { pluginId: 'builtin:acp', liveDoc: 'acp_runtime', archiveDoc: 'acp_turns' } },
      { provider: 'acp', modelId: 'fake/default', available: true, executionMode: 'agent_turn' },
      { provider: 'faux', modelId: 'fast', id: 'fast', name: 'Fast', available: true, reasoning: true, input: ['text'], contextWindow: 8000, maxTokens: 1000 },
    ],
    thinkingLevels: { 'acp/fake/m1': ['off', 'low', 'high'], 'faux/fast': ['off', 'low', 'medium'] },
  }), docs)

  const getsAfterInit = docGetCalls
  for (let i = 0; i < 15; i += 1) {
    await host.runHook('before_turn', { conversation: makeConversationSummary({ id: 1 }), inputs: [], messages: [], sections: [], tools: [{ name: 'subagent', description: 's', inputSchema: {} }] } as never)
  }
  assert.equal(docGetCalls, getsAfterInit)

  const setRes = (await host.invokeAction(TIERS_PLUGIN_ID, 'set', { id: 'coding', model: 'acp/fake/m1', thinkingLevel: 'high', description: 'External ACP coding agent' })) as { tier: Record<string, unknown> }
  assert.deepEqual(
    { id: setRes.tier['id'], model: setRes.tier['model'], available: setRes.tier['available'], executionMode: setRes.tier['executionMode'], defaultNodeId: setRes.tier['defaultNodeId'], defaultCwd: setRes.tier['defaultCwd'], turnTrace: setRes.tier['turnTrace'], thinkingLevels: setRes.tier['thinkingLevels'] },
    { id: 'coding', model: 'acp/fake/m1', available: true, executionMode: 'agent_turn', defaultNodeId: 'remote-box', defaultCwd: '/srv/work', turnTrace: { pluginId: 'builtin:acp', liveDoc: 'acp_runtime', archiveDoc: 'acp_turns' }, thinkingLevels: ['off', 'low', 'high'] },
  )
  await host.invokeAction(TIERS_PLUGIN_ID, 'set', { id: 'default-acp', model: 'acp/fake/default' })
  await host.invokeAction(TIERS_PLUGIN_ID, 'set', { id: 'fast', model: 'faux/fast', thinkingLevel: 'low' })
  const listed = (await host.invokeAction(TIERS_PLUGIN_ID, 'list', {})) as { tiers: Array<Record<string, unknown>> }
  const byId = new Map(listed.tiers.map((r) => [r['id'], r]))
  assert.deepEqual([byId.get('coding')?.['executionMode'], byId.get('default-acp')?.['executionMode'], byId.get('default-acp')?.['available'], byId.get('fast')?.['available'], byId.get('fast')?.['executionMode'], byId.get('fast')?.['turnTrace']], ['agent_turn', 'agent_turn', true, true, undefined, undefined])
  assert.deepEqual(byId.get('coding')?.['turnTrace'], { pluginId: 'builtin:acp', liveDoc: 'acp_runtime', archiveDoc: 'acp_turns' })
})
