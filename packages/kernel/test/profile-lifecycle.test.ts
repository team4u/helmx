import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { test, vi } from 'vitest'
import { createBarrier, type CleanupRegistrar } from './helpers.js'
import { harnessOf, pauseLookup, sdkAgent } from './helpers/conv-fixture.js'
import { rejectsCode } from './helpers/errors.js'
import { expectApi } from './helpers/http-api.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'
import { openTestRuntimeCtx, submitAndWait, type TestRuntime } from './helpers/runtime-fixture.js'

function pauseAllocation(t: CleanupRegistrar, runtime: TestRuntime) {
  const harness = harnessOf(runtime)
  const allocate = harness.createConversation.bind(harness)
  const barrier = createBarrier(t)
  const spy = vi.spyOn(harness, 'createConversation').mockImplementationOnce(async (...args) => {
    const child = await allocate(...args)
    await barrier.wait()
    return child
  })
  t.onTestFinished(() => spy.mockRestore())
  return barrier
}

test('explicit child targets respect the parent profile before probing the directory', async t => {
  const { runtime, dir } = await openTestRuntimeCtx(t)
  const { conversations, profiles } = runtime
  await profiles.save({ id: 'restricted', restrictToCwd: true })
  const parent = await conversations.createConversation({ profileId: 'restricted' })
  const create = (cwd: string, nodeId?: string) => conversations.createConversation({ parentConversationId: parent.id, cwd, nodeId })
  await rejectsCode(create(dir, 'offline'), 'path_outside_workspace', 403)
  await rejectsCode(create(dirname(dir)), 'path_outside_workspace', 403)
  await rejectsCode(create('../outside'), 'path_outside_workspace', 403)
  await rejectsCode(create(join(dir, 'missing')), 'cwd_not_found', 400)
  const file = join(dir, 'ordinary-file')
  await writeFile(file, 'text')
  await rejectsCode(create(file), 'cwd_not_found', 400)
  const sub = join(dir, 'sub')
  await mkdir(sub)
  assert.equal((await create(dir)).cwd, dir)
  assert.equal((await create(sub)).cwd, sub)
})

test('registration rejects a changed parent target and a tightened profile after SDK allocation', async t => {
  const { runtime, dir } = await openTestRuntimeCtx(t)
  const { conversations, profiles } = runtime
  const profileId = 'parent'
  await profiles.save({ id: profileId })
  const { id } = await conversations.createConversation({ profileId })
  const barrier = pauseAllocation(t, runtime)
  const inherited = conversations.createConversation({ parentConversationId: id })
  await barrier.entered
  await conversations.updateConversation(id, { cwd: join(dir, 'profiles') })
  barrier.release()
  await rejectsCode(inherited, 'parent_configuration_changed', 409)

  const tightened = pauseAllocation(t, runtime)
  const explicit = conversations.createConversation({ parentConversationId: id, cwd: dir })
  await tightened.entered
  await profiles.save({ id: profileId, restrictToCwd: true })
  tightened.release()
  await rejectsCode(explicit, 'path_outside_workspace', 403)
  assert.deepEqual(conversations.listConversations({ parentConversationId: id }), [])
})

test('concurrent creation, profile switch and fork each prevent deletion through registration', async t => {
  const { runtime, faux } = await openTestRuntimeCtx(t)
  const { conversations, profiles } = runtime
  const profileId = 'worker'
  await profiles.save({ id: profileId })
  const cannotDelete = () => expectApi(runtime, 'DELETE', `/api/profiles/${profileId}`, undefined, 409, 'profile_in_use')
  const creating = pauseAllocation(t, runtime)
  const created = conversations.createConversation({ profileId })
  await creating.entered
  await cannotDelete()
  const switching = pauseLookup(t, runtime, 'conversation', 1)
  const changed = conversations.updateConversation(1, { profileId })
  await switching.entered
  creating.release()
  await conversations.deleteConversation((await created).id)
  await cannotDelete()
  switching.release()
  assert.equal((await changed).profileId, profileId)

  faux.setResponses([fauxAssistantMessage('anchor')])
  await submitAndWait(conversations, 1, 'seed')
  const forking = pauseLookup(t, runtime, 'conversation', 1)
  const forked = conversations.forkConversation(1)
  await forking.entered
  await conversations.updateConversation(1, { profileId: 'assistant' })
  await cannotDelete()
  forking.release()
  const child = await forked
  assert.equal(child.profileId, profileId)
  await cannotDelete()
  await conversations.deleteConversation(child.id)
  await expectApi(runtime, 'DELETE', `/api/profiles/${profileId}`)
  assert.equal(await profiles.get(profileId), undefined)
})

test('native spawn holds its profile until registration and releases it on rejection', async t => {
  const { runtime } = await openTestRuntimeCtx(t)
  const profileId = 'native-worker'
  await runtime.profiles.save({ id: profileId })
  const parent = await runtime.conversations.createConversation()
  const gate = pauseAllocation(t, runtime)
  const spawn = runtime.agentSpawn.spawnAgent({ parentConversationId: parent.id, agentType: profileId, prompt: 'launch' })
  await gate.entered
  await expectApi(runtime, 'DELETE', `/api/profiles/${profileId}`, undefined, 409, 'profile_in_use')
  await runtime.conversations.deleteConversation(parent.id)
  gate.release()
  await rejectsCode(spawn, 'not_found', 404)
  await expectApi(runtime, 'DELETE', `/api/profiles/${profileId}`)
})

test('a deletion already inside the final usage check excludes new bindings until removal', async t => {
  const { runtime: { profiles, conversations } } = await openTestRuntimeCtx(t)
  const profileId = 'retiring'
  await profiles.save({ id: profileId })
  const checking = createBarrier(t)
  const deletion = profiles.delete(profileId, { isProfileInUse: async () => { await checking.wait(); return false } })
  await checking.entered
  await rejectsCode(conversations.createConversation({ profileId }), 'profile_deleting', 409)
  await rejectsCode(conversations.updateConversation(1, { profileId }), 'profile_deleting', 409)
  checking.release()
  await deletion
  await rejectsCode(conversations.createConversation({ profileId }), 'validation_error', 400)
  assert.equal(conversations.getConversation(1).profileId, 'assistant')
})

test('disabling a profile owner during SDK writes blocks both fork and switch at commit', async t => {
  const { runtime, faux, dir } = await openTestRuntimeCtx(t, { fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-2' }] } })
  const { conversations, profiles, plugins } = runtime
  const before = await sdkAgent(runtime, 1)
  const profileId = 'managed', owner = 'test:owner'
  await plugins.register(makeTestPlugin(owner))
  await profiles.save({ id: profileId, managedByPlugin: owner, model: 'faux/faux-2', thinkingLevel: 'high' })
  const source = await conversations.createConversation({ profileId })
  faux.setResponses([fauxAssistantMessage('anchor')])
  await submitAndWait(conversations, source.id, 'seed')
  const harness = harnessOf(runtime)
  const lookup = harness.conversation.bind(harness)
  const switching = createBarrier(t), forking = createBarrier(t)
  const spy = vi.spyOn(harness, 'conversation').mockImplementation(async (id, ctx) => {
    const sdk = await lookup(id, ctx)
    if (sdk && Number(id) === 1) {
      const configure = sdk.configure.bind(sdk)
      sdk.configure = async (...args) => { await configure(...args); await switching.wait() }
    }
    if (sdk && Number(id) === source.id) {
      const fork = sdk.fork.bind(sdk)
      sdk.fork = async (...args) => { const child = await fork(...args); await forking.wait(); return child }
    }
    return sdk
  })
  t.onTestFinished(() => spy.mockRestore())
  const change = conversations.updateConversation(1, { profileId, cwd: join(dir, 'profiles') })
  const fork = conversations.forkConversation(source.id)
  await Promise.all([switching.entered, forking.entered])
  await plugins.disable(owner)
  switching.release()
  forking.release()
  await Promise.all([rejectsCode(change, 'profile_inactive', 400), rejectsCode(fork, 'profile_inactive', 400)])
  assert.equal(conversations.getConversation(1).profileId, 'assistant')
  const after = await sdkAgent(runtime, 1)
  assert.deepEqual([after.cwd, after.model, after.thinkingLevel], [before.cwd, before.model, before.thinkingLevel])
  assert.deepEqual(conversations.listConversations({ profileId }).map(c => c.id), [source.id])
  await rejectsCode(conversations.forkConversation(source.id), 'profile_inactive', 400)
  await rejectsCode(runtime.agentSpawn.spawnAgent({ parentConversationId: 1, agentType: profileId, prompt: 'blocked' }), 'profile_inactive', 400)
})
