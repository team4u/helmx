/** Global model config priority (`options.model > HELMX_MODEL > config.json.model`), Profile inheritance, and explicit error contracts. */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError } from '@helmx/protocol'
import { assertRejectsCode, cleanupDir, makeFauxModels, useTempDir } from './helpers.js'
import { installCleanModelEnv } from './helpers/conv-fixture.js'
import { openRuntime, openTestRuntime, writeProfile, type TestRuntime } from './helpers/runtime-fixture.js'

installCleanModelEnv()

async function openCfgRuntime(dir: string, opts: { model?: string; ids?: string[] } = {}): Promise<TestRuntime> {
  const { models, faux } = makeFauxModels({ models: (opts.ids ?? ['faux-1']).map((id) => ({ id })) })
  const rt = await openRuntime(dir, { models, ...(opts.model !== undefined ? { model: opts.model } : {}) })
  return Object.assign(rt, { __faux: faux })
}

async function sendAndAssertModel(kernel: TestRuntime, convId: number, reply: string, provider: string, modelId: string): Promise<void> {
  kernel.__faux.setResponses([fauxAssistantMessage(reply)])
  await kernel.conversations.submitInput(convId, 'question')
  await kernel.conversations.waitForIdle(convId)
  const detail = await kernel.conversations.getConversationDetail(convId, { limit: 50 })
  const entry = [...detail.entries].reverse().find((e) => e.kind === 'pi.assistant')
  const message = (entry?.model ?? [])[0] as { provider?: string; model?: string } | undefined
  assert.ok(message, 'assistant entry should preserve model message')
  assert.deepEqual([message.provider, message.model], [provider, modelId])
}

describe('config.json.model global model', () => {
  it('without options/env, config.model applies to root and new conversations and drives real faux requests', async (t) => {
    const dir = useTempDir(t, 'helmx-model-cfg-c1-')
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ model: 'faux/faux-1' }))
    const kernel = await openCfgRuntime(dir)
    t.onTestFinished(() => kernel.close())
    assert.equal(kernel.conversations.getConversation(1).model, 'faux/faux-1')
    assert.equal((await kernel.conversations.createConversation({})).model, 'faux/faux-1')
    await sendAndAssertModel(kernel, 1, 'config model answer', 'faux', 'faux-1')
    assert.ok(kernel.__faux.state.callCount >= 1)
  })

  it('throws config_corrupt explicitly on startup when config.model has invalid type/format', async (t) => {
    const root = useTempDir(t, 'helmx-model-cfg-bad-')
    for (const [sub, model] of [['num', 123], ['noslash', 'faux-1']] as const) {
      const dir = join(root, sub)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ model }))
      await assertRejectsCode(() => openCfgRuntime(dir), 'config_corrupt')
    }
  })
})

describe('global model source priority', () => {
  it('env overrides config; options overrides env+config and aligns existing conversations after restart', async (t) => {
    const dir = useTempDir(t, 'helmx-model-cfg-p2-')
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ model: 'faux/faux-2' }))
    process.env['HELMX_MODEL'] = 'faux/faux-1'
    t.onTestFinished(() => { delete process.env['HELMX_MODEL'] })

    const k1 = await openCfgRuntime(dir, { ids: ['faux-1', 'faux-2'] })
    let convId = 0
    try {
      const conv = await k1.conversations.createConversation({})
      convId = conv.id
      assert.equal(conv.model, 'faux/faux-1')
      await sendAndAssertModel(k1, convId, 'env answer', 'faux', 'faux-1')
    } finally {
      await k1.close()
    }

    const k2 = await openCfgRuntime(dir, { model: 'faux/faux-2', ids: ['faux-1', 'faux-2'] })
    t.onTestFinished(() => k2.close())
    assert.equal(k2.conversations.getConversation(convId).model, 'faux/faux-2')
    await sendAndAssertModel(k2, convId, 'options answer', 'faux', 'faux-2')
  })
})

describe('Profile.model, assistant precedence, and validation', () => {
  it('Profile overrides global; override overrides Profile; clearing falls back; empty model inherits global', async (t) => {
    const dir = useTempDir(t, 'helmx-model-cfg-p3-')
    writeProfile(dir, 'worker', { name: 'W', model: 'faux/faux-2' })
    writeProfile(dir, 'empty', { name: 'E', model: '' })
    const kernel = await openCfgRuntime(dir, { model: 'faux/faux-1', ids: ['faux-1', 'faux-2'] })
    t.onTestFinished(() => kernel.close())

    const conv = await kernel.conversations.createConversation({ profileId: 'worker' })
    assert.equal(conv.model, 'faux/faux-2')
    await sendAndAssertModel(kernel, conv.id, 'profile model answer', 'faux', 'faux-2')
    assert.equal((await kernel.conversations.updateConversation(conv.id, { model: 'faux/faux-1' })).model, 'faux/faux-1')
    assert.equal((await kernel.conversations.updateConversation(conv.id, { model: null })).model, 'faux/faux-2')
    assert.equal((await kernel.conversations.createConversation({ profileId: 'empty' })).model, 'faux/faux-1')
  })

  it('conversation #1 uses assistant Profile.model (above global) and persists after restart without global config', async (t) => {
    const dir = useTempDir(t, 'helmx-model-cfg-p4-')
    writeProfile(dir, 'assistant', { name: 'assist', model: 'faux/faux-2' })
    const k1 = await openCfgRuntime(dir, { model: 'faux/faux-1', ids: ['faux-1', 'faux-2'] })
    try {
      assert.equal(k1.conversations.getConversation(1).model, 'faux/faux-2')
      await sendAndAssertModel(k1, 1, 'conversation answer', 'faux', 'faux-2')
    } finally {
      await k1.close()
    }

    const k2 = await openCfgRuntime(dir, { ids: ['faux-1', 'faux-2'] })
    t.onTestFinished(() => k2.close())
    assert.equal(k2.conversations.getConversation(1).model, 'faux/faux-2')
    await sendAndAssertModel(k2, 1, 'after restart answer', 'faux', 'faux-2')
  })

  it('rejects missing explicit profileId / invalid model ref; binds once real Profile is created', async (t) => {
    const dir = useTempDir(t, 'helmx-model-cfg-p5-')
    const kernel = await openTestRuntime(t, { dir })
    assert.equal((await kernel.conversations.createConversation()).profileId, 'assistant')
    await assertRejectsCode(() => kernel.conversations.createConversation({ profileId: 'default' }), 'validation_error')
    writeProfile(dir, 'default', { name: 'D', model: 'faux/faux-1' })
    const conv = await kernel.conversations.createConversation({ profileId: 'default' })
    assert.deepEqual([conv.profileId, conv.model], ['default', 'faux/faux-1'])
    await assertRejectsCode(() => kernel.conversations.createConversation({ model: 'no-slash' }), 'validation_error')
  })

  it('corrupt JSON -> profile_read_failed; deleted -> profile_not_found / validation_error; zero faux calls', async (t) => {
    const dir = useTempDir(t, 'helmx-model-cfg-p6-')
    writeProfile(dir, 'worker', { name: 'W', model: 'faux/faux-1' })
    const kernel = await openCfgRuntime(dir)
    t.onTestFinished(() => kernel.close())
    const conv = await kernel.conversations.createConversation({ profileId: 'worker' })
    assert.equal(conv.model, 'faux/faux-1')

    const assertProfileErr = (fn: () => Promise<unknown>, code: string) =>
      assert.rejects(
        fn,
        (err: unknown) => err instanceof HelmxError && err.code === code && (err.details as { profileId?: string })?.profileId === 'worker',
      )

    writeFileSync(join(dir, 'profiles', 'worker', 'profile.json'), '{ broken json')
    await assertProfileErr(() => kernel.conversations.createConversation({ profileId: 'worker' }), 'profile_read_failed')
    await assertRejectsCode(() => kernel.conversations.updateConversation(conv.id, { title: 'x' }), 'profile_read_failed')
    await assertRejectsCode(() => kernel.conversations.submitInput(conv.id, 'question'), 'profile_read_failed')
    assert.equal(kernel.__faux.state.callCount, 0)

    await cleanupDir(join(dir, 'profiles', 'worker'))
    await assertProfileErr(() => kernel.conversations.submitInput(conv.id, 'question'), 'profile_not_found')
    await assertRejectsCode(() => kernel.conversations.updateConversation(conv.id, { title: 'y' }), 'profile_not_found')
    await assertRejectsCode(() => kernel.conversations.createConversation({ profileId: 'worker' }), 'validation_error')
    assert.equal(kernel.__faux.state.callCount, 0)
  })
})
