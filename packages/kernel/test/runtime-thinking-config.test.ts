/** Real SQLite + pi-durable + faux: thinking-level inheritance, per-model defaults, modelOverride, and ModelRegistry diagnostics. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { it, type TestContext } from 'vitest'
import { createModels } from '@earendil-works/pi-ai'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { JsonConfigFile } from '@helmx/env-io'
import { createPlatform } from '@helmx/platform'
import { HelmxError } from '@helmx/protocol'
import { ModelRegistry } from '../src/runtime/model-registry.js'
import { createFileModelsStore } from '../src/runtime/models-store.js'
import { SecretStash } from '../src/services/index.js'
import { assertRejectsCode, makeFauxModels, useTempDir } from './helpers.js'
import { assertThinking, installCleanModelEnv, recordUpserts, sdkAgent } from './helpers/conv-fixture.js'
import { createTempDir, openRuntime, type TestRuntime } from './helpers/runtime-fixture.js'

installCleanModelEnv()

async function openTwoModel(dir: string): Promise<TestRuntime> {
  const { models, faux } = makeFauxModels({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] })
  return Object.assign(await openRuntime(dir, { models }), { __faux: faux })
}

async function openFixture(t: TestContext) {
  const dir = await createTempDir(t, 'helmx-thinking-')
  const kernel = await openTwoModel(dir)
  t.onTestFinished(() => kernel.close().catch(() => {}))
  const chk = (id: number, eff: string, ov?: string) => assertThinking(kernel, id, eff, ov)
  const saveAndAlign = async (id: string, fields: { model?: string; thinkingLevel?: string } = {}) => {
    await kernel.services.profiles.save({ id, name: id, ...fields })
    await kernel.conversations.alignProfileConversations(id)
  }
  return { dir, kernel, convs: kernel.conversations, models: kernel.models, chk, saveAndAlign }
}

const readCfg = (dir: string) => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>

const makeRegistry = (
  dir: string,
  overrides: Partial<ConstructorParameters<typeof ModelRegistry>[0]> = {},
  defaults: ConstructorParameters<typeof ModelRegistry>[2] = {},
) =>
  new ModelRegistry(
    {
      modelSource: createPlatform({ dataDir: dir, externalSkillRoots: [], publish: () => undefined, assertWritable: () => {}, addRedaction: () => () => {} }).modelSource,
      defaultsStore: new JsonConfigFile(join(dir, 'config.json')),
      stash: new SecretStash(),
      modelsStore: createFileModelsStore(dir),
      setModels: () => {},
      externalModels: false,
      events: { publish: () => {} },
      pluginHost: () => undefined,
      alignAllConversations: async () => {},
      ...overrides,
    },
    createModels(),
    defaults,
  )

it('global thinking changes keep model, propagate past model override, emit events, and advance seq', async (t) => {
  const { dir, kernel, convs, models, chk } = await openFixture(t)
  await models.setDefaultModel('faux/faux-1', 'low')
  const inherited = await convs.createConversation()
  const modelOv = await convs.createConversation({ model: 'faux/faux-2' })
  const seq = modelOv.stateChangeSeq
  const upserts = recordUpserts(kernel, modelOv.id)
  t.onTestFinished(upserts.stop)

  await models.setDefaultModel(undefined, 'high')
  assert.deepEqual([readCfg(dir)['model'], (await models.listModels()).defaultModel], ['faux/faux-1', 'faux/faux-1'])
  for (const id of [1, inherited.id, modelOv.id]) await chk(id, 'high')
  assert.deepEqual([(await sdkAgent(kernel, inherited.id)).model?.modelId, (await sdkAgent(kernel, modelOv.id)).model?.modelId], ['faux-1', 'faux-2'])
  assert.ok(convs.getConversation(modelOv.id).stateChangeSeq > seq && upserts.frames.some((c) => c.thinkingLevel === 'high'))

  await models.setDefaultModel('faux/faux-2')
  await models.setDefaultModel()
  await chk(inherited.id, 'high')
  assert.equal((await sdkAgent(kernel, inherited.id)).model?.modelId, 'faux-2')
})

it('conversation override isolation, Profile save/switch inheritance, and model-less thinking sync', async (t) => {
  const { kernel, convs, models, chk, saveAndAlign } = await openFixture(t)
  // Model-less thinking sync + clearing model removes stale SDK model.
  await models.setDefaultModel(undefined, 'high')
  const noModel = await convs.createConversation()
  for (const id of [1, noModel.id]) { await chk(id, 'high'); assert.equal((await sdkAgent(kernel, id)).model, undefined) }
  await models.setDefaultModel('faux/faux-1')
  await models.setDefaultModel('')
  assert.deepEqual([convs.getConversation(noModel.id).model, (await sdkAgent(kernel, noModel.id)).model], ['', undefined])
  await chk(noModel.id, 'high')
  await convs.updateConversation(noModel.id, { thinkingLevel: 'max' })
  await models.setDefaultModel(undefined, '')
  await chk(noModel.id, 'max', 'max')
  await convs.updateConversation(noModel.id, { thinkingLevel: null })
  await chk(noModel.id, '')

  // Conversation override stays isolated and falls back to Profile -> global -> '' when cleared.
  await models.setDefaultModel('faux/faux-1', 'low')
  await kernel.services.profiles.save({ id: 'expert', name: 'expert', thinkingLevel: 'medium' })
  const conv = await convs.createConversation({ profileId: 'expert' })
  await chk(conv.id, 'medium')
  await convs.updateConversation(conv.id, { thinkingLevel: 'max' })
  await models.setDefaultModel(undefined, 'high')
  await saveAndAlign('expert', { thinkingLevel: 'minimal' })
  await chk(conv.id, 'max', 'max')
  await convs.updateConversation(conv.id, { thinkingLevel: null })
  await chk(conv.id, 'minimal')
  await saveAndAlign('expert')
  await chk(conv.id, 'high')
  await models.setDefaultModel(undefined, '')
  await chk(conv.id, '')
  assert.equal((await sdkAgent(kernel, conv.id)).model?.modelId, 'faux-1')

  // Profile save refreshes model & thinking; Profile switch recomputes while retaining explicit overrides.
  await models.setDefaultModel('faux/faux-1', 'low')
  await kernel.services.profiles.save({ id: 'expert', name: 'expert', model: 'faux/faux-1', thinkingLevel: 'medium' })
  const conv2 = await convs.createConversation({ profileId: 'expert' })
  await saveAndAlign('expert', { model: 'faux/faux-2', thinkingLevel: 'high' })
  await chk(conv2.id, 'high')
  assert.equal((await sdkAgent(kernel, conv2.id)).model?.modelId, 'faux-2')
  await convs.updateConversation(conv2.id, { profileId: 'assistant' })
  await chk(conv2.id, 'low')
  await convs.updateConversation(conv2.id, { thinkingLevel: 'off', model: 'faux/faux-2' })
  await convs.updateConversation(conv2.id, { profileId: 'expert' })
  await chk(conv2.id, 'off', 'off')
  await convs.updateConversation(conv2.id, { profileId: 'assistant', thinkingLevel: null, model: null })
  await chk(conv2.id, 'low')
  assert.equal((await sdkAgent(kernel, conv2.id)).model?.modelId, 'faux-1')
})

it('restarts recompute root/regular inheritance and preserve modelOverride & thinking overrides', async (t) => {
  const { dir, kernel, convs, models } = await openFixture(t)
  await models.setDefaultModel('faux/faux-1', 'low')
  await kernel.services.profiles.save({ id: 'expert', name: 'expert', model: 'faux/faux-2' })
  const upserts = recordUpserts(kernel)
  t.onTestFinished(upserts.stop)

  const [inherited, overridden, cleared, profInh, explicitModel] = [
    await convs.createConversation(),
    await convs.createConversation(),
    await convs.createConversation(),
    await convs.createConversation({ profileId: 'expert' }),
    await convs.createConversation({ model: 'faux/faux-2' }),
  ]
  assert.deepEqual(
    [inherited.modelOverride, profInh.model, profInh.modelOverride, explicitModel.model, explicitModel.modelOverride],
    [undefined, 'faux/faux-2', undefined, 'faux/faux-2', 'faux/faux-2'],
  )
  const updM = await convs.updateConversation(inherited.id, { model: 'faux/faux-2' })
  assert.deepEqual([updM.model, updM.modelOverride], ['faux/faux-2', 'faux/faux-2'])
  assert.ok(upserts.frames.some((c) => c.id === inherited.id && c.modelOverride === 'faux/faux-2'))
  const clrM = await convs.updateConversation(inherited.id, { model: null })
  assert.deepEqual([clrM.model, clrM.modelOverride], ['faux/faux-1', undefined])

  await convs.updateConversation(1, { thinkingLevel: 'max' })
  await convs.updateConversation(overridden.id, { thinkingLevel: 'off' })
  await convs.updateConversation(cleared.id, { thinkingLevel: 'high' })
  await convs.updateConversation(cleared.id, { thinkingLevel: null })
  await kernel.close()

  writeFileSync(join(dir, 'config.json'), JSON.stringify({ model: 'faux/faux-2', thinkingLevel: 'medium' }))
  const r1 = await openTwoModel(dir)
  try {
    for (const [id, eff, ov] of [[1, 'max', 'max'], [inherited.id, 'medium'], [overridden.id, 'off', 'off'], [cleared.id, 'medium']] as const) {
      await assertThinking(r1, id, eff, ov)
    }
    assert.deepEqual(
      [r1.conversations.getConversation(inherited.id).modelOverride, r1.conversations.getConversation(profInh.id).modelOverride, r1.conversations.getConversation(explicitModel.id).modelOverride],
      [undefined, undefined, 'faux/faux-2'],
    )
    await r1.conversations.updateConversation(1, { thinkingLevel: null })
    await r1.services.profiles.save({ id: 'assistant', name: 'assist', thinkingLevel: 'high' })
  } finally {
    await r1.close()
  }

  const r2 = await openTwoModel(dir)
  t.onTestFinished(() => r2.close())
  for (const [id, eff, ov] of [[1, 'high'], [inherited.id, 'high'], [overridden.id, 'off', 'off']] as const) {
    await assertThinking(r2, id, eff, ov)
  }
  assert.equal((await sdkAgent(r2, inherited.id)).model?.modelId, 'faux-2')
})

it('fork preserves thinking override, concurrent updates serialize, and spawn/resume syncs effort', async (t) => {
  const { kernel, convs, models, chk } = await openFixture(t)
  await models.setDefaultModel('faux/faux-1', 'low')
  const conv = await convs.createConversation()
  await convs.updateConversation(conv.id, { thinkingLevel: 'high' })
  kernel.__faux.setResponses([fauxAssistantMessage('fork source answer')])
  await convs.submitInput(conv.id, 'answer')
  await convs.waitForIdle(conv.id)
  const entry = (await convs.getConversationDetail(conv.id)).entries.findLast((e) => e.kind === 'pi.assistant')!
  await convs.updateConversation(conv.id, { thinkingLevel: 'max' })
  const forked = await convs.forkConversation(conv.id, { entryId: Number(entry.id) })
  await models.setDefaultModel(undefined, 'medium')
  await chk(forked.id, 'max', 'max')
  await convs.updateConversation(forked.id, { thinkingLevel: null })
  await chk(forked.id, 'medium')
  await chk(conv.id, 'max', 'max')

  const raceConv = await convs.createConversation()
  await Promise.all([
    models.setDefaultModel(undefined, 'low'),
    convs.updateConversation(raceConv.id, { thinkingLevel: 'high', title: 'keep title' }),
    convs.alignProfileConversations('assistant'),
  ])
  await chk(raceConv.id, 'high', 'high')
  assert.equal(convs.getConversation(raceConv.id).title, 'keep title')
  assert.ok(convs.getConversation(raceConv.id).stateChangeSeq > raceConv.stateChangeSeq)

  await kernel.services.profiles.save({ id: 'expert', name: 'expert', thinkingLevel: 'medium' })
  kernel.__faux.setResponses(Array.from({ length: 5 }, (_, i) => fauxAssistantMessage(`answer ${i}`)))
  const spawn = async (agentType: string, effort?: string) => {
    let child = 0
    await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, agentType, prompt: 'answer', effort, onResolved: (info) => { child = info.conversationId ?? 0 } })
    assert.ok(child > 0)
    return child
  }
  const [globalChild, profileChild, effortChild] = [await spawn('assistant'), await spawn('expert'), await spawn('expert', 'high')]
  for (const [id, eff, ov] of [[globalChild, 'low'], [profileChild, 'medium'], [effortChild, 'high', 'high']] as const) await chk(id, eff, ov)
  await models.setDefaultModel(undefined, 'max')
  for (const [id, eff, ov] of [[globalChild, 'max'], [profileChild, 'medium'], [effortChild, 'high', 'high']] as const) await chk(id, eff, ov)
  await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, resume: String(effortChild), prompt: 'continue', effort: 'off' })
  await chk(effortChild, 'off', 'off')
  await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, resume: String(effortChild), prompt: 'continue' })
  await chk(effortChild, 'off', 'off')
  assert.equal(kernel.__faux.state.callCount, 6)
  await convs.updateConversation(effortChild, { thinkingLevel: null })
  await chk(effortChild, 'medium')
})

it('per-model defaults: precedence, persistence, atomic validation, slashed startup load, and corrupt shapes', async (t) => {
  const { dir, kernel, convs, models, chk, saveAndAlign } = await openFixture(t)
  await models.setDefaultModel('faux/faux-1', 'low')
  await kernel.services.profiles.save({ id: 'expert', name: 'expert', thinkingLevel: 'medium' })
  const conv = await convs.createConversation({ profileId: 'expert' })
  await chk(conv.id, 'medium')

  await models.setModelThinkingDefault('faux/faux-1', 'high')
  await chk(conv.id, 'high')
  await chk((await convs.createConversation({ profileId: 'expert', model: 'faux/faux-2' })).id, 'medium')

  await convs.updateConversation(conv.id, { thinkingLevel: 'max' })
  await chk(conv.id, 'max', 'max')
  await convs.updateConversation(conv.id, { thinkingLevel: null })
  await chk(conv.id, 'high')

  await models.setModelThinkingDefault('faux/faux-1', '')
  await chk(conv.id, 'medium')
  await saveAndAlign('expert')
  await chk(conv.id, 'low')

  await models.setModelThinkingDefault('faux/faux-2', 'max')
  await chk(1, 'low')
  await chk((await convs.createConversation({ model: 'faux/faux-2', profileId: 'expert' })).id, 'max')

  // Persistence, field removal when empty, atomic validation
  await models.setModelThinkingDefault('faux/faux-1', 'high')
  assert.deepEqual(readCfg(dir)['modelThinkingLevels'], { 'faux/faux-2': 'max', 'faux/faux-1': 'high' })
  await models.setModelThinkingDefault('faux/faux-1', '')
  assert.deepEqual((await models.listModels()).modelThinkingLevels, { 'faux/faux-2': 'max' })
  await models.setModelThinkingDefault('faux/faux-2', '')
  assert.deepEqual(['modelThinkingLevels' in readCfg(dir), (await models.listModels()).modelThinkingLevels], [false, undefined])

  await models.setDefaultModel(undefined, '')
  await assertRejectsCode(() => models.setDefaultModel(undefined, 'low', undefined, undefined, { 'faux/faux-1': 'bogus' } as never), 'validation_error')
  assert.deepEqual([readCfg(dir)['thinkingLevel'], readCfg(dir)['modelThinkingLevels']], [undefined, undefined])

  await models.setDefaultModel(undefined, 'low', undefined, undefined, undefined, { model: 'faux/faux-1', level: 'high' })
  assert.deepEqual([readCfg(dir)['thinkingLevel'], readCfg(dir)['modelThinkingLevels']], ['low', { 'faux/faux-1': 'high' }])
  await assertRejectsCode(() => models.setDefaultModel(undefined, 'medium', undefined, undefined, undefined, { model: 'faux/faux-2', level: 'bogus' }), 'validation_error')
  assert.deepEqual([readCfg(dir)['thinkingLevel'], readCfg(dir)['modelThinkingLevels']], ['low', { 'faux/faux-1': 'high' }])

  for (const [ref, lvl] of [['no-slash-ref', 'high'], ['faux/faux-1', 'bogus'], ['', 'high']] as const) {
    await assertRejectsCode(() => models.setModelThinkingDefault(ref, lvl), 'validation_error')
  }
  await models.setModelThinkingDefault('faux/faux-1', '')
  assert.equal('modelThinkingLevels' in readCfg(dir), false)

  // Startup loads slashed model IDs; corrupt shapes fail explicitly
  const dir2 = useTempDir(t, 'helmx-thinking-permodel-')
  writeFileSync(join(dir2, 'config.json'), JSON.stringify({ model: 'faux/faux-1', modelThinkingLevels: { 'faux/faux-1': 'high', 'faux/vendored/nested': 'max' } }))
  const k2 = await openTwoModel(dir2)
  try {
    await assertThinking(k2, (await k2.conversations.createConversation()).id, 'high')
    await assertThinking(k2, (await k2.conversations.createConversation({ model: 'faux/vendored/nested' })).id, 'max')
  } finally {
    await k2.close()
  }
  for (const bad of [{ 'faux/faux-1': '' }, { 'no-slash-ref': 'high' }, { 'faux/faux-1': 7 }, ['faux/faux-1']]) {
    writeFileSync(join(dir2, 'config.json'), JSON.stringify({ modelThinkingLevels: bad }))
    await assertRejectsCode(() => openTwoModel(dir2), 'config_corrupt')
  }
})

it('ModelRegistry preserves defaults, emits tier diagnostics, names corrupt fields, and checks disabled models', async (t) => {
  const dir = useTempDir(t, 'helmx-model-reg-fixes-')
  const diagnostics: Array<{ source: string; error?: string }> = []
  let failAlign = false
  const registry = makeRegistry(
    dir,
    {
      alignAllConversations: async () => { if (failAlign) throw new Error('align boom') },
      emitDiagnostic: (e) => diagnostics.push({ source: e.source, ...(e.error !== undefined ? { error: String(e.error) } : {}) }),
    },
    { model: 'faux/faux-1', thinkingLevel: 'medium', compactionThinkingLevel: 'low' },
  )
  assert.deepEqual([registry.defaultThinkingLevel, registry.defaultCompactionThinkingLevel], ['medium', 'low'])

  let tierListener: (() => void | Promise<void>) | undefined
  let capListener: (() => void) | undefined
  let hasTiers = true
  registry.bindPluginHost({
    consumeCapability: () => hasTiers ? [{
      pluginId: 'test:tiers',
      impl: { getTiers: () => ({ fast: { model: 'faux/faux-1' } }), onChanged: (cb: () => void | Promise<void>) => { tierListener = cb; return () => { tierListener = undefined } } },
    }] as never : [],
    onCapabilityChanged: (_cap, cb) => { capListener = cb; return () => { capListener = undefined } },
  })
  failAlign = true
  await tierListener?.()
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(diagnostics.some((d) => d.source === 'models.tier_changed' && (d.error ?? '').includes('align boom')))
  hasTiers = false
  capListener?.()
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(diagnostics.some((d) => d.source === 'models.tier_align' && (d.error ?? '').includes('align boom')))
  await registry.dispose()

  for (const [cfg, field] of [
    [{ compactionThinkingLevel: 'bogus' }, 'config.json.compactionThinkingLevel'],
    [{ modelThinkingLevels: { 'faux/faux-1': 'bogus' } }, "config.json.modelThinkingLevels['faux/faux-1']"],
  ] as const) {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg))
    await assert.rejects(() => makeRegistry(dir).loadDefaultsFromConfig(), (e: unknown) => e instanceof HelmxError && e.code === 'config_corrupt' && e.message.includes(field))
  }

  const { models } = await openFixture(t)
  await models.setModelThinkingDefault('faux/faux-1', 'high')
  await models.setDisabledModels('faux', ['faux-1'])
  for (const fn of [
    () => models.setModelThinkingDefault('faux/faux-1', 'medium'),
    () => models.setDefaultModel(undefined, undefined, undefined, undefined, { 'faux/faux-1': 'low' }),
    () => models.setDefaultModel(undefined, undefined, undefined, undefined, undefined, { model: 'faux/faux-1', level: 'low' }),
  ]) await assertRejectsCode(fn, 'model_disabled')
  await models.setModelThinkingDefault('faux/faux-1', '')
  assert.deepEqual(models.modelThinkingLevels, {})
  await models.setDefaultModel(undefined, undefined, undefined, undefined, undefined, { model: 'faux/faux-1', level: '' })
  assert.deepEqual(models.modelThinkingLevels, {})
})
