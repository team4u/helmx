import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, vi } from 'vitest'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { CORE_CONVERSATION_GROUPS, type PluginDefinition } from '@helmx/protocol'
import {
  PROJECTS_PLUGIN_ID as pluginId, PROJECT_MEMBERSHIP_DOC, PROJECT_DIRECTORY_DOC, type ProjectDirectory, type Project,
} from '../src/projects/contracts.js'
import { createWorktreePlugin, WORKTREE_PLUGIN_ID } from '../src/worktree.js'
import type { MessagePage, MessageReceipt } from '../src/collaboration/message-contracts.js'
import { createNotesPlugin } from '../src/notes.js'
import { createMemoryPlugin } from '../src/memory.js'
import type { DiscussionDestination } from '../src/collaboration/discussion.js'
import { createCollaborationPlugin, COLLABORATION_PLUGIN_ID as collaboration } from '../src/collaboration.js'
import { createProjectsPlugin } from '../src/projects.js'
import { createProjectStore } from '../src/projects/store.js'
import { assertRejectsCode, createGitTemplate, deferred, openMinimalRuntime, useTempDir, waitFor } from './helpers/plugin-test-env.js'

test('restart preserves durable project records, memberships and memory', async t => {
  const dataDir = await useTempDir(t, 'helmx-project-store-')
  const plugin: PluginDefinition = {
    id: pluginId,
    definePlugin(ctx) {
      ctx.ui.sidebarItem({
        id: 'projects', label: 'Projects', target: `screen:${pluginId}/projects`,
        conversationGroups: { doc: PROJECT_DIRECTORY_DOC, membershipDoc: PROJECT_MEMBERSHIP_DOC, membershipField: 'projectId', label: 'Project', groupParam: 'projectId' },
      })
      createProjectStore(ctx, { busy: () => false })
    },
  }
  const boot = () => openMinimalRuntime([plugin, createMemoryPlugin()], { t, dataDir })
  const first = await boot()
  const { plugins, conversations } = first.kernel
  const { id } = await conversations.createConversation({})
  const project = await plugins.invokeAction(pluginId, 'create', { name: 'Durable' }) as Project
  const target = { projectId: project.id, conversationId: id }
  const meta = { [pluginId]: { scopeId: project.id } }
  first.faux.setResponses([fauxAssistantMessage('ok')])
  await conversations.submitInput(id, 'first', { meta })
  await conversations.waitForIdle(id)
  const membership = plugins.getPublicSessionDoc(pluginId, PROJECT_MEMBERSHIP_DOC, id).value
  assert.ok(membership)
  const text = 'Durable project memory'
  await plugins.invokeAction('builtin:memory', 'set', { projectId: project.id, text })
  await first.close()

  const { kernel } = await boot()
  const row = kernel.kvStore.get(pluginId, 'projects', project.id)
  assert.ok(row)
  assert.deepEqual(JSON.parse(row.valueJson), project)
  assert.deepEqual(await kernel.plugins.invokeAction(pluginId, 'get', { projectId: project.id }), project)
  const memory = await kernel.plugins.invokeAction('builtin:memory', 'get', { projectId: project.id }) as { content: string }
  assert.equal(memory.content, text)
  const directory = () => kernel.plugins.getPublicDoc(pluginId, PROJECT_DIRECTORY_DOC).value as ProjectDirectory
  assert.equal(directory().membership, 'session')
  assert.ok(!Object.hasOwn(directory(), 'byConversation'))
  assert.deepEqual(kernel.plugins.getPublicSessionDoc(pluginId, PROJECT_MEMBERSHIP_DOC, id).value, membership)
  await kernel.plugins.invokeAction(pluginId, 'detach', target)
  await assertRejectsCode(() => kernel.conversations.submitInput(id, 'late', { meta }), 'input_blocked')
  await kernel.plugins.invokeAction(pluginId, 'attach', target)
  await kernel.plugins.disable(pluginId)
  assert.equal(kernel.plugins.hasGroupMembership(id), true)
  await assertRejectsCode(() => kernel.plugins.invokeAction('core:plugins', 'group_memberships', {
    pluginId, name: PROJECT_DIRECTORY_DOC, conversationIds: [id],
  }), 'conversation_directory_unavailable', 409)
  await kernel.conversations.deleteConversation(id)
  assert.equal(kernel.sessionDocStore.get(pluginId, PROJECT_MEMBERSHIP_DOC, id), undefined)
  await kernel.plugins.enable(pluginId)
  const next = await kernel.conversations.createConversation({})
  await kernel.plugins.invokeAction(pluginId, 'attach', { ...target, conversationId: next.id })
  const revision = directory().revision
  await kernel.conversations.deleteConversation(next.id)
  await waitFor(() => directory().revision > revision)
  assert.equal(kernel.sessionDocStore.get(pluginId, PROJECT_MEMBERSHIP_DOC, next.id), undefined)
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
  await plugins.invokeAction(pluginId, 'attach', { projectId: project.id, conversationId: last.id })
  const { items } = await plugins.invokeAction(pluginId, 'attach_candidates', { projectId: project.id }) as { items: { id: number }[] }
  assert.ok(items.some(c => c.id === first.id))
  assert.ok(!items.some(c => c.id === child.id || c.id === last.id))
})

test('Projects blocks a membership change while that root is reserved for deletion', async t => {
  const { kernel } = await openMinimalRuntime([createProjectsPlugin()], { t })
  const { plugins } = kernel
  const { id } = await kernel.conversations.createConversation({})
  const project = await plugins.invokeAction(pluginId, 'create', { name: 'Deletion scope' }) as Project
  const other = await plugins.invokeAction(pluginId, 'create', { name: 'Other scope' }) as Project
  await plugins.invokeAction(pluginId, 'attach', { projectId: project.id, conversationId: id })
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
    await assertRejectsCode(() => plugins.invokeAction(pluginId, 'attach', {
      projectId: other.id, fromProjectId: project.id, conversationId: id,
    }), 'project_conversation_busy')
  } finally { released.resolve() }
  assert.deepEqual(await deletion, { deleted: [id], failures: [] })
  assert.equal(kernel.sessionDocStore.get(pluginId, PROJECT_MEMBERSHIP_DOC, id), undefined)
})

test('restart keeps a damaged project and its membership without blocking healthy project reads', async t => {
  const dataDir = await useTempDir(t, 'helmx-damaged-project-')
  const boot = () => openMinimalRuntime([createProjectsPlugin()], { t, dataDir })
  const first = await boot()
  const { plugins, conversations, kvStore } = first.kernel
  const { id } = await conversations.createConversation({})
  const damaged = await plugins.invokeAction(pluginId, 'create', { name: 'Damaged' }) as Project
  const healthy = await plugins.invokeAction(pluginId, 'create', { name: 'Healthy' }) as Project
  await plugins.invokeAction(pluginId, 'attach', { projectId: damaged.id, conversationId: id })
  const row = { ...damaged, description: 42 }
  kvStore.put(pluginId, 'projects', damaged.id, JSON.stringify(row))
  await kvStore.flush()
  await first.close()

  const { kernel } = await boot()
  const action = (name: string, input: object) => kernel.plugins.invokeAction(pluginId, name, input)
  const directory = kernel.plugins.getPublicDoc(pluginId, PROJECT_DIRECTORY_DOC).value as ProjectDirectory
  assert.ok(!Object.hasOwn(directory, 'byConversation'))
  assert.deepEqual(directory.groups.map(group => group.id), [healthy.id])
  assert.deepEqual(await kernel.plugins.invokeAction('core:plugins', 'group_memberships', { pluginId, name: PROJECT_DIRECTORY_DOC, conversationIds: [id] }), {
    items: [{ conversationId: id, status: 'known', groupId: damaged.id }],
  })
  assert.equal((await kernel.queryConversationTrees({ q: `#${id}`, scope: `groups:${pluginId}/${PROJECT_DIRECTORY_DOC}/` })).page, null)
  assert.equal(kernel.kvStore.get(pluginId, 'projects', damaged.id)?.valueJson, JSON.stringify(row))
  assert.deepEqual(await action('get', { projectId: healthy.id }), healthy)
  await assertRejectsCode(() => action('get', { projectId: damaged.id }), 'invalid_project_record', 500)
  await assertRejectsCode(() => action('current', { conversationId: id }), 'invalid_project_record', 500)
})

test('first send replays before scope checks and stale drafts cannot move or rejoin an empty conversation', async t => {
  const { kernel: { plugins, conversations }, faux } = await openMinimalRuntime([createProjectsPlugin()], { t })
  const project = await plugins.invokeAction(pluginId, 'create', { name: 'First' }) as Project
  const other = await plugins.invokeAction(pluginId, 'create', { name: 'Other' }) as Project
  const meta = { [pluginId]: { scopeId: project.id } }
  const send = (conversationId: number, requestId: string, scope = meta) => plugins.invokeAction('core:conversations', 'send', {
    conversationId, requestId, text: 'first question', meta: scope,
  })
  const { id } = await conversations.createConversation({})
  faux.setResponses([fauxAssistantMessage('received')])
  const first = await send(id, 'first')
  await conversations.waitForIdle(id)
  await plugins.invokeAction(pluginId, 'attach', { conversationId: id, projectId: other.id, fromProjectId: project.id })
  assert.deepEqual(await send(id, 'first'), first)
  await assertRejectsCode(() => send(id, 'first', { [pluginId]: { scopeId: other.id } }), 'request_id_conflict', 409)
  await assertRejectsCode(() => send(id, 'new'), 'input_blocked')
  const empty = await conversations.createConversation({})
  const target = { conversationId: empty.id, projectId: project.id }
  await plugins.invokeAction(pluginId, 'attach', target)
  await plugins.invokeAction(pluginId, 'detach', target)
  await assertRejectsCode(() => send(empty.id, 'stale'), 'input_blocked')
  assert.equal(conversations.getConversation(empty.id).hasGroupMembership, false)
  await plugins.invokeAction(pluginId, 'attach', target)
  assert.equal(conversations.getConversation(empty.id).hasGroupMembership, true)
})

test('personal input respects durable group membership when Projects is disabled, including across restart', async t => {
  const dataDir = await useTempDir(t, 'helmx-project-independent-')
  const first = await openMinimalRuntime([createProjectsPlugin()], { t, dataDir })
  const { plugins, conversations, events } = first.kernel
  const { id } = await conversations.createConversation({})
  const meta = { [CORE_CONVERSATION_GROUPS]: { scopeId: null } }
  const project = await plugins.invokeAction(pluginId, 'create', { name: 'Group' }) as Project
  const target = { projectId: project.id, conversationId: id }
  const changes: boolean[] = []
  const unsubscribe = events.subscribe(({ event }) => {
    if (event.type === 'conversation.upsert' && 'conversation' in event && event.conversation.id === id) {
      changes.push(!!event.conversation.hasGroupMembership)
    }
  })
  await plugins.invokeAction(pluginId, 'attach', target)
  unsubscribe()
  assert.equal(changes.at(-1), true)
  const send = () => conversations.submitInput(id, 'private', { origin: 'human', meta })
  await assertRejectsCode(send, 'input_blocked', 409, /belongs to a group/)
  await plugins.disable(pluginId)
  assert.equal((await conversations.getConversationDetail(id)).hasGroupMembership, true)
  await assertRejectsCode(send, 'input_blocked', 409)
  await first.close()

  const { kernel, faux } = await openMinimalRuntime([createProjectsPlugin()], { t, dataDir })
  assert.equal(kernel.plugins.get(pluginId)?.enabled, false)
  assert.equal(kernel.events.currentSnapshot().conversations.find(c => c.id === id)?.hasGroupMembership, true)
  assert.throws(() => kernel.plugins.getPublicSessionDoc(pluginId, PROJECT_MEMBERSHIP_DOC, id), /no public sessionDoc/)
  const submit = () => kernel.plugins.invokeAction('core:conversations', 'send', { conversationId: id, text: 'private', meta })
  await assertRejectsCode(submit, 'input_blocked', 409)
  assert.ok(!(await kernel.conversations.getConversationDetail(id)).entries.some(e => e.kind === 'helmx.input'))
  const other = await kernel.conversations.createConversation({})
  faux.setResponses([fauxAssistantMessage('independent')])
  await kernel.conversations.submitInput(other.id, 'private', { meta })
  await kernel.conversations.waitForIdle(other.id)
  assert.equal(await kernel.conversations.getLastAssistantText(other.id), 'independent')
  await kernel.plugins.enable(pluginId)
  await kernel.plugins.invokeAction(pluginId, 'detach', target)
  assert.equal(kernel.conversations.getConversation(id).hasGroupMembership, false)
})

test('同角色同目录的两个项目首轮注入各自记忆，Dream、原文检索、成员删除与停用对账互不串用', async t => {
  const { kernel, faux } = await openMinimalRuntime([createProjectsPlugin(), createMemoryPlugin()], { t })
  const { plugins, conversations } = kernel
  const memory = <T>(action: string, args: object) => plugins.invokeAction('builtin:memory', action, args) as Promise<T>
  const projects = <T>(action: string, args: object) => plugins.invokeAction(pluginId, action, args) as Promise<T>
  const a = await projects<Project>('create', { name: 'Alpha', instructions: 'Instructions-A' })
  const b = await projects<Project>('create', { name: 'Beta', instructions: 'Instructions-B' })
  const scope = { projectId: a.id }
  const profile = { profileId: 'assistant' }
  await memory('set', { ...profile, text: 'profile-knowledge' })
  await memory('set', { ...scope, text: 'alpha-knowledge' })
  await memory('set', { projectId: b.id, text: 'beta-knowledge' })
  const talk = async (project: Project, text: string) => {
    const { id } = await conversations.createConversation({ ...profile, title: project.name })
    let prompt = ''
    faux.setResponses([ctx => { prompt = JSON.stringify(ctx); return fauxAssistantMessage('Received.') }])
    await conversations.submitInput(id, text, { origin: 'human', meta: { [pluginId]: { scopeId: project.id } } })
    await conversations.waitForIdle(id)
    assert.match(prompt, /profile-knowledge/)
    assert.ok(prompt.includes(project.instructions!))
    assert.ok(prompt.includes(`${project.name.toLowerCase()}-knowledge`))
    return { id, prompt }
  }
  const first = await talk(a, '本项目长期使用独立发布流程，保留历史标识 trace-stone。')
  const second = await talk(b, '这个产品需要单独管理多语言文档，保留历史标识 trace-stone。')
  assert.doesNotMatch(first.prompt, /beta-knowledge|Instructions-B/)
  assert.doesNotMatch(second.prompt, /alpha-knowledge|Instructions-A/)
  assert.equal((await projects<{ total: number }>('activity', scope)).total, 1)
  const counts = () => memory<{ projects: { candidateCount: number }[] }>('dream_status', scope)
  await waitFor(async () => (await counts()).projects[0]?.candidateCount === 1)
  const profileStatus = await memory<{ profiles: { candidateCount: number }[] }>('dream_status', profile)
  assert.equal(profileStatus.profiles[0]?.candidateCount, 0)
  const query = async () => (await projects<{ hits: { conversationId: number }[] }>('search', { ...scope, q: 'trace-stone' })).hits
  await waitFor(async () => (await query()).length > 0)
  assert.ok((await query()).every(hit => hit.conversationId === first.id))
  faux.setResponses([fauxAssistantMessage('{"memory":"alpha-knowledge consolidated"}')])
  assert.ok((await memory<{ applied: boolean }>('dream', scope)).applied)
  assert.equal((await memory<{ content: string }>('get', scope)).content, 'alpha-knowledge consolidated')
  const other = await conversations.createConversation(profile)
  await projects('attach', { ...scope, conversationId: other.id })
  await conversations.deleteConversation(first.id)
  assert.equal((await projects<{ project: Project }>('current', { conversationId: other.id })).project.id, scope.projectId)
  await plugins.disable('builtin:memory')
  await projects('delete', scope)
  await plugins.enable('builtin:memory')
  assert.equal((await projects<{ project: Project | null }>('current', { conversationId: other.id })).project, null)
  await assertRejectsCode(() => memory('get', scope), 'project_not_found')
  assert.equal((await memory<{ content: string }>('get', { projectId: b.id })).content, 'beta-knowledge')
  assert.equal((await memory<{ content: string }>('get', profile)).content, 'profile-knowledge')
})

test('真实 Worktree 委托创建独立顶层会话，重试仍只向发起方投递一次结果', async t => {
  const root = await useTempDir(t, 'helmx-project-peer-')
  const repo = join(root, 'repo')
  const git = createGitTemplate()
  t.onTestFinished(() => git.cleanup())
  git.cloneTo(repo)
  const { kernel, faux } = await openMinimalRuntime([createWorktreePlugin(), createCollaborationPlugin(), createProjectsPlugin()], { t, cwd: repo })
  const { plugins, conversations } = kernel
  const collaborate = <T>(name: string, args: object, conversationId: number) => plugins.invokeAction(collaboration, name, args, { conversationId }) as Promise<T>
  const act = <T>(name: string, args: object, conversationId?: number) => plugins.invokeAction(pluginId, name, args, { conversationId }) as Promise<T>
  const { id: projectId } = await act<Project>('create', { name: 'Release', resources: [{ id: 'repo', kind: 'workspace', name: 'Source', nodeId: 'local', cwd: repo }] })
  const source = await conversations.createConversation({ title: 'Requester' })
  const next = await conversations.createConversation({ title: 'Other member' })
  for (const { id } of [source, next]) await act('attach', { projectId, conversationId: id })
  faux.setResponses([fauxAssistantMessage('Started')])
  const input = { workspaceId: 'repo', text: 'Check the release.', isolation: 'worktree', requestId: 'send-test' }
  const delegated = await collaborate<MessageReceipt>('send', input, source.id)
  const { messageId, targetConversationId: peerId } = delegated
  await conversations.waitForIdle(peerId)
  assert.deepEqual(await collaborate('send', input, source.id), delegated)
  const peer = conversations.getConversation(peerId)
  assert.ok(delegated.worktreeId && peer.cwd !== repo && peer.status !== 'error')
  await assertRejectsCode(() => act('detach', { projectId, conversationId: peerId }), 'project_conversation_busy', 409)
  assert.equal(conversations.getConversation(peerId).cwd, peer.cwd)
  assert.equal(peer.parentConversationId, undefined)
  assert.equal(peer.ownedBy, 'human')
  assert.equal(plugins.getPublicSessionDoc(collaboration, 'tracking', peerId).value, null)
  await collaborate('track', { conversationId: peerId, tracking: 'open' }, peerId)
  const reply = { replyTo: messageId, intent: 'result', text: 'Verified release', requestId: 'result-test' }
  faux.setResponses([fauxAssistantMessage('Read')])
  const receipt = await collaborate<MessageReceipt>('send', reply, peerId)
  await conversations.waitForIdle(source.id)
  assert.deepEqual(await collaborate('send', reply, peerId), receipt)
  assert.equal(conversations.getConversation(next.id).completionSeq, 0)
  assert.equal(receipt.delivery, 'delivered')
  assert.equal(receipt.targetConversationId, source.id)
  assert.equal(receipt.replyTo, messageId)
  const page = await collaborate<MessagePage>('messages', { messageId }, source.id)
  assert.equal(page.items[0]?.replyMessageId, receipt.messageId)
  assert.equal(page.items[0]?.waiting, false)
  const [entry, ...duplicates] = (await conversations.getConversationDetail(source.id)).entries.filter(e => e.kind === 'helmx.input')
  assert.equal(duplicates.length, 0)
  const data = entry!.data as { origin: string; meta: { renderer: string; messageId: string; replyTo: string }; text: string }
  assert.equal(data.meta.messageId, receipt.messageId)
  assert.equal(data.meta.replyTo, messageId)
  assert.equal(data.origin, 'agent')
  assert.equal(data.meta.renderer, 'collaboration:message')
  assert.match(data.text, /Verified release/)
  assert.equal(plugins.getPublicSessionDoc(collaboration, 'tracking', peerId).value, 'open')
  const detached = await plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', {
    cleanup: true, deleteBranch: true,
  }, { conversationId: peerId }) as { worktreeRetained: boolean }
  assert.equal(detached.worktreeRetained, false)
})

test('独立分叉在首条输入前取得项目归属，跟进与后续移动各自独立，归档时拒绝且无残留', async t => {
  const { kernel, faux } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin(), createMemoryPlugin()], { t })
  const { plugins, conversations } = kernel
  const act = <T = unknown>(action: string, input: unknown) => plugins.invokeAction(pluginId, action, input) as Promise<T>
  const { id: projectId } = await act<Project>('create', { name: 'Fork scope' })
  const { id } = await conversations.createConversation({ title: 'Source' })
  const source = { projectId, conversationId: id }
  await act('attach', source)
  await plugins.invokeAction(collaboration, 'track', { conversationId: id, tracking: 'open' })
  faux.setResponses([fauxAssistantMessage('Accepted.')])
  await conversations.submitInput(id, '项目的发布流程。')
  await conversations.waitForIdle(id)
  const fork = await conversations.forkConversation(id)
  const membership = (conversationId: number) => plugins.getPublicSessionDoc(pluginId, PROJECT_MEMBERSHIP_DOC, conversationId).value as { projectId: string } | null
  assert.equal(fork.parentConversationId, undefined)
  assert.equal(membership(fork.id)?.projectId, projectId)
  assert.equal(plugins.getPublicSessionDoc(collaboration, 'tracking', fork.id).value, null)
  assert.equal(plugins.getPublicSessionDoc(collaboration, 'tracking', id).value, 'open')
  const update = await plugins.executeTool('update_memory', { mode: 'replace', text: 'Project-only fact' }, { conversationId: fork.id }) as { presentationMeta: { projectId: string } }
  assert.equal(update.presentationMeta.projectId, projectId)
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
  await act('detach', source)
  assert.equal(membership(fork.id)?.projectId, projectId)
  assert.equal(membership(independent.id)?.projectId, projectId)
  assert.equal(membership((await conversations.forkConversation(id)).id), null)
})

test('结算完成前不能移动归属，停用 Projects 时独立会话仍能写入角色记忆且项目成员不会串写', async t => {
  const started = deferred(), release = deferred()
  const barrier: PluginDefinition = { id: 'test:barrier', definePlugin(ctx) {
    ctx.hook.onTurnSettled(async () => { started.resolve(); await release.promise }, { priority: 1000 })
  } }
  const { kernel, faux } = await openMinimalRuntime([barrier, createProjectsPlugin(), createMemoryPlugin()], { t })
  const { plugins, conversations } = kernel
  const { id: projectId } = await plugins.invokeAction(pluginId, 'create', { name: 'Scope' }) as Project
  const { id } = await conversations.createConversation({ title: 'Assigned' })
  const { id: other } = await conversations.createConversation({ title: 'Independent' })
  const assignment = { projectId, conversationId: id }
  await plugins.invokeAction(pluginId, 'attach', assignment)
  faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage('Received.')))
  await conversations.submitInput(id, '此项目每次发版都需要验证文档。')
  await started.promise
  try {
    assert.equal(conversations.getConversation(id).status, 'done')
    await assertRejectsCode(() => plugins.invokeAction(pluginId, 'detach', assignment), 'project_conversation_busy')
    await assertRejectsCode(() => plugins.invokeAction(pluginId, 'delete', { projectId }), 'project_conversation_busy')
  } finally { release.resolve() }
  await conversations.waitForIdle(id)
  await plugins.disable(pluginId)
  const update = (conversationId: number) => plugins.executeTool('update_memory', { mode: 'replace', text: 'Scoped' }, { conversationId })
  await assertRejectsCode(() => update(id), 'project_context_unavailable')
  const copy = await conversations.forkConversation(id)
  await assertRejectsCode(() => update(copy.id), 'project_context_unavailable')
  assert.ok((await update(other) as { presentationMeta: { profileId: string } }).presentationMeta.profileId === 'assistant')
  await conversations.submitInput(id, '这条项目经验不能进入角色记忆。')
  await conversations.waitForIdle(id)
  await conversations.submitInput(other, '请长期记住我喜欢简洁的中文回复。')
  await conversations.waitForIdle(other)
  const result = await plugins.invokeAction('builtin:memory', 'dream_status', { profileId: 'assistant' }) as { profiles: { candidateCount: number }[] }
  assert.equal(result.profiles[0]?.candidateCount, 1)
})

test('排队消息可停止等待并撤回，撤回后不开始新回合，输入钩子重入写入明确拒绝', async t => {
  let nested = false
  const hook: PluginDefinition = { id: 'test:recursive', definePlugin(ctx) {
    ctx.hook.onInput(async ({ conversationId, input }) => {
      if (input.meta?.renderer !== 'collaboration:message') return
      await assertRejectsCode(() => ctx.host.invokeAction(pluginId, 'detach', {
        projectId, conversationId,
      }), 'project_write_reentrant', 409)
      nested = true
    })
  } }
  const { kernel, faux } = await openMinimalRuntime([hook, createCollaborationPlugin(), createProjectsPlugin()], { t })
  const { plugins, conversations } = kernel
  const collaborate = <T>(name: string, args: object) => plugins.invokeAction(collaboration, name, args) as Promise<T>
  const act = <T>(name: string, args: object) => plugins.invokeAction(pluginId, name, args) as Promise<T>
  const { id: projectId } = await act<Project>('create', { name: 'Queue' })
  const { id: sourceConversationId } = await conversations.createConversation({ title: 'Source' })
  const { id: targetConversationId } = await conversations.createConversation({ title: 'Target' })
  for (const conversationId of [sourceConversationId, targetConversationId]) await act('attach', { projectId, conversationId })
  const started = deferred(), release = deferred()
  faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('Only turn') }])
  await conversations.submitInput(targetConversationId, 'hold')
  await started.promise
  try {
    const input = { sourceConversationId, targetConversationId, text: 'Handle this later', whenBusy: 'followUp' }
    const send = (requestId: string) => collaborate<MessageReceipt>('send', { ...input, requestId })
    const first = await send('manual')
    assert.ok(nested && first.inputId)
    const submission = await conversations.getConversationSubmission(targetConversationId, first.inputId)
    assert.ok(submission?.status === 'queued')
    assert.equal(submission.id, first.submissionId)
    await assertRejectsCode(() => collaborate('send', { sourceConversationId: targetConversationId, replyTo: first.messageId,
      text: 'Too soon', intent: 'result', requestId: 'early' }), 'message_conflict', 409)
    await conversations.withdrawQueuedInput(targetConversationId, { submissionId: submission.id })
    const withdrawn = await conversations.getConversationSubmission(targetConversationId, submission.requestId)
    assert.ok(withdrawn?.unplaced)
    const second = await send('stop')
    const command = { messageId: second.messageId, conversationId: sourceConversationId }
    const stopped = await collaborate<MessageReceipt>('stop_waiting', command)
    assert.equal(stopped.stoppedWaiting, true)
    assert.equal(stopped.delivery, 'queued')
    assert.ok(stopped.inputId)
    assert.equal((await conversations.getConversationSubmission(targetConversationId, stopped.inputId))?.status, 'queued')
    await collaborate('withdraw', command)
    const third = await send('withdraw')
    assert.ok(third.inputId)
    const cancelled = await collaborate<MessageReceipt>('withdraw', { messageId: third.messageId, conversationId: sourceConversationId })
    assert.equal(cancelled.delivery, 'withdrawn')
    assert.ok((await conversations.getConversationSubmission(targetConversationId, third.inputId))?.unplaced)
  } finally { release.resolve() }
  await conversations.waitForIdle(targetConversationId)
  await waitFor(async () => {
    const { items } = await collaborate<MessagePage>('messages', { range: 'global', targetConversationId })
    return items.length === 3 && items.every(item => item.delivery === 'withdrawn' && !item.waiting)
  })
  await act('detach', { projectId, conversationId: targetConversationId })
  assert.equal(conversations.getConversation(targetConversationId).completionSeq, 1)
})

test('真实目录、UTF-8 文件和笔记按需读取，资料预览按实际行数连续翻页', async t => {
  const { kernel, dataDir } = await openMinimalRuntime([createNotesPlugin(), createProjectsPlugin()], { t })
  const { plugins, conversations } = kernel
  const path = join(dataDir, 'guide.md')
  await writeFile(path, `${'a'.repeat(20_000)}\n${'b'.repeat(20_000)}\n文件结尾`)
  const notes = <T>(action: string, args: object) => plugins.invokeAction('builtin:notes', action, args) as Promise<T>
  await notes('create', { title: 'StorageSpec', content: '来自共享笔记' })
  const { items } = await notes<{ items: { reference: object }[] }>('complete_notes', { query: 'StorageSpec', limit: 1 })
  const { id: projectId } = await plugins.invokeAction(pluginId, 'create', { name: 'Resources', resources: [
    { kind: 'workspace', name: 'Root', id: 'root', nodeId: 'local', cwd: dataDir },
    { kind: 'file', name: 'Guide', id: 'guide', nodeId: 'local', path },
    { kind: 'reference', name: 'Specs', id: 'specs', reference: items[0]!.reference },
  ] }) as Project
  const { id: conversationId } = await conversations.createConversation({})
  await plugins.invokeAction(pluginId, 'attach', { projectId, conversationId })
  const read = (resourceId: string, offset = 1) => plugins.invokeAction(pluginId, 'read_resource', { projectId, resourceId, offset }, { conversationId }) as Promise<{ content: string; nextOffset?: number }>
  assert.equal((await read('guide')).nextOffset, 2)
  assert.match((await read('guide', 2)).content, /^b+\n文件结尾$/)
  assert.match((await read('specs')).content, /来自共享笔记/)
  const reference = { projectId, resourceId: 'specs' }
  await assertRejectsCode(() => plugins.invokeAction(pluginId, 'read_resource', reference), 'validation_error')
  const preview = await plugins.invokeAction(pluginId, 'read_resource', { ...reference, conversationId }) as { content: string }
  assert.match(preview.content, /来自共享笔记/)
  await plugins.invokeAction('core:profiles', 'update', { id: 'assistant', resources: [
    { kind: 'reference', name: 'Specs', id: 'specs', reference: items[0]!.reference },
  ] })
  const readProfile = () => plugins.invokeAction('core:profiles', 'read_resource', { id: 'assistant', resourceId: 'specs' }, { conversationId }) as Promise<{ content: string }>
  await plugins.disable(pluginId)
  assert.equal((await readProfile()).content, preview.content)
  await plugins.enable(pluginId)
  await plugins.disable('builtin:notes')
  await assertRejectsCode(readProfile, 'reference_provider_unavailable')
  await assertRejectsCode(() => read('specs'), 'reference_provider_unavailable')
})

test('项目引用整库或空目录只保存一个范围，按需列举、搜索和读取最新笔记，拒绝跨范围读取', async t => {
  const { kernel, dataDir } = await openMinimalRuntime([createNotesPlugin(), createProjectsPlugin()], { t })
  const { plugins } = kernel
  const run = <T = unknown>(action: string, input: object) => plugins.invokeAction(pluginId, action, input) as Promise<T>
  const notes = <T = unknown>(action: string, input: object) => plugins.invokeAction('builtin:notes', action, input) as Promise<T>
  const path = join(dataDir, 'external')
  await mkdir(join(path, 'review'), { recursive: true })
  const source = await notes<{ id: string; path: string; nodeId: string }>('add_vault', { id: 'manuals', path })
  const location = { kind: 'noteScope', nodeId: source.nodeId, vault: source.id, vaultPath: source.path } as const
  const folder = { ...location, id: 'folder', name: 'Reviews', folder: 'review' }
  const root = { ...location, id: 'root', name: 'Manuals', folder: '' }
  const project = await run<Project>('create', { name: 'Research', resources: [folder] })
  const book = await run<Project>('create', { name: 'Manuals', resources: [root] })
  const read = (input: object = {}) => run<{ content: string; nextOffset?: number; truncated: boolean; readMoreHint?: string }>('read_resource', { projectId: project.id, resourceId: folder.id, ...input })
  assert.equal((await read()).content, '目录\treview/')
  await assert.rejects(run('update', { projectId: project.id, name: 'Invalid edit', resources: [{ ...folder, folder: 'missing' }] }))
  assert.deepEqual(await run('get', { projectId: project.id }), project)
  await notes('create', { vault: source.id, title: 'First', folder: 'review', content: 'bodyneedle inside' })
  await notes('create', { vault: source.id, title: 'Other', folder: 'review-old', content: 'bodyneedle outside' })
  await writeFile(join(path, 'flat.md'), 'bodyneedle root')
  await mkdir(join(path, 'review', 'nested'))
  await writeFile(join(path, 'review', 'nested', 'later.md'), 'bodyneedle later')
  const list = (await read()).content
  assert.match(list, /review\/First\.md/)
  assert.match(list, /review\/nested\/later\.md/)
  assert.doesNotMatch(list, /bodyneedle|Other\.md|flat\.md/)
  const page = await read({ limit: 1 })
  assert.equal(page.nextOffset, 2)
  assert.equal(`${page.content}\n${(await read({ offset: page.nextOffset })).content}`, list)
  const results = (await read({ query: 'bodyneedle' })).content
  assert.match(results, /later\.md/)
  assert.doesNotMatch(results, /Other\.md|flat\.md/)
  assert.match((await read({ path: 'review/nested/later.md' })).content, /bodyneedle later/)
  assert.match((await read({ projectId: book.id, resourceId: root.id, path: 'flat.md' })).content, /bodyneedle root/)
  const longPath = 'review/long.md'
  await writeFile(join(path, longPath), `${'a'.repeat(20_000)}\n${'b'.repeat(20_000)}\nend`)
  const first = await read({ path: longPath })
  assert.equal(first.nextOffset, 2)
  assert.equal(first.content.length, 20_000)
  assert.match((await read({ path: longPath, offset: first.nextOffset })).content, /^b+\nend$/)
  await Promise.all(Array.from({ length: 101 }, (_, i) => writeFile(join(path, 'review', `sample-${i}.md`), 'manymatches')))
  const search = await read({ query: 'manymatches', limit: 2 })
  assert.equal(search.nextOffset, 3)
  const lastPage = await read({ query: 'manymatches', offset: search.nextOffset })
  assert.equal(lastPage.nextOffset, undefined)
  assert.equal(lastPage.truncated, true)
  assert.ok(lastPage.readMoreHint)
  await assertRejectsCode(() => read({ path: 'review-old/Other.md' }), 'notes_path_escape', 403)
  await assertRejectsCode(() => read({ path: 'review/../flat.md' }), 'notes_path_escape', 403)
  await assertRejectsCode(() => read({ path: 'review/First.md', query: 'First' }), 'validation_error')
  assert.deepEqual((await run<Project>('get', { projectId: project.id })).resources, [folder])
  await assertRejectsCode(() => run('update', { projectId: project.id, resources: [folder, { ...folder, id: 'copy', name: 'Duplicate' }] }), 'validation_error')
  await notes('remove_vault', { id: source.id })
  await assertRejectsCode(() => read(), 'not_found', 404)
  const replacement = join(dataDir, 'replacement')
  await mkdir(join(replacement, 'review'), { recursive: true })
  await writeFile(join(replacement, 'review', 'First.md'), 'different source')
  await notes('add_vault', { id: source.id, path: replacement })
  await assertRejectsCode(() => read({ path: 'review/First.md' }), 'vault_changed', 409)
  await assertRejectsCode(() => run('create', { name: 'Stale', resources: [folder] }), 'vault_changed', 409)
  await plugins.disable('builtin:notes')
  await assertRejectsCode(() => read(), 'reference_provider_unavailable')
  await assertRejectsCode(() => run('create', { name: 'Unavailable', resources: [root] }), 'reference_provider_unavailable')
  const saved = await run<Project>('update', { projectId: project.id, name: 'Renamed' })
  assert.deepEqual(saved.resources, [folder])
  assert.deepEqual((await run<Project>('update', { projectId: project.id, resources: [] })).resources, [])
})

test('a discussion proposal is an inert timeline entry, scoped to its source and an optional peer', async t => {
  const { kernel, faux } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin()], { t })
  const { plugins, conversations } = kernel
  const collaborate = <T = unknown>(action: string, input: unknown) => plugins.invokeAction(collaboration, action, input) as Promise<T>
  const act = <T = unknown>(action: string, input: unknown) => plugins.invokeAction(pluginId, action, input) as Promise<T>
  const { id: projectId } = await act<Project>('create', { name: 'Client', defaultWorkspaceId: 'web', resources: [
    { id: 'web', kind: 'workspace', name: 'Browser', nodeId: 'local', cwd: '/web' },
  ] })
  const { id } = await conversations.createConversation({ title: 'Planning' })
  const { id: targetConversationId } = await conversations.createConversation({ title: 'Mobile' })
  const other = await conversations.createConversation({ title: 'Independent' })
  const child = await conversations.createConversation({ parentConversationId: id })
  for (const conversationId of [id, targetConversationId]) await act('attach', { projectId, conversationId })
  const topic = { title: 'Touch input', draft: 'Which gestures should be available on mobile?' }
  const suggestion = { suggestions: [topic] }
  const proposed = { conversationId: id, suggestions: [{ ...topic, targetConversationId }, { title: 'Keyboard', draft: 'Which shortcuts?' }] }
  const commands = (conversationId: number) => plugins.invokeAction(collaboration, 'suggest_discussion', { ...suggestion, conversationId }, { conversationId })
  const before = conversations.listConversations().map(c => c.id)
  const peerBefore = conversations.getConversation(targetConversationId)
  const directory = () => plugins.getPublicDoc(pluginId, PROJECT_DIRECTORY_DOC).value
  const original = directory()
  const toolVisibility: boolean[] = []
  faux.setResponses([
    ctx => {
      toolVisibility.push(getCurrentTools(ctx.messages as never).some(tool => tool.name === 'collaboration_suggest_discussion'))
      return fauxAssistantMessage([fauxToolCall('collaboration_suggest_discussion', proposed)], { stopReason: 'toolUse' })
    },
    fauxAssistantMessage('You can continue in the mobile conversation or open a new discussion.'),
  ])
  await conversations.submitInput(id, 'Can we talk about gestures separately?')
  await conversations.waitForIdle(id)
  const entries = (await conversations.getConversationDetail(id)).entries
  const last = entries.find(e => e.kind === 'pi.tool-result')?.model?.[0] as { details?: unknown; isError?: boolean }
  assert.ok(last && !last.isError)
  assert.deepEqual(last.details, { ...proposed, scope: { pluginId, id: projectId } })
  const next = await commands(id) as DiscussionDestination
  assert.equal(next.reference.provider, collaboration)
  assert.equal(next.reference.target, `conversation:${id}`)
  assert.equal(next.reference.label, 'Planning')
  assert.deepEqual([next.profileId, next.nodeId, next.cwd], ['assistant', 'local', '/web'])
  assert.deepEqual(next.suggestions, [topic])
  const batch = await collaborate<DiscussionDestination>('suggest_discussion', proposed)
  assert.deepEqual(batch.suggestions, proposed.suggestions)
  assert.deepEqual(batch.reference, next.reference)
  assert.deepEqual(conversations.listConversations().map(c => c.id), before)
  assert.deepEqual(conversations.getConversation(targetConversationId), peerBefore)
  assert.deepEqual(directory(), original)
  assert.deepEqual(await collaborate('messages', { range: 'global', sourceConversationId: id }), { total: 0, items: [], unavailable: [] })
  assert.deepEqual(((await commands(other.id)) as DiscussionDestination).suggestions, [topic])
  await assertRejectsCode(() => commands(child.id), 'conversation_scope_violation')
  const remote = await plugins.invokeAction(collaboration, 'suggest_discussion', { ...suggestion, conversationId: targetConversationId },
    { conversationId: id }, { surface: 'run_action' }) as DiscussionDestination
  assert.equal(remote.reference.target, `conversation:${targetConversationId}`)
  const offer = (payload: object) => collaborate<DiscussionDestination>('suggest_discussion', { conversationId: id, ...payload })
  const propose = (patch: object) => offer({ suggestions: [topic, { ...topic, ...patch }] })
  for (const patch of [{ draft: ' /clear' }, { title: '  ' }, { targetConversationId: id }, { unknown: true }, { draft: 'a'.repeat(2001) }]) {
    await assertRejectsCode(() => propose(patch), 'validation_error')
  }
  for (const payload of [topic, { suggestions: [] }, { suggestions: Array(6).fill(topic) }, { suggestions: [topic], ...topic }]) {
    await assertRejectsCode(() => offer(payload), 'validation_error')
  }
  const five = await offer({ suggestions: Array.from({ length: 5 }, (_, i) => ({ title: ` Topic ${i} `, draft: ' Question? ' })) })
  assert.deepEqual(five.suggestions[4], { title: 'Topic 4', draft: 'Question?' })
  for (const c of [other, child]) await assertRejectsCode(() => propose({ targetConversationId: c.id }), 'conversation_scope_violation')
  await act('detach', { projectId, conversationId: targetConversationId })
  await assertRejectsCode(() => propose({ targetConversationId }), 'conversation_scope_violation')
  await act('archive', { projectId })
  await assertRejectsCode(() => commands(id), 'scope_archived')
  for (const cid of [id, other.id]) {
    faux.setResponses([ctx => {
      toolVisibility.push(getCurrentTools(ctx.messages as never).some(tool => tool.name === 'collaboration_suggest_discussion'))
      return fauxAssistantMessage('OK')
    }])
    await conversations.submitInput(cid, 'Continue here.')
    await conversations.waitForIdle(cid)
  }
  assert.deepEqual(toolVisibility, [true, false, true])
})

test('discussion references bind both conversations to the original project and survive a safe retry', async t => {
  const { kernel: { conversations, plugins }, faux } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin()], { t })
  const collaborate = <T = unknown>(action: string, input: unknown) => plugins.invokeAction(collaboration, action, input) as Promise<T>
  const act = <T = unknown>(action: string, input: unknown) => plugins.invokeAction(pluginId, action, input) as Promise<T>
  const { id: projectId } = await act<Project>('create', { name: 'Design' })
  const other = await act<Project>('create', { name: 'Elsewhere' })
  const { id } = await conversations.createConversation({ title: 'a'.repeat(179) + ' b' })
  await act('attach', { projectId, conversationId: id })
  const { reference } = await collaborate<DiscussionDestination>('suggest_discussion', { conversationId: id, suggestions: [{ title: 'Focus', draft: 'What should receive focus?' }] })
  assert.equal(reference.label, 'a'.repeat(179))
  const draft = { meta: { [pluginId]: { scopeId: projectId } }, references: [reference] }
  const receiver = await conversations.createConversation({})
  const first = await conversations.createConversation({})
  const send = (cid: number, payload: typeof draft) => conversations.submitInput(cid, 'Discuss only', payload)
  let prompt = ''
  faux.setResponses([ctx => { prompt = JSON.stringify(ctx); return fauxAssistantMessage('OK') }, fauxAssistantMessage('OK')])
  await send(first.id, draft)
  await conversations.waitForIdle(first.id)
  assert.ok(prompt.includes(`Discussion source: conversation:${id}`))
  await assertRejectsCode(() => send(receiver.id, { ...draft, meta: { [pluginId]: { scopeId: other.id } } }), 'input_blocked')
  await assertRejectsCode(() => send(receiver.id, { ...draft, references: [{ ...reference, id: `${reference.id}/extra` }] }), 'input_blocked')
  await act('attach', { projectId: other.id, fromProjectId: projectId, conversationId: id })
  await assertRejectsCode(() => send(receiver.id, draft), 'input_blocked')
  await assertRejectsCode(() => conversations.submitInput(first.id, 'resend', { references: [reference] }), 'input_blocked')
  assert.equal((await act<{ project: Project | null }>('current', { conversationId: receiver.id })).project, null)
  await send(receiver.id, { ...draft, references: [] })
  await conversations.waitForIdle(receiver.id)
  assert.equal((await act<{ project: Project }>('current', { conversationId: receiver.id })).project.id, projectId)
})

test('a disabled profile owner cannot supply a project default', async t => {
  const { kernel } = await openMinimalRuntime([createWorktreePlugin(), createProjectsPlugin()], { t })
  const defaultProfileId = 'managed-reviewer'
  await kernel.profiles.save({ id: defaultProfileId, name: 'Reviewer', managedByPlugin: WORKTREE_PLUGIN_ID })
  const project = await kernel.plugins.invokeAction(pluginId, 'create', { name: 'Review' }) as Project
  const change = () => kernel.plugins.invokeAction(pluginId, 'update', { projectId: project.id, defaultProfileId })
  await kernel.plugins.disable(WORKTREE_PLUGIN_ID)
  await assertRejectsCode(change, 'profile_inactive', 400)
})

test('跨项目发送请求，首轮只使用目标项目上下文，重启后复用原目标并回复发起方', async t => {
  const dataDir = useTempDir(t, 'helmx-project-send-')
  const senderDir = join(dataDir, 'sender-checkout'), receiverDir = join(dataDir, 'receiver-checkout')
  await Promise.all([mkdir(senderDir), mkdir(receiverDir)])
  const boot = () => openMinimalRuntime([createProjectsPlugin(), createCollaborationPlugin(), createMemoryPlugin()], { t, dataDir })
  const first = await boot()
  const { profiles, conversations, plugins } = first.kernel
  await profiles.save({ id: 'reviewer', name: 'Reviewer', restrictToCwd: true })
  const project = (action: string, input: object) => plugins.invokeAction(pluginId, action, input) as Promise<Project>
  const sender = await project('create', {
    name: 'Sender', instructions: 'sender-private-instructions', defaultWorkspaceId: 'repo',
    resources: [{ id: 'repo', kind: 'workspace', name: 'sender-private-files', nodeId: 'local', cwd: senderDir }],
  })
  const receiver = await project('create', {
    name: 'Receiver', instructions: 'receiver-instructions', defaultProfileId: 'reviewer', defaultWorkspaceId: 'repo',
    resources: [{ id: 'repo', kind: 'workspace', name: 'receiver-files', nodeId: 'local', cwd: receiverDir }],
  })
  const { id: sourceConversationId } = await conversations.createConversation({ cwd: senderDir })
  const other = await conversations.createConversation({ cwd: senderDir })
  for (const conversationId of [sourceConversationId, other.id]) await project('attach', { projectId: sender.id, conversationId })
  for (const [projectId, text] of [[sender.id, 'sender-private-memory'], [receiver.id, 'receiver-memory']]) {
    await plugins.invokeAction('builtin:memory', 'set', { projectId, text })
  }
  let prompt = ''
  first.faux.setResponses([ctx => { prompt = JSON.stringify(ctx); return fauxAssistantMessage('Started.') }])
  const input = { sourceConversationId, targetScope: { pluginId, id: receiver.id }, text: 'Check the release', requestId: 'release' }
  const delegated = await plugins.invokeAction(collaboration, 'send', input) as MessageReceipt
  const { targetConversationId, messageId } = delegated
  await conversations.waitForIdle(targetConversationId)
  assert.deepEqual(delegated.sourceScope, { pluginId, id: sender.id })
  assert.deepEqual(delegated.targetScope, input.targetScope)
  assert.equal(delegated.requireReply, true)
  assert.equal(delegated.rootMessageId, messageId)
  const target = conversations.getConversation(targetConversationId)
  assert.equal(target.parentConversationId, undefined)
  assert.equal(target.profileId, 'reviewer')
  assert.equal(target.cwd, receiverDir)
  assert.match(prompt, /Check the release/)
  assert.match(prompt, /receiver-instructions/)
  assert.match(prompt, /receiver-memory/)
  assert.match(prompt, /receiver-files/)
  assert.doesNotMatch(prompt, /sender-private|sender-checkout/)
  await assertRejectsCode(() => project('detach', { projectId: receiver.id, conversationId: targetConversationId }), 'project_conversation_busy')
  await first.close()
  const { kernel, faux } = await boot()
  const again = () => kernel.plugins.invokeAction(collaboration, 'send', input)
  assert.deepEqual(await again(), delegated)
  assert.equal(kernel.conversations.getConversation(targetConversationId).completionSeq, 1)
  faux.setResponses([fauxAssistantMessage('Reviewed.')])
  const receipt = await kernel.plugins.invokeAction(collaboration, 'send', {
    replyTo: messageId, intent: 'result', text: 'Verified', sourceConversationId: targetConversationId, requestId: 'verified',
  }) as MessageReceipt
  assert.deepEqual(receipt.sourceScope, input.targetScope)
  assert.deepEqual(receipt.targetScope, delegated.sourceScope)
  assert.equal(receipt.targetConversationId, sourceConversationId)
  await kernel.conversations.waitForIdle(sourceConversationId)
  assert.equal(kernel.conversations.getConversation(other.id).completionSeq, 0)
  assert.deepEqual(await again(), delegated)
  const thread = await kernel.plugins.invokeAction(collaboration, 'messages', { conversationId: sourceConversationId, rootMessageId: messageId }) as MessagePage
  assert.equal(thread.total, 2)
  assert.equal(thread.items.find(item => item.messageId === messageId)?.replyMessageId, receipt.messageId)
  await kernel.plugins.disable(pluginId)
  await assertRejectsCode(again, 'message_scope_changed')
  await assertRejectsCode(() => kernel.plugins.invokeAction(collaboration, 'send', { sourceConversationId, text: 'private', requestId: 'private' }), 'message_scope_changed')
})

test('目标项目未设置默认角色和工作区时使用顶层会话默认值，不继承发起方角色或目录', async t => {
  const cwd = useTempDir(t, 'helmx-project-defaults-')
  const sourceCwd = join(cwd, 'private')
  await mkdir(sourceCwd)
  const { kernel: { conversations, plugins, profiles }, faux } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin()], { t, cwd })
  await profiles.save({ id: 'sender', name: 'Sender', cwd: sourceCwd })
  const source = await conversations.createConversation({ profileId: 'sender' })
  const project = await plugins.invokeAction(pluginId, 'create', { name: 'Empty' }) as Project
  const request = { sourceConversationId: source.id, targetScope: { pluginId, id: project.id }, text: 'Review', requestId: 'review' }
  faux.setResponses([fauxAssistantMessage('Started')])
  const { targetConversationId } = await plugins.invokeAction(collaboration, 'send', request) as MessageReceipt
  await conversations.waitForIdle(targetConversationId)
  const target = conversations.getConversation(targetConversationId)
  assert.equal(target.cwd, cwd)
  assert.equal(target.profileId, 'assistant')
  assert.equal((plugins.getPublicSessionDoc(pluginId, PROJECT_MEMBERSHIP_DOC, target.id).value as { projectId: string }).projectId, project.id)
  faux.setResponses([fauxAssistantMessage('Received')])
  const additional = await plugins.invokeAction(collaboration, 'send', { ...request, text: 'Additional review', requestId: 'additional' }) as MessageReceipt
  assert.notEqual(additional.targetConversationId, target.id)
  await conversations.waitForIdle(additional.targetConversationId)
  assert.equal(conversations.getConversation(target.id).completionSeq, 1)
})

test('人工发送仍以 agent 投递，停用时删除目标后只回复一次阻塞消息，重启不能改投', async t => {
  const dataDir = useTempDir(t, 'helmx-retired-send-')
  const boot = () => openMinimalRuntime([createProjectsPlugin(), createCollaborationPlugin()], { t, dataDir })
  const first = await boot()
  const { plugins, conversations } = first.kernel
  const { id: projectId } = await plugins.invokeAction(pluginId, 'create', { name: 'Review' }) as Project
  const source = await conversations.createConversation({})
  const target = await conversations.createConversation({})
  const next = await conversations.createConversation({})
  for (const conversationId of [target.id, next.id]) await plugins.invokeAction(pluginId, 'attach', { projectId, conversationId })
  const input = { text: 'Review', sourceConversationId: source.id, targetConversationId: target.id, targetScope: { pluginId, id: projectId }, requestId: 'review' }
  const caller = { surface: 'http', authKind: 'user' } as const
  first.faux.setResponses([fauxAssistantMessage('Received')])
  const original = await plugins.invokeAction(collaboration, 'send', input, {}, caller) as MessageReceipt
  await conversations.waitForIdle(target.id)
  const entry = (await conversations.getConversationDetail(target.id)).entries.find(e => e.kind === 'helmx.input')
  assert.equal((entry?.data as { origin: string }).origin, 'agent')
  await plugins.disable(collaboration)
  await conversations.deleteConversation(target.id)
  first.faux.setResponses([fauxAssistantMessage('Acknowledged deletion.')])
  await plugins.enable(collaboration)
  await conversations.waitForIdle(source.id)
  await first.close()
  const { kernel } = await boot()
  assert.deepEqual(await kernel.plugins.invokeAction(collaboration, 'send', input, {}, caller), original)
  const replies = await kernel.plugins.invokeAction(collaboration, 'messages', {
    conversationId: source.id, replyTo: original.messageId,
  }) as MessagePage
  assert.deepEqual(replies.items.map(item => [item.intent, item.automatic, item.targetConversationId]), [['blocked', true, source.id]])
  await assertRejectsCode(() => kernel.plugins.invokeAction(collaboration, 'send', { ...input, targetConversationId: next.id }, {}, caller), 'request_id_conflict', 409)
  assert.equal(kernel.conversations.getConversation(next.id).lastEntryId, next.lastEntryId)
})
