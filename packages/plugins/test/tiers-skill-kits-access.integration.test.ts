import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync, withFileLock } from '@helmx/env-io'
import type { ResourceAccessPolicy } from '@helmx/platform'
import { HELMX_SEARCH_CAPABILITY_ID, MODEL_TIERS_CAPABILITY_ID, conversationResource, type ModelTiersCapability, type PluginSearchProvider, type ResourceRef } from '@helmx/protocol'
import { test, vi } from 'vitest'
import { createTiersPlugin, TIERS_PLUGIN_ID as tiers } from '../src/tiers.js'
import { createSkillKitsPlugin, SKILL_KITS_PLUGIN_ID as kits } from '../src/skill-kits.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID as projects } from '../src/projects.js'
import { deferred, openMinimalRuntime } from './helpers/plugin-test-env.js'

type Role = ResourceAccessPolicy['subjects'][number]['grants'][number]['role']
const denied = { code: 'resource_forbidden', status: 403 }
const ref = (provider: string, kind: string, id = 'all'): ResourceRef => ({ provider, kind, id })
const hub = ref('core:hub', 'hub', 'local')
const policy = (dataDir: string) => (...grants: [ResourceRef, Role][]) => {
  atomicWriteFileSync(join(dataDir, 'resource-access', 'policy.json'), JSON.stringify({
    version: 1, groups: [], subjects: [{ id: 'agent:1', groups: [], grants: grants.map(([scope, role]) => ({ scope, role })) }],
  } satisfies ResourceAccessPolicy))
}

test('Tiers 对列表、模板内容、搜索、提示和写返回值逐项授权，强制替换不能覆盖隐藏档位', async t => {
  const { kernel, dataDir } = await openMinimalRuntime([createTiersPlugin()], { t })
  const { plugins } = kernel
  const grant = policy(dataDir)
  const catalog = ref(tiers, 'catalog')
  const hidden = ref(tiers, 'tier', 'private')
  const tpl = ref(tiers, 'template', 'preset')
  const call = (id: string, input = {}) => plugins.invokeAction(tiers, id, input, { conversationId: 1 }, { surface: 'run_action' })
  const binding = { model: 'faux/faux-1' }
  grant([catalog, 'Admin'])
  await call('replace', { tiers: { private: { ...binding, description: 'Confidential' }, public: binding } })
  await call('save_template', { id: 'preset', name: 'Hidden template' })
  grant([catalog, 'Viewer'])
  assert.match(JSON.stringify(await call('list')), /Confidential/)
  await assert.rejects(call('set', { id: 'public', ...binding }), denied)
  await assert.rejects(call('delete_template', { id: 'preset' }), denied)
  grant([catalog, 'Admin'], [tpl, 'None'])
  assert.doesNotMatch(JSON.stringify(await call('list')), /preset/)
  await assert.rejects(call('apply_template', { id: 'preset' }), denied)
  grant([catalog, 'Admin'], [hidden, 'None'])
  for (const result of [await call('list'), await call('set', { id: 'public', ...binding })]) {
    assert.match(JSON.stringify(result), /public/)
    assert.doesNotMatch(JSON.stringify(result), /Confidential|private|preset/)
  }
  const search = plugins.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)[0]!.impl
  const signal = new AbortController().signal
  assert.deepEqual(await search.search({ conversationId: 1, query: 'Confidential', limit: 10 }, signal), [])
  assert.deepEqual((await search.suggest!({ conversationId: 1, limit: 10, surface: { kind: 'models' } }, signal)).map(row => row.id), ['tier:public'])
  const hook = await plugins.runHook('before_turn', { conversation: kernel.conversations.getConversation(1), inputs: [], sections: [], tools: [], messages: [] })
  assert.match(JSON.stringify(hook), /tier\/public/)
  assert.doesNotMatch(JSON.stringify(hook), /Confidential/)
  for (const [id, input] of [
    ['replace', { tiers: {}, force: true }], ['remove', { id: 'private', force: true }],
    ['apply_template', { id: 'preset', force: true }], ['save_template', { id: 'copy', name: 'Snapshot' }],
    ['delete_template', { id: 'preset' }], ['save_template', { id: 'preset', name: 'Overwrite', tiers: { public: binding } }],
  ] as const) await assert.rejects(call(id, input), denied)
  grant([catalog, 'Admin'])
  const original = kernel.models.listModels.bind(kernel.models)
  const started = deferred<void>(), release = deferred<void>()
  const spy = vi.spyOn(kernel.models, 'listModels').mockImplementationOnce(async () => {
    started.resolve()
    await release.promise
    return original()
  })
  const pending = call('set', { id: 'late', ...binding })
  await started.promise
  const queued = call('delete_template', { id: 'preset' })
  grant([catalog, 'Viewer'])
  release.resolve()
  await Promise.all([assert.rejects(pending, denied), assert.rejects(queued, denied)])
  spy.mockRestore()
  const after = await call('list') as { tiers: { id: string }[]; templates: { id: string }[] }
  assert.deepEqual(after.tiers.map(tier => tier.id), ['private', 'public'])
  assert.deepEqual(after.templates.map(template => template.id), ['preset'])
  grant([catalog, 'Admin'])
  const provider = plugins.consumeCapability<ModelTiersCapability>(MODEL_TIERS_CAPABILITY_ID)[0]!.impl
  const stop = provider.onChanged!(() => grant())
  await assert.rejects(call('set', { id: 'committed', ...binding }), denied)
  stop?.()
  await assert.rejects(call('list'), denied)
  grant([catalog, 'Viewer'])
  assert.match(JSON.stringify(await call('list')), /committed/)
})

test('Skill Kits 复核资产、节点、套件、账本锁和导出披露，拒绝委托提权', async t => {
  const { kernel, dataDir } = await openMinimalRuntime([createSkillKitsPlugin()], { t })
  const grant = policy(dataDir)
  const call = (id: string, input = {}) => kernel.plugins.invokeAction(kits, id, input, { conversationId: 1 }, { surface: 'run_action' })
  const skill = join(dataDir, 'skills', 'demo')
  atomicWriteFileSync(join(skill, 'SKILL.md'), '---\nname: demo\ndescription: Test kit\n---\nDemo')
  atomicWriteFileSync(join(skill, 'helmx/kit.json'), JSON.stringify({ schemaVersion: 1, profiles: [{ id: 'reviewer', path: 'helmx/profile' }] }))
  atomicWriteFileSync(join(skill, 'helmx/profile/profile.json'), '{}')
  atomicWriteFileSync(join(skill, 'helmx/profile/SYSTEM.md'), 'Upstream')
  await kernel.profiles.save({ id: 'reviewer', skills: ['helper'], system: 'Private instructions' })
  const ledger = join(dataDir, 'kits-state.json')
  const record = { id: 'demo' }
  const request = { skillId: 'shared', profiles: ['reviewer'] }
  const profile = ref('core:profiles', 'profile', 'reviewer')
  grant([hub, 'Viewer'])
  assert.match(JSON.stringify(await call('status')), /Private instructions/)
  await assert.rejects(call('record', record), denied)
  await assert.rejects(call('export', request), denied)
  grant([hub, 'Admin'], [profile, 'None'])
  assert.deepEqual(await call('status'), { kits: [] })
  await assert.rejects(call('record', record), denied)
  await assert.rejects(call('export', request), denied)
  assert.equal(existsSync(ledger), false)
  grant([hub, 'Admin'], [ref(kits, 'kit', 'demo'), 'None'])
  assert.deepEqual(await call('status'), { kits: [] })
  await assert.rejects(call('record', { ...record, remove: true }), denied)
  grant([hub, 'Admin'], [ref('core:nodes', 'node', 'local'), 'None'])
  await assert.rejects(call('status', { nodeId: 'local' }), denied)
  await assert.rejects(call('record', { ...record, conversationId: 1 }), denied)
  grant([hub, 'Admin'], [ref('core:templates', 'template', 'internal'), 'None'], [ref('core:plugins', 'plugin', 'internal'), 'None'])
  await assert.rejects(call('export', { ...request, templates: ['internal'] }), denied)
  for (const mode of ['bundle', 'source', 'reference']) {
    await assert.rejects(call('export', { ...request, plugins: [{ id: 'internal', mode }] }), denied)
  }
  grant([hub, 'Admin'], [ref('core:skills', 'skill', 'helper'), 'None'])
  await assert.rejects(call('export', { ...request, includeReferencedSkills: true }), denied)
  assert.match(JSON.stringify(await call('export', request)), /Private instructions/)
  grant([hub, 'Admin'])
  await call('record', record)
  const before = readFileSync(ledger, 'utf8')
  let pending!: Promise<unknown>
  await withFileLock(ledger, async () => {
    pending = call('record', { ...record, remove: true })
    grant([hub, 'Viewer'])
  })
  await assert.rejects(pending, denied)
  assert.equal(readFileSync(ledger, 'utf8'), before)
  grant([hub, 'Admin'])
  const read = kernel.profiles.getSystem.bind(kernel.profiles)
  const spy = vi.spyOn(kernel.profiles, 'getSystem').mockImplementationOnce(async id => {
    const value = await read(id)
    grant([hub, 'Admin'], [profile, 'None'])
    return value
  })
  await assert.rejects(call('export', request), denied)
  spy.mockRestore()
  grant()
  await assert.rejects(kernel.plugins.invokeAction(kits, 'export', request, {
    delegation: { subjects: ['agent:1'], query: false },
  }, { surface: 'plugin', callerPluginId: 'builtin:workflow' }), denied)
})

test('Skill Kits 对显式会话核对读取权限，扫描后移项会使在途读取失效', async t => {
  const { kernel, dataDir } = await openMinimalRuntime([createProjectsPlugin(), createSkillKitsPlugin()], { t })
  const create = (name: string) => kernel.plugins.invokeAction(projects, 'create', { name }) as Promise<{ id: string }>
  const a = await create('A'), b = await create('B')
  const { id } = await kernel.conversations.createConversation({ scope: { pluginId: projects, id: a.id } })
  const scan = () => kernel.plugins.invokeAction(kits, 'status', { conversationId: id }, { conversationId: 1 }, { surface: 'run_action' })
  const grant = policy(dataDir)
  grant([hub, 'Viewer'], [conversationResource(id), 'None'])
  await assert.rejects(scan(), denied)
  grant([hub, 'Viewer'])
  await scan()
  const list = kernel.templates.list.bind(kernel.templates)
  const spy = vi.spyOn(kernel.templates, 'list').mockImplementationOnce(async () => {
    await kernel.plugins.invokeAction(projects, 'move', { conversationId: id, fromProjectId: a.id, projectId: b.id })
    return list()
  })
  grant([hub, 'Admin'])
  await assert.rejects(scan(), { code: 'project_membership_conflict' })
  spy.mockRestore()
})
