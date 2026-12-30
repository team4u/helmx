import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationInput, ConversationSummary, HelmxPluginContext } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID, type CollaborationScope } from '../src/collaboration/contracts.js'
import { registerMessages } from '../src/collaboration/messages.js'
import type { MessageReceipt, MessagePage } from '../src/collaboration/message-contracts.js'
import { resolvePeer } from '../src/collaboration/message-target.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import { createWorktreePlugin, WORKTREE_PLUGIN_ID } from '../src/worktree.js'
import { DEFAULT_PROJECT_ID } from '../src/projects/navigation.js'
import { assertRejectsCode, createGitTemplate, deferred, fauxToolMsg, openMinimalRuntime, sameRealPath, createTempDir, waitFor } from './helpers/plugin-test-env.js'

const messages = { id: COLLABORATION_PLUGIN_ID, definePlugin(ctx: HelmxPluginContext) { registerMessages(ctx, () => {}) } }

test('个人空间会话保留派工和追加的执行记录，只有发起方验收后的答复产生未读', async t => {
  const { kernel: { plugins, conversations }, faux } = await openMinimalRuntime([messages, createProjectsPlugin()], { t })
  const { id: source } = await conversations.createConversation({ title: '发起方' })
  const send = (input: object) => plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'send', { sourceConversationId: source, ...input },
    {}, { surface: 'http', authKind: 'user' }) as Promise<MessageReceipt>
  const replyTo = deferred<string>()
  const finish: FauxResponseFactory = ctx => fauxAssistantMessage(ctx.messages.at(-1)?.role === 'toolResult' ? '移动端也通过' : '验收通过。')
  faux.setResponses([
    fauxAssistantMessage('构建通过'),
    async () => fauxToolMsg('collaboration_send', { requestId: 'result', intent: 'result', replyTo: await replyTo.promise, text: '两项均通过' }),
    finish, finish,
  ])
  const request = await send({ requestId: 'build', text: '核对构建' })
  const worker = request.targetConversationId
  await conversations.waitForIdle(worker)
  assert.partialDeepStrictEqual(conversations.getConversation(worker), { ownedBy: 'human', status: 'idle', unread: false, completionSeq: 1 })
  const append = await send({ requestId: 'mobile', intent: 'append', replyTo: request.messageId, text: '补查移动端' })
  replyTo.resolve(append.messageId)
  await conversations.waitForIdle(worker)
  const detail = await conversations.getConversationDetail(worker, { view: 'dialogue' })
  assert.partialDeepStrictEqual(detail, { status: 'idle', unread: false, completionSeq: 2, quietCompletion: true })
  assert.equal(detail.touchedAt, detail.createdAt)
  assert.ok(!detail.quiet && detail.entries.every(e => !e.quiet))
  assert.deepEqual(detail.entries.filter(e => e.kind === 'helmx.input').map(e => (e.data as ConversationInput).id), [request.inputId, append.inputId])
  assert.partialDeepStrictEqual(detail.entries.filter(e => e.kind === 'pi.assistant'), [
    { model: [{ content: [{ text: '构建通过' }] }] }, { model: [{ content: [{ text: '移动端也通过' }] }] },
  ])
  const history = await conversations.getConversationDetail(worker)
  const receipt = history.entries.find(e => e.kind === 'pi.tool-result')
  assert.ok(receipt && !receipt.quiet)
  assert.partialDeepStrictEqual(receipt.model?.[0], { details: { intent: 'result', replyTo: append.messageId, targetConversationId: source } })
  await conversations.waitForIdle(source)
  const reviewed = conversations.getConversation(source)
  assert.partialDeepStrictEqual(reviewed, { status: 'done', unread: true })
  assert.ok(reviewed.touchedAt > reviewed.createdAt)
  assert.ok(!reviewed.quiet && !reviewed.quietCompletion)
})

test('委托在 Collaboration 停用期间迁入项目，恢复后不再允许写入', async t => {
  const { kernel: { plugins, conversations }, faux } = await openMinimalRuntime([messages, createProjectsPlugin()], { t })
  const source = await conversations.createConversation({})
  const target = await conversations.createConversation({})
  faux.setResponses([fauxAssistantMessage('Checking')])
  const { messageId } = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'send', {
    targetConversationId: target.id, text: 'Review', requestId: 'review',
  }, { conversationId: source.id }) as MessageReceipt
  await conversations.waitForIdle(target.id)
  await plugins.disable(COLLABORATION_PLUGIN_ID)
  const project = await plugins.invokeAction(PROJECTS_PLUGIN_ID, 'create', { name: 'Review' }) as { id: string }
  await plugins.invokeAction(PROJECTS_PLUGIN_ID, 'move', { fromProjectId: DEFAULT_PROJECT_ID, projectId: project.id, conversationId: target.id })
  await plugins.enable(COLLABORATION_PLUGIN_ID)
  await assertRejectsCode(() => plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'send', {
    replyTo: messageId, requestId: 'edit', intent: 'append', text: 'fix',
  }, { conversationId: source.id }), 'message_scope_changed')
  const page = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'messages', { messageId, range: 'global' }) as MessagePage
  assert.equal(page.total, 0)
})

async function setup(t: TestContext) {
  let ctx!: HelmxPluginContext
  const { kernel } = await openMinimalRuntime([
    createWorktreePlugin(), createProjectsPlugin(), { id: 'test:message-target', definePlugin(context) { ctx = context } },
  ], { t })
  const scope: CollaborationScope = { id: DEFAULT_PROJECT_ID, workspaces: [] }
  const peer = (source: ConversationSummary, existing?: ConversationSummary, env: { nodeId?: string; cwd?: string } = {}, project?: CollaborationScope) => resolvePeer(
    ctx, { pluginId: PROJECTS_PLUGIN_ID, id: scope.id }, project ?? scope, source, { text: 'review', ...env }, existing, init => ctx.host.createConversation(init),
  )
  return { kernel, scope, peer }
}

test('受管 Profile 在插件停用后不能用于新委托或继续已有目标', async t => {
  const { kernel, scope, peer } = await setup(t)
  const profileId = 'managed-reviewer'
  await kernel.profiles.save({ id: profileId, name: 'Reviewer', managedByPlugin: WORKTREE_PLUGIN_ID })
  scope.defaultProfileId = profileId
  const source = await kernel.conversations.createConversation({})
  const existing = await peer(source, undefined, {}, scope)
  assert.equal(existing.profileId, profileId)
  await kernel.plugins.disable(WORKTREE_PLUGIN_ID)
  const before = kernel.conversations.listConversations().length
  await assertRejectsCode(() => peer(source, undefined, {}, scope), 'profile_inactive', 400)
  delete scope.defaultProfileId
  await assertRejectsCode(() => peer(source, existing), 'profile_inactive', 400)
  assert.equal(kernel.conversations.listConversations().length, before)
})

test('新目标使用项目默认工作区和角色，复用会话保持实际环境', async t => {
  const root = createTempDir(t, 'helmx-peer-target-')
  const repo = join(root, 'source')
  mkdirSync(repo)
  const { kernel: { conversations, profiles, plugins }, faux } = await openMinimalRuntime([messages, createProjectsPlugin()], { t })
  await profiles.save({ id: 'worker', name: 'Worker' })
  const workspace = { kind: 'workspace', id: 'repo', name: 'Repository', nodeId: 'local', cwd: root }
  const project = await plugins.invokeAction(PROJECTS_PLUGIN_ID, 'create', {
    name: 'Work', defaultProfileId: 'worker', defaultWorkspaceId: workspace.id, resources: [workspace],
  }) as { id: string }
  const scope = { pluginId: PROJECTS_PLUGIN_ID, id: project.id }
  const source = await conversations.createConversation({ scope, cwd: repo, profileId: 'assistant' })
  const send = (input: object) => plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'send', { text: 'Review', ...input }, { conversationId: source.id }) as Promise<MessageReceipt>
  faux.setResponses([fauxAssistantMessage('Received'), fauxAssistantMessage('Checked')])
  const first = await send({ requestId: 'new' })
  await conversations.waitForIdle(first.targetConversationId)
  const worker = conversations.getConversation(first.targetConversationId)
  assert.deepEqual(first.targetScope, scope)
  assert.equal(worker.profileId, 'worker')
  assert.ok(sameRealPath(worker.cwd, root))
  const existing = await conversations.createConversation({ scope, profileId: 'assistant', cwd: repo })
  await send({ requestId: 'existing', targetConversationId: existing.id })
  await conversations.waitForIdle(existing.id)
  assert.equal(conversations.getConversation(existing.id).profileId, 'assistant')
  assert.ok(sameRealPath(conversations.getConversation(existing.id).cwd, repo))
  await assertRejectsCode(() => send({ requestId: 'unknown', workspaceId: 'missing' }), 'validation_error')
  await assertRejectsCode(() => send({ requestId: 'conflict', workspaceId: 'repo', cwd: repo }), 'validation_error')
  await assertRejectsCode(() => send({ requestId: 'offline', nodeId: 'other' }), 'node_offline', 409)
})

async function workFixture(t: TestContext, mode: 'existing' | 'attached' | 'isolated' | 'configured' = 'existing') {
  const root = createTempDir(t, 'helmx-work-environment-')
  const git = createGitTemplate()
  t.onTestFinished(() => git.cleanup())
  const repo = git.cloneTo(join(root, 'repo'))
  const cwd = join(repo, 'sub')
  mkdirSync(cwd)
  const { kernel: { conversations, plugins, profiles }, faux } = await openMinimalRuntime([createWorktreePlugin(), createProjectsPlugin(), messages], {
    t, fauxOptions: { models: [{ id: 'faux-1', reasoning: true }, { id: 'faux-2', reasoning: true }] },
  })
  const source = await conversations.createConversation({ cwd })
  const attach = (conversationId: number) => plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId })
  const existing = mode === 'configured' || mode === 'isolated' ? undefined : await conversations.createConversation({ cwd })
  if (existing && mode === 'attached') await attach(existing.id)
  faux.setResponses([fauxAssistantMessage('Started')])
  const { messageId, worktreeId, targetConversationId: id } = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'send', {
    text: 'Review the release', requestId: 'review',
    ...(existing ? { targetConversationId: existing.id } : { cwd, model: 'faux/faux-1', thinkingLevel: 'low' }),
    ...(mode === 'isolated' && { isolation: 'worktree' }),
  }, { conversationId: source.id }, mode === 'isolated' ? {
    surface: 'http', authKind: 'process', callerPrincipal: 'plugin:test:worker',
    allowActions: plugins.listActions().filter(a => [WORKTREE_PLUGIN_ID, COLLABORATION_PLUGIN_ID, PROJECTS_PLUGIN_ID].includes(a.pluginId)).map(a => `${a.pluginId}.${a.id}`),
  } : undefined) as MessageReceipt
  assert.equal(conversations.getConversation(source.id).cwd, cwd)
  await conversations.waitForIdle(id)
  const current = () => conversations.getConversation(id)
  const detach = async () => {
    const result = await plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', {
      cleanup: true, deleteBranch: true, allowUnverifiedUsage: true,
    }, { conversationId: id }) as { worktreeRetained: boolean }
    assert.equal(result.worktreeRetained, false)
    assert.equal(current().cwd, cwd)
  }
  const amend = async (n = 1, requiredWorktreeId?: string) => {
    faux.setResponses([fauxAssistantMessage('Received')])
    const view = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'send', {
      replyTo: messageId, intent: 'append', text: `Check build ${n}`, requestId: `edit-${n}`, ...(requiredWorktreeId && { requiredWorktreeId }),
    }, { conversationId: source.id }) as MessageReceipt
    await conversations.waitForIdle(id)
    const entries = (await conversations.getConversationDetail(id)).entries
    const amendments = entries.filter(e => e.kind === 'helmx.input' && (e.data as ConversationInput).meta?.intent === 'append')
    return { view, amendments }
  }
  const assertNotDelivered = async () => {
    await assert.rejects(amend(), /environment|node|Node|worktree|工作树|目录/)
    const entries = (await conversations.getConversationDetail(id)).entries
    assert.equal(entries.filter(e => e.kind === 'helmx.input' && (e.data as ConversationInput).meta?.intent === 'append').length, 0)
  }
  return { root, repo, git, conversations, plugins, profiles, source, id, current, attach, detach, amend, assertNotDelivered, worktreeId }
}

test.for(['ordinary', 'pinned', 'foreign'] as const)('追加受理前失败，切换受管树后以原请求号重试 (%s)', async (mode, t) => {
  const { plugins, source, id, attach, detach, amend, worktreeId, conversations } = await workFixture(t, mode === 'pinned' ? 'isolated' : 'existing')
  let block = true
  await plugins.register({ id: 'test:reject-append', definePlugin(ctx) {
    ctx.hook.onInput(({ input }) => {
      if (block && input.meta?.intent === 'append') return { action: 'block', reason: 'test interruption' }
    })
  } })
  await assert.rejects(amend(1, worktreeId), /test interruption/)
  const history = () => plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'messages', { conversationId: source.id, intent: 'append' }) as Promise<MessagePage>
  const [failed] = (await history()).items
  assert.equal(failed?.delivery, 'failed')
  block = false
  if (mode === 'pinned') {
    assert.ok(worktreeId)
    await detach()
    await assertRejectsCode(() => amend(1, worktreeId), 'message_target_changed')
  } else if (mode === 'foreign') {
    await attach(source.id)
    await conversations.updateConversation(id, { cwd: conversations.getConversation(source.id).cwd })
    await assertRejectsCode(() => amend(), 'message_target_changed')
  } else {
    await attach(id)
    const retried = await amend()
    assert.equal(retried.view.messageId, failed.messageId)
    assert.equal(retried.view.delivery, 'delivered')
    assert.equal((await amend()).amendments.length, 1)
  }
  assert.equal((await history()).total, 1)
})

test('发送后进入自己的受管树，未指定的模型与思考等级可变，树内及清理后各收到一次追加消息', async t => {
  const { attach, detach, amend, conversations, id } = await workFixture(t)
  await attach(id)
  await conversations.updateConversation(id, { model: 'faux/faux-2', thinkingLevel: 'high' })
  const inside = await amend()
  assert.equal(inside.view.delivery, 'delivered')
  assert.equal(inside.amendments.length, 1)
  await detach()
  assert.equal((await amend(2)).amendments.length, 2)
})

test('发送时已在自己的受管树，清理并重载协作插件后可在原来的子目录接收追加消息', async t => {
  const { plugins, detach, amend, attach, id } = await workFixture(t, 'attached')
  await detach()
  await plugins.disable(COLLABORATION_PLUGIN_ID)
  await plugins.enable(COLLABORATION_PLUGIN_ID)
  const restored = await amend()
  assert.equal(restored.view.delivery, 'delivered')
  assert.equal(restored.amendments.length, 1)
  await attach(id)
  assert.equal((await amend(2)).amendments.length, 2)
})

test('受管树内的普通子目录允许追加消息，嵌套仓库拒绝追加消息', async t => {
  const { git, current, id, attach, conversations, amend } = await workFixture(t)
  await attach(id)
  const cwd = join(current().cwd, 'pkg')
  mkdirSync(cwd)
  await conversations.updateConversation(id, { cwd })
  assert.equal((await amend()).amendments.length, 1)
  git.cloneTo(cwd)
  await assert.rejects(amend(2), /worktree|工作树/)
})

test('解绑后手动回到发送时的同一工作树路径不再有绑定凭据', async t => {
  const { id, current, plugins, conversations, assertNotDelivered } = await workFixture(t, 'attached')
  const cwd = current().cwd
  await plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', {}, { conversationId: id })
  await conversations.updateConversation(id, { cwd })
  await assertNotDelivered()
})

test('回收隔离树后追加可继续，明确指定的工作树失效则拒绝', async t => {
  const { detach, amend, worktreeId, plugins, source, id, attach } = await workFixture(t, 'isolated')
  assert.ok(worktreeId)
  const history = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'messages', { conversationId: source.id }) as MessagePage
  const original = history.items.find(item => item.worktreeId === worktreeId)
  assert.ok(original?.worktreeBoundAt && original.targetConversationId === id)
  await amend(1, worktreeId)
  await detach()
  await assertRejectsCode(() => amend(2, worktreeId), 'message_target_changed')
  assert.equal((await amend(3)).amendments.length, 2)
  await attach(id)
  assert.equal((await amend(4)).amendments.length, 3)
  await detach()
})

test.for(['model', 'thinkingLevel'] as const)('进入受管树后仍核对委托显式指定的 %s', async (field, t) => {
  const { attach, id, conversations, assertNotDelivered } = await workFixture(t, 'configured')
  await attach(id)
  await conversations.updateConversation(id, field === 'model' ? { model: 'faux/faux-2' } : { thinkingLevel: 'high' })
  await assertNotDelivered()
})

test('进入其他会话的受管树不投递追加消息', async t => {
  const { source, id, conversations, attach, assertNotDelivered } = await workFixture(t)
  await attach(source.id)
  await conversations.updateConversation(id, { cwd: conversations.getConversation(source.id).cwd })
  await assertNotDelivered()
})

test('同仓手动工作树没有会话绑定，不投递追加消息', async t => {
  const { root, repo, conversations, id, assertNotDelivered } = await workFixture(t)
  const cwd = join(root, 'linked')
  execFileSync('git', ['worktree', 'add', '--detach', cwd], { cwd: repo, stdio: 'pipe' })
  await conversations.updateConversation(id, { cwd })
  await assertNotDelivered()
})

test('换仓后取得自己的受管树仍拒绝原委托的追加消息', async t => {
  const { root, git, conversations, id, attach, assertNotDelivered } = await workFixture(t)
  await conversations.updateConversation(id, { cwd: git.cloneTo(join(root, 'other')) })
  await attach(id)
  await assertNotDelivered()
})

test('原来的子目录变成独立仓库后，即使从同一路径取得受管树也拒绝追加消息', async t => {
  const { git, current, id, attach, assertNotDelivered } = await workFixture(t)
  git.cloneTo(current().cwd)
  await attach(id)
  await assertNotDelivered()
})

test('绑定与 Git 登记仍在，树目录被另一仓库替换时拒绝追加消息', async t => {
  const { root, git, current, id, attach, assertNotDelivered } = await workFixture(t)
  await attach(id)
  renameSync(current().cwd, join(root, 'moved'))
  git.cloneTo(current().cwd)
  await assertNotDelivered()
})

test('清理后原来的子目录变成独立仓库时拒绝追加消息', async t => {
  const { git, current, detach, assertNotDelivered } = await workFixture(t, 'attached')
  await detach()
  git.cloneTo(current().cwd)
  await assertNotDelivered()
})

test.for(['角色变更', '节点变更', '插件停用'])('受管树内%s时拒绝追加消息', async (change, t) => {
  const { id, conversations, profiles, plugins, current, attach, assertNotDelivered } = await workFixture(t)
  await attach(id)
  if (change === '角色变更') {
    await profiles.save({ id: 'reviewer', name: 'Reviewer' })
    await conversations.updateConversation(id, { profileId: 'reviewer' })
  } else if (change === '节点变更') await conversations.updateConversation(id, { nodeId: 'other', cwd: current().cwd })
  else await plugins.disable(WORKTREE_PLUGIN_ID)
  await assertNotDelivered()
})

test('真实内核在协作插件复启后只向发起会话投递一次', async t => {
  const { kernel: { plugins, conversations }, faux } = await openMinimalRuntime([messages, createProjectsPlugin()], { t })
  const source = await conversations.createConversation({})
  const peer = await conversations.createConversation({})
  const next = await conversations.createConversation({})
  faux.setResponses([fauxAssistantMessage('Started'), fauxAssistantMessage('Received')])
  const { messageId } = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'send', {
    sourceConversationId: source.id, targetConversationId: peer.id, text: 'Check the release', requestId: 'check',
  }) as MessageReceipt
  await conversations.waitForIdle(peer.id)
  await plugins.disable(COLLABORATION_PLUGIN_ID)
  await plugins.enable(COLLABORATION_PLUGIN_ID)
  const report = () => plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'send', {
    replyTo: messageId, sourceConversationId: peer.id, intent: 'result', text: 'Verified', requestId: 'result',
  }) as Promise<MessageReceipt>
  assert.equal((await report()).delivery, 'delivered')
  const inputs = async (id: number) => (await conversations.getConversationDetail(id)).entries.filter(e => e.kind === 'helmx.input')
  await waitFor(async () => (await inputs(source.id)).length > 0)
  await conversations.waitForIdle(source.id)
  const receipt = await report()
  assert.equal(receipt.delivery, 'delivered')
  assert.equal(receipt.targetConversationId, source.id)
  assert.equal((await inputs(next.id)).length, 0)
  assert.equal((await inputs(source.id)).length, 1)
})
