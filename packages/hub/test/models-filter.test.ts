/**
 * 模型目录禁用过滤端到端、多 provider 隔离、跨重启持久化与 providers/models 互斥回归测试。
 */
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import assert from 'node:assert/strict'
import { createMagpiePlugin } from '@helmx/plugins/magpie'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, test } from 'vitest'
import { createHubTestApp, isHelmxErr, makeFauxModels, openHubTestEnv, useTempDir, type HubHttpTestEnv } from './helpers/hub-test-env.js'

type CatalogBody = { models: Array<{ provider: string; modelId: string; disabled?: boolean; available?: boolean }> }

let env: HubHttpTestEnv
beforeAll(async () => {
  env = await openHubTestEnv({ transport: 'http', builtinFactories: [], prefix: 'helmx-models-filter-', fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-2' }, { id: 'nested/model' }] } })
})
afterEach(async () => { if (env) await env.call('PUT', '/api/models/filter', { disabledModels: [] }) })
afterAll(async () => { await env?.close() })

const readConfig = (dir: string) => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>

test('PUT /api/models/filter 设置与清空、GET /api/models 标注、config.json 持久化、参数校验与 models.changed 广播', async () => {
  const seenEvents: Array<{ providers: unknown }> = []
  const off = env.kernel.events.subscribe((f) => {
    const ev = f.event as { type: string; payload?: { providers?: unknown } }
    if (ev.type === 'models.changed') {
      seenEvents.push(ev.payload as { providers: unknown })
    }
  })
  try {
    const before = (await env.call<CatalogBody>('GET', '/api/models')).body.models.filter((m) => m.provider === 'faux')
    assert.ok(before.length === 3 && before.every((m) => m.disabled === undefined))

    const put = await env.call<{ catalog: CatalogBody }>('PUT', '/api/models/filter', { provider: 'faux', disabledModels: ['faux-2'] })
    const dis = put.body.catalog.models.find((m) => m.provider === 'faux' && m.modelId === 'faux-2')
    assert.deepEqual([put.status, dis?.disabled, dis?.available, put.body.catalog.models.find((m) => m.provider === 'faux' && m.modelId === 'faux-1')?.disabled], [200, true, true, undefined])
    assert.equal((await env.call<CatalogBody>('GET', '/api/models')).body.models.find((m) => m.provider === 'faux' && m.modelId === 'faux-2')?.disabled, true)
    assert.deepEqual(readConfig(env.dataDir).disabledModels, { faux: ['faux-2'] })

    assert.equal((await env.call('PUT', '/api/models/filter', { provider: 'faux', disabledModels: [] })).status, 200)
    assert.equal('disabledModels' in readConfig(env.dataDir), false)
    assert.equal((await env.call('PUT', '/api/models/filter', { disabledModels: [] })).status, 200)
    assert.deepEqual(seenEvents, [{ providers: ['faux'] }, { providers: ['faux'] }, { providers: [] }])

    for (const bad of [{}, { disabledModels: ['x'] }, { provider: 'faux', disabledModels: [''] }, { provider: 'faux', disabledModels: [1] }, { provider: 'faux', disabledModels: [], extra: 1 }]) {
      assert.equal((await env.call('PUT', '/api/models/filter', bad)).status, 400)
    }
    const slashed = await env.call<{ catalog: CatalogBody }>('PUT', '/api/models/filter', { provider: 'faux', disabledModels: ['nested/model'] })
    assert.deepEqual([slashed.status, slashed.body.catalog.models.find((m) => m.modelId === 'nested/model')?.disabled], [200, true])
    assert.equal((await env.call('PUT', '/api/models/filter', { provider: 'faux', disabledModels: ['not-in-catalog'] })).status, 200)
    assert.deepEqual(readConfig(env.dataDir).disabledModels, { faux: ['not-in-catalog'] })
  } finally { off() }
})

test('禁用模型执行门禁：会话/默认模型/Profile/原生 spawn 三路径与 resume 均 409 model_disabled，重启用恢复', async () => {
  await env.call('PUT', '/api/models/filter', { provider: 'faux', disabledModels: ['faux-2'] })
  const created = await env.call<{ error: { code: string } }>('POST', '/api/conversations', { model: 'faux/faux-2' })
  assert.deepEqual([created.status, created.body.error.code], [409, 'model_disabled'])

  const conv = await env.kernel.conversations.createConversation({ title: 'filter-guard' })
  assert.equal((await env.call('PATCH', `/api/conversations/${conv.id}`, { model: 'faux/faux-2' })).status, 409)

  await env.call('PUT', '/api/models/filter', { provider: 'faux', disabledModels: ['faux-1'] })
  assert.equal((await env.call('POST', `/api/conversations/${conv.id}/input`, { text: 'hi' })).status, 409)
  assert.equal((await env.call('PUT', '/api/models/default', { model: 'faux/faux-1' })).status, 409)
  assert.equal((await env.call('PUT', '/api/models/default', { compactionModel: 'faux/faux-1' })).status, 409)

  await env.call('PUT', '/api/models/filter', { provider: 'faux', disabledModels: ['faux-2'] })
  env.faux.setResponses([fauxAssistantMessage('ok')])
  assert.equal((await env.call('POST', `/api/conversations/${conv.id}/input`, { text: 'hi again' })).status, 202)
  await env.kernel.conversations.waitForIdle(conv.id)

  assert.equal((await env.call('POST', '/api/profiles', { id: 'disabled-bind', name: 'd', model: 'faux/faux-2' })).status, 409)
  assert.equal(await env.kernel.profiles.get('disabled-bind'), undefined)
  await env.kernel.profiles.save({ id: 'put-target', name: 'e', model: 'faux/faux-1' })
  assert.equal((await env.call('PUT', '/api/profiles/put-target', { name: 'r', model: 'faux/faux-2' })).status, 409)
  assert.equal((await env.kernel.profiles.get('put-target'))?.model, 'faux/faux-1')
  assert.equal((await env.call('PUT', '/api/profiles/put-target', { name: 'ok', model: 'faux/faux-1' })).status, 200)

  const sp = await env.kernel.conversations.createConversation({ title: 'spawn-parent' })
  await assert.rejects(() => env.kernel.agentSpawn.spawnAgent({ parentConversationId: sp.id, prompt: 'x', model: 'faux/faux-2' }), { code: 'model_disabled' })
  await env.kernel.profiles.save({ id: 'spawnable', name: 'S', model: 'faux/faux-2' })
  await assert.rejects(() => env.kernel.agentSpawn.spawnAgent({ parentConversationId: sp.id, prompt: 'x', agentType: 'spawnable' }), { code: 'model_disabled' })
  await env.kernel.models.setDisabledModels('faux', ['faux-1', 'faux-2'])
  await assert.rejects(() => env.kernel.agentSpawn.spawnAgent({ parentConversationId: sp.id, prompt: 'x' }), { code: 'model_disabled' })
  assert.equal(env.kernel.conversations.listConversations().filter((c) => c.parentConversationId === sp.id).length, 0)

  await env.kernel.models.setDisabledModels('faux', [])
  env.faux.setResponses([fauxAssistantMessage('child-first')])
  assert.equal(await env.kernel.agentSpawn.spawnAgent({ parentConversationId: sp.id, prompt: 'x', model: 'faux/faux-2' }), 'child-first')
  const child = env.kernel.conversations.listConversations().find((c) => c.parentConversationId === sp.id)!
  assert.equal(child.model, 'faux/faux-2')

  await env.kernel.models.setDisabledModels('faux', ['faux-2'])
  const callsBefore = env.faux.state.callCount
  await assert.rejects(() => env.kernel.agentSpawn.spawnAgent({ parentConversationId: sp.id, resume: String(child.id), prompt: 'c' }), isHelmxErr('model_disabled', 409))
  assert.equal(env.faux.state.callCount, callsBefore)

  await env.kernel.models.setDisabledModels('faux', [])
  env.faux.setResponses([fauxAssistantMessage('resumed ok')])
  assert.equal(await env.kernel.agentSpawn.spawnAgent({ parentConversationId: sp.id, resume: String(child.id), prompt: 'c' }), 'resumed ok')
  assert.equal(env.kernel.conversations.listConversations().filter((c) => c.parentConversationId === sp.id).length, 1)
})

test('多 provider 隔离、重启恢复、config_corrupt 与 providers/models 互斥', async (t) => {
  const multiDir = join(useTempDir(t, 'helmx-models-multi-'), 'hub')
  const multiEnv = await openHubTestEnv({
    transport: 'http', builtinFactories: [],
    dataDir: multiDir, cwd: multiDir,
    providers: [fauxProvider({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] }).provider, fauxProvider({ provider: 'faux-b', models: [{ id: 'other-1' }] }).provider],
  })
  try {
    await multiEnv.call('PUT', '/api/models/filter', { provider: 'faux', disabledModels: ['faux-2'] })
    await multiEnv.call('PUT', '/api/models/filter', { provider: 'faux-b', disabledModels: ['other-1'] })
    const cat = (await multiEnv.call<CatalogBody>('GET', '/api/models')).body.models
    assert.deepEqual([cat.find((m) => m.modelId === 'faux-2')?.disabled, cat.find((m) => m.modelId === 'other-1')?.disabled, cat.find((m) => m.modelId === 'faux-1')?.disabled], [true, true, undefined])
    assert.ok((await multiEnv.call<{ catalog: CatalogBody }>('PUT', '/api/models/filter', { disabledModels: [] })).body.catalog.models.every((m) => m.disabled !== true))
    await multiEnv.call('PUT', '/api/models/filter', { provider: 'faux', disabledModels: ['faux-2'] })
  } finally { await multiEnv.close() }

  const restarted = await createHubTestApp({ builtinFactories: [], dataDir: multiDir, cwd: multiDir, fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-2' }] } })
  try {
    assert.equal((await restarted.kernel.models.listModels()).models.find((m) => m.modelId === 'faux-2')?.disabled, true)
    await assert.rejects(() => restarted.kernel.conversations.createConversation({ model: 'faux/faux-2' }), { code: 'model_disabled' })
  } finally { await restarted.app.close().catch(() => {}) }

  const corruptDir = useTempDir(t, 'helmx-models-corrupt-')
  writeFileSync(join(corruptDir, 'config.json'), JSON.stringify({ disabledModels: { faux: 'not-an-array' } }))
  await assert.rejects(() => createHubTestApp({ builtinFactories: [], dataDir: corruptDir, cwd: corruptDir }), { code: 'config_corrupt' })
  assert.equal(existsSync(join(corruptDir, 'config.json')), true)

  const mutexDir = useTempDir(t, 'helmx-models-mutex-')
  const { models, faux } = makeFauxModels()
  await assert.rejects(() => createHubTestApp({ builtinFactories: [], dataDir: mutexDir, cwd: mutexDir, models, providers: [faux.provider] }), isHelmxErr('validation_error', 400))
  const { app } = await createHubTestApp({ builtinFactories: [createMagpiePlugin], dataDir: mutexDir, cwd: mutexDir })
  try {
    const ids = app.kernel.models.listModelProviders().map((p) => p.id)
    assert.ok(ids.includes('faux') && ids.includes('magpie'))
  } finally { await app.close() }
})
