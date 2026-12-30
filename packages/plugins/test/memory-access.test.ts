import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFile, atomicWriteFileSync, withFileLock } from '@helmx/env-io'
import { ResourceAccessService, type ResourceAccessPolicy } from '@helmx/platform'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, conversationResource, createExternalMcpActionToolResolver,
  type ExternalAgentContextCapability, type ResourceRef,
} from '@helmx/protocol'
import { test, vi, type TestContext } from 'vitest'
import { createMemoryPlugin, MemoryStore, MEMORY_PLUGIN_ID as plugin, MEMORY_DEFAULT } from '../src/memory.js'
import { createProjectsPlugin } from '../src/projects.js'
import { DreamCandidates } from '../src/memory/candidates.js'
import { PROJECT_CONVENTIONS, type ProjectConventions } from '../src/memory/conventions.js'
import { openMemoryHost } from './helpers/memory-host.js'
import { createTempDir, deferred, FakeClock, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

const local = { provider: 'core:nodes', kind: 'node', id: 'local' }
const project = { provider: 'builtin:projects', kind: 'project', id: 'personal' }
const profile = { provider: 'core:profiles', kind: 'profile', id: 'assistant' }
const denied = { code: 'resource_forbidden' }
const memory = (id: string) => ({ provider: plugin, kind: 'memory', id })
type Grant = [ResourceRef, ResourceAccessPolicy['subjects'][number]['grants'][number]['role']]

async function fixture(t: TestContext) {
  const dataDir = createTempDir(t, 'memory-policy-')
  const resourceAccess = new ResourceAccessService(dataDir)
  const clock = new FakeClock(Date.UTC(2026, 0, 1))
  const calls: string[] = []
  const controls = { beforeCommit(): void | Promise<void> {}, beforeLock() {} }
  const { host, store, conversations } = await openMemoryHost(t, {
    dataDir, withCoder: true, pluginOptions: { dream: { clock: clock.api } },
    overrides: files => ({ resourceAccess,
      async completeText(input) {
        calls.push(input.text)
        await controls.beforeCommit()
        return '{"memory":"updated"}'
      },
      withFileLock(path, fn, opts) {
        controls.beforeLock()
        return files.withFileLock(path, fn, opts)
      },
    }),
  })
  const dir = join(dataDir, 'resource-access')
  mkdirSync(dir, { recursive: true })
  const grant = (id: string, ...grants: Grant[]) => atomicWriteFileSync(join(dir, 'policy.json'), JSON.stringify({
    version: 1, groups: [], subjects: [{ id, groups: [], grants: grants.map(([scope, role]) => ({ scope, role })) }],
  }))
  const invoke = <T = unknown>(action: string, input: object = {}) => host.invokeAction(plugin, action, input,
    { conversationId: 1 }, { surface: 'run_action' }) as Promise<T>
  grant('agent:1', [project, 'Editor'], [conversationResource(1), 'Participant'], [local, 'Editor'])
  const conversation = conversations.get(1)!
  const collect = () => host.runHook('turn_settled', { conversation, outcome: 'completed', settledAt: clock.api.now(),
    inputs: [{ id: '1', createdAt: clock.api.now(), origin: 'human', text: '以后每周五都要复核一次' }] })
  return { grant, invoke, host, store, dataDir, conversation, collect, controls, calls, clock }
}

test('按实际项目、角色授权，锁内撤权同时拦截工具、主题和讨论写入', async t => {
  const { grant, invoke, host, store, controls } = await fixture(t)
  grant('agent:1', [project, 'Editor'], [profile, 'Viewer'], [conversationResource(1), 'Viewer'], [local, 'Editor'])
  const projectInput = { scope: 'project', text: '项目约定' }
  await invoke('set', projectInput)
  assert.equal((await invoke<{ content: string }>('get', { projectId: 'personal' })).content, '项目约定')
  await assert.rejects(invoke('set', { ...projectInput, profileId: 'assistant' }), denied)
  await assert.rejects(invoke('get', { profileId: 'project:personal' }), { code: 'validation_error' })
  await assert.rejects(invoke('configure', { projectId: 'personal', enabled: false }), denied)
  await assert.rejects(invoke('dream_configure', { enabled: false }), denied)
  await assert.rejects(invoke('dream_configure', { enabled: false, projectId: 'personal' }), denied)
  const update = () => host.executeTool('update_memory', { mode: 'replace', text: 'changed' }, { conversationId: 1 })
  controls.beforeLock = () => grant('agent:1', [project, 'Viewer'], [conversationResource(1), 'Viewer'], [local, 'Editor'])
  await assert.rejects(update(), denied)
  await assert.rejects(invoke('delete', { projectId: 'personal', topic: 'test' }), denied)
  assert.equal((await invoke<{ content: string }>('get', { scope: 'project' })).content, '项目约定')
  grant('agent:1', [profile, 'Editor'], [local, 'Editor'])
  await assert.rejects(invoke('set', { profileId: 'assistant', text: '偏好', topic: 'style' }), denied)
  assert.deepEqual(await store.listTopics('assistant'), [])
  grant('agent:1', [memory('project:personal'), 'Admin'], [project, 'None'])
  await assert.rejects(invoke('get', { projectId: 'personal' }), denied)
  const conventions = host.consumeCapability<ProjectConventions>(PROJECT_CONVENTIONS)[0]!.impl
  await host.withInvocation({ surface: 'run_action' }, 1, async () => {
    assert.equal(conventions.enabled('personal'), false)
    await assert.rejects(conventions.append('personal', 'forbidden', () => {}), denied)
  })
})

test('真实项目归属在等待文件锁时移出再移回，旧工具调用不能落盘', async t => {
  const { kernel, dataDir } = await openMinimalRuntime([createProjectsPlugin(), createMemoryPlugin()], { t })
  const { plugins, conversations } = kernel
  const { id } = await conversations.createConversation()
  const other = await plugins.invokeAction(project.provider, 'create', { name: 'Other' }) as { id: string }
  const move = (fromProjectId: string, projectId: string) => plugins.invokeAction(project.provider, 'move', { conversationId: id, fromProjectId, projectId })
  await plugins.invokeAction(plugin, 'set', { projectId: project.id, text: 'original' })
  const path = join(dataDir, 'plugins', 'builtin%3Amemory', 'projects', project.id, 'MEMORY.md')
  const update = vi.spyOn(MemoryStore.prototype, 'updateMemory')
  try {
    let writing: Promise<unknown> | undefined
    await withFileLock(path, async () => {
      writing = plugins.executeTool('update_memory', { mode: 'replace', text: 'stale' }, { conversationId: id })
      await waitFor(() => update.mock.calls.length === 1)
      await move(project.id, other.id)
      await move(other.id, project.id)
    })
    await assert.rejects(writing!, { code: 'project_membership_conflict' })
    const read = await plugins.invokeAction(plugin, 'get', { projectId: project.id }) as { content: string }
    assert.equal(read.content, 'original')
  } finally { update.mockRestore() }
})

test('搜索和 Dream 状态逐角色过滤，未授权结果不占分页、运行列表或 hasMore', async t => {
  const { grant, invoke, host, store, dataDir, clock, controls } = await fixture(t)
  const candidates = new DreamCandidates(join(dataDir, 'plugins', 'builtin%3Amemory'), atomicWriteFile)
  for (const key of ['assistant', 'coder']) {
    await store.updateMemory(key, 'common ' + key, 'replace')
    await candidates.updateLocked(key, () => [{ id: key, collectedAt: clock.api.now(), humanText: 'retain', conversationId: 1, conversationTitle: '' }])
  }
  for (const key of ['assistant', 'coder']) {
    grant('agent:1', [{ ...profile, id: key }, 'Viewer'])
    const page = await invoke<{ results: { profileId: string }[]; hasMore: boolean }>('search', { allProfiles: true, query: 'common', limit: 1 })
    assert.deepEqual(page.results.map(item => item.profileId), [key])
    assert.equal(page.hasMore, false)
    grant('user:owner', [{ ...profile, id: key }, 'Viewer'])
    const result = await host.invokeAction(plugin, 'dream_status', {}) as { profiles: { profileId: string }[] }
    assert.deepEqual(result.profiles.map(p => p.profileId), [key])
  }
  const waiting = deferred<void>()
  const release = deferred<void>()
  controls.beforeCommit = () => { waiting.resolve(); return release.promise }
  grant('agent:1', [profile, 'Editor'], [conversationResource(1), 'Participant'], [local, 'Editor'])
  const running = host.invokeAction(plugin, 'dream', { profileId: 'assistant' })
  await waiting.promise
  try {
    grant('user:owner', [{ ...profile, id: 'coder' }, 'Viewer'])
    const view = await host.invokeAction(plugin, 'dream_status', {}) as { running: string[] }
    assert.deepEqual(view.running, [])
    grant('user:owner', [profile, 'Editor'], [conversationResource(1), 'Participant'], [local, 'Editor'])
  } finally { release.resolve() }
  await running
  grant('agent:1')
  await assert.rejects(invoke('search', { profileId: 'assistant', query: 'common' }), denied)
  await assert.rejects(invoke('dream_status', { projectId: 'personal' }), denied)
  await assert.rejects(invoke('dream_status', { profileId: 'coder' }), denied)
})

test('普通与 ACP 提示只读已授权范围，只读不创建文件、不提供写入指引也不收集候选', async t => {
  const { grant, host, conversation, dataDir, store, collect } = await fixture(t)
  await store.updateMemory('assistant', 'only-personal', 'replace')
  grant('agent:1', [profile, 'Viewer'], [project, 'Viewer'], [conversationResource(1), 'Viewer'])
  const tool = { name: 'update_memory', description: '', inputSchema: { type: 'object' as const } }
  const turn = await host.runHook('before_turn', { conversation, tools: [tool], sections: [], messages: [], inputs: [] } as never)
  assert.equal(turn.action, 'transform')
  assert.equal(turn.value.tools.length, 0)
  assert.match(JSON.stringify(turn.value.sections), /only-personal/)
  assert.doesNotMatch(JSON.stringify(turn.value.sections), /update_memory/)
  await collect()
  assert.equal(existsSync(join(dataDir, 'plugins', 'builtin%3Amemory', 'projects', 'personal')), false)
  const acp = host.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID)[0]!.impl
  const build = () => acp.buildContext({ conversation, nodeId: 'local', cwd: dataDir, isTopLevel: true, readOnly: false,
    mcp: createExternalMcpActionToolResolver(['get', 'set'].map(id => ({ pluginId: plugin, id, exposeAsTool: false })), true) })
  const sections = await build()
  assert.match(JSON.stringify(sections), /only-personal/)
  assert.doesNotMatch(JSON.stringify(sections), /memory_set/)
  grant('agent:1')
  assert.deepEqual(await build(), [])
})

test('Dream 采集后撤权阻止定时发送，模型返回前撤权不写回、不消耗候选', async t => {
  const { host, grant, collect, controls, calls, clock } = await fixture(t)
  const target = { projectId: 'personal' }
  const status = async () => (await host.invokeAction(plugin, 'dream_status', target) as { projects: { candidateCount: number }[] }).projects[0]!
  await host.invokeAction(plugin, 'dream_configure', { enabled: true, hour: 3, timezone: 'UTC' })
  await collect()
  assert.equal((await status()).candidateCount, 1)
  grant('agent:1', [project, 'Viewer'])
  await clock.advance(3 * 3600_000 + 1)
  await waitFor(() => clock.activeTimers() > 0)
  assert.deepEqual(calls, [])
  grant('agent:1', [project, 'Editor'], [conversationResource(1), 'Participant'], [local, 'Editor'])
  controls.beforeCommit = () => grant('agent:1', [project, 'Viewer'])
  await assert.rejects(host.invokeAction(plugin, 'dream', target), denied)
  assert.equal(calls.length, 1)
  assert.equal((await status()).candidateCount, 1)
  assert.equal((await host.invokeAction(plugin, 'get', target) as { content: string }).content, MEMORY_DEFAULT)
})
