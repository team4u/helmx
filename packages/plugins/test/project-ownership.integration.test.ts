import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test, vi } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { isPersonalAssistantConversation, type PluginDefinition } from '@helmx/protocol'
import {
  DEFAULT_PROJECT_ID, PROJECTS_PLUGIN_ID as pluginId, PROJECT_MEMBERSHIP_DOC, PROJECT_DIRECTORY_DOC, type ProjectDirectory, type Project,
} from '../src/projects/contracts.js'
import { createProjectsPlugin } from '../src/projects.js'
import type { CurrentProject, ProjectListResult } from '../src/projects/actions.js'
import { assertRejectsCode, deferred, openMinimalRuntime, useTempDir, waitFor } from './helpers/plugin-test-env.js'

const projectScope = (id: string) => ({ pluginId, id })
const toDefault = (fromProjectId: string, conversationId: number) => ({ fromProjectId, projectId: DEFAULT_PROJECT_ID, conversationId })

test('个人空间在首次登记时可用，改名后重启仍唯一，删除 #1 后不复活', async t => {
  const dataDir = useTempDir(t, 'helmx-project-initial-')
  const boot = () => openMinimalRuntime([createProjectsPlugin()], { t, dataDir })
  const first = await boot()
  const { plugins, conversations } = first.kernel
  const directory = plugins.getPublicDoc(pluginId, PROJECT_DIRECTORY_DOC).value as ProjectDirectory
  assert.equal(directory.defaultGroupId, 'personal')
  assert.deepEqual(directory.groups, [{ id: DEFAULT_PROJECT_ID, label: '个人空间' }])
  assert.ok(isPersonalAssistantConversation(conversations.getConversation(1)))
  const current = await plugins.invokeAction(pluginId, 'current', { conversationId: 1 }) as CurrentProject
  assert.equal(current.membership?.projectId, DEFAULT_PROJECT_ID)
  const target = { projectId: DEFAULT_PROJECT_ID }
  for (const action of ['archive', 'delete']) await assertRejectsCode(() => plugins.invokeAction(pluginId, action, target), 'default_project_protected', 409)
  const home = await plugins.invokeAction(pluginId, 'update', { ...target, name: 'Home' })
  await first.close()
  const second = await boot()
  assert.deepEqual(await second.kernel.plugins.invokeAction(pluginId, 'list', {}), { projects: [home] })
  assert.deepEqual(second.kernel.plugins.getPublicSessionDoc(pluginId, PROJECT_MEMBERSHIP_DOC, 1).value, current.membership)
  await second.kernel.conversations.deleteConversation(1)
  await second.close()
  const { kernel } = await boot()
  assert.ok(!kernel.conversations.listConversations().some(c => c.id === 1))
  assert.equal(kernel.sessionDocStore.get(pluginId, PROJECT_MEMBERSHIP_DOC, 1), undefined)
  assert.deepEqual(await kernel.plugins.invokeAction(pluginId, 'list', {}), { projects: [home] })
})

test('插件按索引位置续读并提前停止，标签副本与父子关系相互独立', async t => {
  const { kernel } = await openMinimalRuntime([createProjectsPlugin()], { t })
  const { conversations, plugins } = kernel
  const tag = 'project-index'
  const first = await conversations.createConversation({ tags: [tag] })
  const last = await conversations.createConversation({ tags: [tag] })
  const child = await conversations.createConversation({ parentConversationId: last.id, tags: [tag] })
  const visited: number[] = []
  conversations.visitConversations({ level: 'top', tag, sort: 'updatedAt', visit(c) {
    visited.push(c.id)
    c.tags.length = 0
    return false
  } })
  assert.deepEqual(visited, [last.id])
  assert.deepEqual(conversations.getConversation(last.id).tags, [tag])
  conversations.visitConversations({ level: 'top', tag, sort: 'updatedAt', after: { value: last.updatedAt, id: last.id }, visit(c) { visited.push(c.id) } })
  assert.deepEqual(visited, [last.id, first.id])
  const project = await plugins.invokeAction(pluginId, 'create', { name: 'Index' }) as Project
  await plugins.invokeAction(pluginId, 'move', { projectId: project.id, fromProjectId: DEFAULT_PROJECT_ID, conversationId: last.id })
  const { items } = await plugins.invokeAction(pluginId, 'move_candidates', { projectId: project.id }) as { items: { id: number }[] }
  assert.ok(items.some(c => c.id === first.id))
  assert.ok(!items.some(c => c.id === child.id || c.id === last.id))
})

test('Projects blocks a membership change while that root is reserved for deletion', async t => {
  const { kernel } = await openMinimalRuntime([createProjectsPlugin()], { t })
  const { plugins } = kernel
  const { id } = await kernel.conversations.createConversation({})
  const project = await plugins.invokeAction(pluginId, 'create', { name: 'Deletion scope' }) as Project
  const other = await plugins.invokeAction(pluginId, 'create', { name: 'Other scope' }) as Project
  await plugins.invokeAction(pluginId, 'move', { projectId: project.id, fromProjectId: DEFAULT_PROJECT_ID, conversationId: id })
  const entered = deferred<void>(), released = deferred<void>()
  const removeArtifacts = kernel.artifacts.deleteConversation.bind(kernel.artifacts)
  const spy = vi.spyOn(kernel.artifacts, 'deleteConversation').mockImplementation(async conversationId => {
    if (conversationId === id) { entered.resolve(); await released.promise }
    await removeArtifacts(conversationId)
  })
  t.onTestFinished(() => { released.resolve(); spy.mockRestore() })
  const deletion = plugins.invokeAction('core:conversations', 'bulk_delete', {
    ids: [id], expectedScope: `groups:${pluginId}/${PROJECT_DIRECTORY_DOC}/${project.id}`,
  })
  try {
    await entered.promise
    await assertRejectsCode(() => plugins.invokeAction(pluginId, 'move', {
      projectId: other.id, fromProjectId: project.id, conversationId: id,
    }), 'project_conversation_busy')
  } finally { released.resolve() }
  assert.deepEqual(await deletion, { deleted: [id], failures: [] })
  assert.equal(kernel.sessionDocStore.get(pluginId, PROJECT_MEMBERSHIP_DOC, id), undefined)
})

test('已有根会话丢失归属时重启报出会话编号，不能重新绑定个人空间', async t => {
  const dataDir = useTempDir(t, 'helmx-project-missing-membership-')
  const boot = () => openMinimalRuntime([createProjectsPlugin()], { t, dataDir })
  const first = await boot()
  const { sessionDocStore } = first.kernel
  sessionDocStore.delete(pluginId, PROJECT_MEMBERSHIP_DOC, 1)
  await sessionDocStore.flush()
  await first.close()
  await assertRejectsCode(boot, 'invalid_project_membership', 500, /#1/)
})

test('restart rejects damaged projects before exposing conversations', async t => {
  const dataDir = await useTempDir(t, 'helmx-damaged-project-')
  const boot = () => openMinimalRuntime([createProjectsPlugin()], { t, dataDir })
  const first = await boot()
  const { plugins, conversations, kvStore } = first.kernel
  const damaged = await plugins.invokeAction(pluginId, 'create', { name: 'Damaged' }) as Project
  await conversations.createConversation({ scope: projectScope(damaged.id) })
  const row = { ...damaged, description: 42 }
  kvStore.put(pluginId, 'projects', damaged.id, JSON.stringify(row))
  await kvStore.flush()
  await first.close()

  await assertRejectsCode(boot, 'invalid_project_record', 500, /Damaged|Invalid project record/)
})

test('first send replays before scope checks and stale drafts cannot move an empty conversation', async t => {
  const { kernel: { plugins, conversations }, faux } = await openMinimalRuntime([createProjectsPlugin()], { t })
  const project = await plugins.invokeAction(pluginId, 'create', { name: 'First' }) as Project
  const other = await plugins.invokeAction(pluginId, 'create', { name: 'Other' }) as Project
  const meta = { [pluginId]: { scopeId: project.id } }
  const send = (conversationId: number, requestId: string, scope = meta) => plugins.invokeAction('core:conversations', 'send', {
    conversationId, requestId, text: 'first question', meta: scope,
  })
  const { id } = await conversations.createConversation({ scope: projectScope(project.id) })
  faux.setResponses([fauxAssistantMessage('received')])
  const first = await send(id, 'first')
  await conversations.waitForIdle(id)
  await plugins.invokeAction(pluginId, 'move', { conversationId: id, projectId: other.id, fromProjectId: project.id })
  assert.deepEqual(await send(id, 'first'), first)
  await assertRejectsCode(() => send(id, 'first', { [pluginId]: { scopeId: other.id } }), 'request_id_conflict', 409)
  await assertRejectsCode(() => send(id, 'new'), 'input_blocked')
  const empty = await conversations.createConversation({ scope: projectScope(project.id) })
  await plugins.invokeAction(pluginId, 'move', toDefault(project.id, empty.id))
  await assertRejectsCode(() => send(empty.id, 'stale'), 'input_blocked')
  assert.ok(isPersonalAssistantConversation(conversations.getConversation(empty.id)))
  assert.equal(conversations.getConversation(empty.id).lastEntryId, empty.lastEntryId)
})

test('项目默认角色与工作区只用于新会话，移动保留实际配置，错误目标不产生可见会话', async t => {
  const { kernel, dataDir } = await openMinimalRuntime([createProjectsPlugin()], { t })
  const { plugins, conversations } = kernel
  await kernel.profiles.save({ id: 'designer', name: 'Designer' })
  const cwd = join(dataDir, 'repo')
  await mkdir(cwd)
  const workspace = { kind: 'workspace', id: 'repo', name: 'Repo', nodeId: 'local', cwd }
  const project = await plugins.invokeAction(pluginId, 'create', {
    name: 'Design', defaultProfileId: 'designer', defaultWorkspaceId: workspace.id, resources: [workspace,
      { ...workspace, name: 'Other', id: 'other', cwd: dataDir }, { ...workspace, name: 'Offline', id: 'remote', nodeId: 'offline' },
      { ...workspace, name: 'Gone', id: 'gone', cwd: join(dataDir, 'missing') }],
  }) as Project
  const scope = projectScope(project.id)
  const original = await conversations.createConversation({ scope })
  assert.deepEqual([original.profileId, original.cwd], ['designer', cwd])
  const selected = await conversations.createConversation({ scope, profileId: 'assistant', workspaceId: 'other' })
  assert.deepEqual([selected.profileId, selected.cwd], ['assistant', dataDir])
  assert.ok(!isPersonalAssistantConversation(selected))
  const child = await conversations.createConversation({ parentConversationId: original.id })
  assert.equal(child.cwd, original.cwd)
  const before = conversations.listConversations().map(c => c.id)
  await assertRejectsCode(() => conversations.createConversation({ scope, workspaceId: 'remote' }), 'node_offline', 409)
  await assertRejectsCode(() => conversations.createConversation({ scope, cwd, workspaceId: 'repo' }), 'validation_error')
  await assertRejectsCode(() => conversations.createConversation({ workspaceId: 'repo' }), 'validation_error')
  await assertRejectsCode(() => conversations.createConversation({ scope, workspaceId: 'gone' }), 'cwd_not_found', 400)
  assert.deepEqual(conversations.listConversations().map(c => c.id), before)
  await plugins.invokeAction(pluginId, 'update', { projectId: project.id, defaultWorkspaceId: 'other', defaultProfileId: null })
  const updated = await conversations.createConversation({ scope })
  assert.deepEqual([updated.profileId, updated.cwd], ['assistant', dataDir])
  await plugins.invokeAction(pluginId, 'move', toDefault(project.id, original.id))
  const moved = conversations.getConversation(original.id)
  assert.deepEqual([moved.profileId, moved.cwd, moved.nodeId, moved.model], ['designer', cwd, original.nodeId, original.model])
  assert.equal((await plugins.invokeAction(pluginId, 'current', { conversationId: child.id }) as CurrentProject).project.id, DEFAULT_PROJECT_ID)
  assert.equal(kernel.sessionDocStore.get(pluginId, PROJECT_MEMBERSHIP_DOC, child.id), undefined)
  await plugins.invokeAction(pluginId, 'delete', { projectId: project.id })
  assert.ok(isPersonalAssistantConversation(conversations.getConversation(selected.id)))
  assert.ok(isPersonalAssistantConversation(conversations.getConversation(updated.id)))
  const { summaries } = await plugins.invokeAction(pluginId, 'list', { includeActivity: true }) as ProjectListResult
  assert.equal(summaries?.[0]?.count, 4)
})

test('移动整棵树的历史检索范围，删除后可在个人空间检索，保留外部目录', async t => {
  const { kernel: { conversations, plugins }, faux, dataDir } = await openMinimalRuntime([createProjectsPlugin()], { t })
  const act = (id: string, input: object) => plugins.invokeAction(pluginId, id, input)
  const cwd = join(dataDir, 'external')
  await mkdir(cwd)
  const { id: projectId } = await act('create', { name: 'Target', instructions: 'target-only-instruction',
    resources: [{ id: 'repo', name: 'Source', kind: 'workspace', nodeId: 'local', cwd }],
  }) as Project
  const root = await conversations.createConversation({ cwd })
  const child = await conversations.createConversation({ parentConversationId: root.id })
  const q = 'searchablemarker'
  const search = async (projectId: string) => (await act('search', { projectId, q }) as { hits: { conversationId: number }[] }).hits.map(hit => hit.conversationId)
  let prompt = ''
  faux.setResponses([fauxAssistantMessage('OK'), ctx => { prompt = JSON.stringify(ctx); return fauxAssistantMessage('OK') }])
  await conversations.submitInput(child.id, q)
  await conversations.waitForIdle(child.id)
  await waitFor(async () => (await search(DEFAULT_PROJECT_ID)).includes(child.id))
  await act('move', { conversationId: root.id, fromProjectId: DEFAULT_PROJECT_ID, projectId })
  assert.deepEqual(await search(DEFAULT_PROJECT_ID), [])
  assert.ok((await search(projectId)).includes(child.id))
  await conversations.submitInput(child.id, 'Continue')
  await conversations.waitForIdle(child.id)
  assert.match(prompt, /target-only-instruction/)
  await act('archive', { projectId })
  assert.ok((await search(projectId)).includes(child.id))
  await act('delete', { projectId })
  assert.ok((await search(DEFAULT_PROJECT_ID)).includes(child.id))
  const fresh = await conversations.createConversation({ cwd })
  assert.equal(fresh.cwd, cwd)
})

test('输入钩子执行期间阻止项目移动和删除，钩子结束后释放占用', async t => {
  const entered = deferred(), release = deferred()
  const gate: PluginDefinition = { id: 'test:gate', definePlugin(ctx) {
    ctx.hook.onInput(async () => { entered.resolve(); await release.promise; return { action: 'handled', result: 'saved' } })
  } }
  const { kernel: { conversations, plugins } } = await openMinimalRuntime([createProjectsPlugin(), gate], { t })
  const { id } = await plugins.invokeAction(pluginId, 'create', { name: 'Source' }) as Project
  const source = await conversations.createConversation({ scope: projectScope(id) })
  const send = conversations.submitInput(source.id, 'old draft', { meta: { [pluginId]: { scopeId: id } } })
  try {
    await Promise.race([entered.promise, send])
    await assertRejectsCode(() => plugins.invokeAction(pluginId, 'move', toDefault(id, source.id)), 'project_conversation_busy', 409)
    await assertRejectsCode(() => plugins.invokeAction(pluginId, 'delete', { projectId: id }), 'project_conversation_busy', 409)
  } finally { release.resolve() }
  assert.equal((await send).status, 'handled')
  await plugins.invokeAction(pluginId, 'move', toDefault(id, source.id))
  assert.equal(conversations.getConversation(source.id).lastEntryId, source.lastEntryId)
})

test('重启先续作部分写入的删除，转移所有根会话后清理项目', async t => {
  const dataDir = useTempDir(t, 'helmx-project-delete-')
  const boot = () => openMinimalRuntime([createProjectsPlugin()], { t, dataDir })
  const first = await boot()
  const { plugins, conversations, sessionDocStore } = first.kernel
  const { id } = await plugins.invokeAction(pluginId, 'create', { name: 'Interrupted' }) as Project
  const scope = projectScope(id)
  const a = await conversations.createConversation({ scope })
  const b = await conversations.createConversation({ scope, ownedBy: 'helmx' })
  const child = await conversations.createConversation({ parentConversationId: b.id })
  const put = sessionDocStore.put.bind(sessionDocStore)
  const failure = vi.spyOn(sessionDocStore, 'put').mockImplementation((owner, name, cid, json) => {
    if (owner === pluginId && name === PROJECT_MEMBERSHIP_DOC && cid === b.id) throw new Error('transfer failed')
    put(owner, name, cid, json)
  })
  try { await assert.rejects(plugins.invokeAction(pluginId, 'delete', { projectId: id }), /transfer failed/) }
  finally { failure.mockRestore() }
  assert.equal((await plugins.invokeAction(pluginId, 'current', { conversationId: a.id }) as CurrentProject).project.id, DEFAULT_PROJECT_ID)
  assert.equal((await plugins.invokeAction(pluginId, 'current', { conversationId: child.id }) as CurrentProject).project.id, id)
  await assertRejectsCode(() => conversations.submitInput(child.id, 'blocked'), 'input_blocked')
  await assertRejectsCode(() => conversations.createConversation({ scope }), 'project_deleting')
  await first.close()
  const { kernel } = await boot()
  await assertRejectsCode(() => kernel.plugins.invokeAction(pluginId, 'get', { projectId: id }), 'project_not_found')
  for (const conversationId of [a.id, b.id, child.id]) {
    const current = await kernel.plugins.invokeAction(pluginId, 'current', { conversationId }) as CurrentProject
    assert.equal(current.project.id, DEFAULT_PROJECT_ID)
    assert.equal(current.membership === null, conversationId === child.id)
  }
})

test('独立分叉在首条输入前取得项目归属，后续移动各自独立，归档时拒绝且无残留', async t => {
  const { kernel, faux } = await openMinimalRuntime([createProjectsPlugin()], { t })
  const { plugins, conversations } = kernel
  const act = <T = unknown>(action: string, input: unknown) => plugins.invokeAction(pluginId, action, input) as Promise<T>
  const { id: projectId } = await act<Project>('create', { name: 'Fork scope' })
  const { id } = await conversations.createConversation({ title: 'Source', scope: projectScope(projectId) })
  faux.setResponses([fauxAssistantMessage('Accepted.')])
  await conversations.submitInput(id, '项目的发布流程。')
  await conversations.waitForIdle(id)
  await kernel.profiles.save({ id: 'reviewer', name: 'Reviewer' })
  await act('update', { projectId, defaultProfileId: 'reviewer' })
  const fork = await conversations.forkConversation(id)
  assert.equal(fork.profileId, 'assistant')
  const membership = (conversationId: number) => plugins.getPublicSessionDoc(pluginId, PROJECT_MEMBERSHIP_DOC, conversationId).value as { projectId: string } | null
  assert.equal(fork.parentConversationId, undefined)
  assert.equal(membership(fork.id)?.projectId, projectId)
  const child = await conversations.forkConversation(id, { parentConversationId: id })
  assert.equal(membership(child.id), null)
  const independent = await conversations.forkConversation(child.id)
  assert.equal(membership(independent.id)?.projectId, projectId)
  await act('archive', { projectId })
  const ids = () => conversations.listConversations().map(c => c.id)
  const before = ids()
  await assertRejectsCode(() => conversations.forkConversation(id), 'project_archived', 409)
  assert.deepEqual(ids(), before)
  await act('restore', { projectId })
  await act('move', toDefault(projectId, id))
  assert.equal(membership(fork.id)?.projectId, projectId)
  assert.equal(membership(independent.id)?.projectId, projectId)
  assert.equal(membership((await conversations.forkConversation(id)).id)?.projectId, DEFAULT_PROJECT_ID)
})

test('结算完成前不能移动或删除归属，完成后允许移回个人空间', async t => {
  const started = deferred(), release = deferred()
  const barrier: PluginDefinition = { id: 'test:barrier', definePlugin(ctx) {
    ctx.hook.onTurnSettled(async () => { started.resolve(); await release.promise }, { priority: 1000 })
  } }
  const { kernel, faux } = await openMinimalRuntime([barrier, createProjectsPlugin()], { t })
  const { plugins, conversations } = kernel
  const { id: projectId } = await plugins.invokeAction(pluginId, 'create', { name: 'Scope' }) as Project
  const { id } = await conversations.createConversation({ title: 'Assigned', scope: projectScope(projectId) })
  const move = () => plugins.invokeAction(pluginId, 'move', toDefault(projectId, id))
  faux.setResponses([fauxAssistantMessage('Received.')])
  await conversations.submitInput(id, '此项目每次发版都需要验证文档。')
  await started.promise
  try {
    assert.equal(conversations.getConversation(id).status, 'done')
    await assertRejectsCode(move, 'project_conversation_busy')
    await assertRejectsCode(() => plugins.invokeAction(pluginId, 'delete', { projectId }), 'project_conversation_busy')
  } finally { release.resolve() }
  await conversations.waitForIdle(id)
  await move()
  assert.ok(isPersonalAssistantConversation(conversations.getConversation(id)))
})
