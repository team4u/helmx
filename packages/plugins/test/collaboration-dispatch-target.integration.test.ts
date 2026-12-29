import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationInput, ConversationSummary, HelmxPluginContext } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID, COLLABORATION_SCOPE_CAPABILITY_ID, type CollaborationScope, type ScopeProvider, type Tracking } from '../src/collaboration/contracts.js'
import { createCollaborationPlugin } from '../src/collaboration.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import type { WorkSummary } from '../src/collaboration/work-contracts.js'
import { createLedger } from '../src/collaboration/work-ledger.js'
import { registerCoordination, type DispatchReceipt, type ReportOutput } from '../src/collaboration/dispatch.js'
import { resolvePeer } from '../src/collaboration/dispatch-target.js'
import { createWorktreePlugin, WORKTREE_PLUGIN_ID } from '../src/worktree.js'
import { assertRejectsCode, createGitTemplate, openMinimalRuntime, sameRealPath, createTempDir, waitFor } from './helpers/plugin-test-env.js'

test('Projects 停用时的独立委托在 Collaboration 停用期间迁入项目，恢复后不再允许写入', async t => {
  const { kernel: { plugins, conversations }, faux } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin()], { t })
  const source = await conversations.createConversation({})
  const target = await conversations.createConversation({})
  await plugins.disable(PROJECTS_PLUGIN_ID)
  faux.setResponses([fauxAssistantMessage('Checking')])
  const { workId } = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'dispatch', {
    targetConversationId: target.id, text: 'Review', requestId: 'review',
  }, { conversationId: source.id }) as DispatchReceipt
  await conversations.waitForIdle(target.id)
  await plugins.disable(COLLABORATION_PLUGIN_ID)
  await plugins.enable(PROJECTS_PLUGIN_ID)
  const project = await plugins.invokeAction(PROJECTS_PLUGIN_ID, 'create', { name: 'Review' }) as { id: string }
  await plugins.invokeAction(PROJECTS_PLUGIN_ID, 'attach', { projectId: project.id, conversationId: target.id })
  await plugins.enable(COLLABORATION_PLUGIN_ID)
  await assertRejectsCode(() => plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', {
    workId, expectedRevision: 1, expectedOwnerVersion: 0, operation: 'pause', requestId: 'pause',
  }, { conversationId: source.id }), 'work_conflict')
  const detail = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'work_detail', { workId, range: 'global' }) as WorkSummary
  assert.equal(detail.phase, 'cancelled')
  assert.deepEqual(detail.operations, [])
})

async function setup(t: TestContext) {
  let ctx!: HelmxPluginContext
  const { kernel } = await openMinimalRuntime([
    createWorktreePlugin(), { id: 'test:dispatch-target', definePlugin(context) { ctx = context } },
  ], { t })
  const scope: CollaborationScope = { id: 'example', workspaces: [] }
  const peer = (source: ConversationSummary, existing?: ConversationSummary, env: { nodeId?: string; cwd?: string } = {}, project?: CollaborationScope) => resolvePeer(
    ctx, project, source, { text: 'review', ...env }, existing, init => ctx.host.createConversation(init),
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

test('同 Profile 新目标按默认节点、目录解析，缺省目录时从受管树回到主仓，已有目标保留实际环境', async t => {
  const root = createTempDir(t, 'helmx-peer-target-')
  const git = createGitTemplate()
  t.onTestFinished(() => git.cleanup())
  const repo = git.cloneTo(join(root, 'repo'))
  const { kernel, scope, peer } = await setup(t)
  const { conversations, profiles, plugins } = kernel
  const profile = { id: 'worker', name: 'Worker' }
  await profiles.save({ ...profile, cwd: root, nodeId: 'local' })
  const { id } = await conversations.createConversation({ profileId: profile.id, cwd: repo })
  await plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId: id })
  const source = conversations.getConversation(id)
  assert.ok(!sameRealPath(source.cwd, repo))
  assert.ok(sameRealPath((await peer(source)).cwd, root))
  await profiles.save({ ...profile, nodeId: 'offline', cwd: '/remote' })
  await assertRejectsCode(() => peer(source), 'node_offline', 409)
  scope.workspaces = [{ id: 'workspace', nodeId: 'local', cwd: root }]
  scope.defaultWorkspaceId = 'workspace'
  const existing = await peer(source, undefined, {}, scope)
  assert.ok(sameRealPath(existing.cwd, root))
  delete scope.defaultWorkspaceId
  assert.equal(await peer(source, existing), existing)
  await profiles.save(profile)
  assert.ok(sameRealPath((await peer(source)).cwd, repo))
  scope.defaultWorkspaceId = 'workspace'
  scope.defaultProfileId = profile.id
  assert.ok(sameRealPath((await peer(source, undefined, { nodeId: 'local' }, scope)).cwd, repo))
  assert.ok(sameRealPath((await peer(source, undefined, { cwd: repo }, scope)).cwd, repo))
  await assertRejectsCode(() => peer(source, undefined, { nodeId: 'other' }, scope), 'validation_error', 400)
  assert.equal(conversations.getConversation(id).cwd, source.cwd)
})

async function workFixture(t: TestContext, mode: 'existing' | 'attached' | 'isolated' | 'configured' = 'existing') {
  const root = createTempDir(t, 'helmx-work-environment-')
  const git = createGitTemplate()
  t.onTestFinished(() => git.cleanup())
  const repo = git.cloneTo(join(root, 'repo'))
  const cwd = join(repo, 'sub')
  mkdirSync(cwd)
  const { kernel: { conversations, plugins, profiles }, faux } = await openMinimalRuntime([createWorktreePlugin(), createCollaborationPlugin()], {
    t, fauxOptions: { models: [{ id: 'faux-1', reasoning: true }, { id: 'faux-2', reasoning: true }] },
  })
  const source = await conversations.createConversation({ cwd })
  const attach = (conversationId: number) => plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId })
  const existing = mode === 'configured' ? undefined : await conversations.createConversation({ cwd })
  if (existing && mode === 'attached') await attach(existing.id)
  faux.setResponses([fauxAssistantMessage('Started')])
  const { workId, targetConversationId: id } = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'dispatch', {
    text: 'Review the release', requestId: 'review',
    ...(existing ? { targetConversationId: existing.id } : { cwd, model: 'faux/faux-1', thinkingLevel: 'low' }),
    ...(mode === 'isolated' && { isolation: 'worktree' }),
  }, { conversationId: source.id }) as DispatchReceipt
  await conversations.waitForIdle(id)
  const current = () => conversations.getConversation(id)
  const detach = async () => {
    const result = await plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', {
      cleanup: true, deleteBranch: true, allowUnverifiedUsage: true,
    }, { conversationId: id }) as { worktreeRetained: boolean }
    assert.equal(result.worktreeRetained, false)
    assert.equal(current().cwd, cwd)
  }
  const amend = async (expectedRevision = 1) => {
    faux.setResponses([fauxAssistantMessage('Received')])
    const view = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', {
      workId, expectedOwnerVersion: 0, expectedRevision, operation: 'amend', text: `Check build ${expectedRevision}`, requestId: `edit-${expectedRevision}`,
    }, { conversationId: source.id }) as WorkSummary
    await conversations.waitForIdle(id)
    const entries = (await conversations.getConversationDetail(id)).entries
    const amendments = entries.filter(e => e.kind === 'helmx.input' && (e.data as ConversationInput).meta?.reason === 'amend')
    return { view, amendments }
  }
  const assertNotDelivered = async () => {
    const { view, amendments } = await amend()
    assert.equal(view.phase, 'active', view.summary)
    assert.equal(view.notification?.reason, 'amend')
    assert.ok(view.notification?.error)
    assert.equal(view.next, 'owner')
    assert.equal(amendments.length, 0)
  }
  return { root, repo, git, conversations, plugins, profiles, source, id, current, attach, detach, amend, assertNotDelivered }
}

test('派工后进入自己的受管树，未指定的模型与思考等级可变，树内及清理后各收到一次修订', async t => {
  const { attach, detach, amend, conversations, id } = await workFixture(t)
  await attach(id)
  await conversations.updateConversation(id, { model: 'faux/faux-2', thinkingLevel: 'high' })
  const inside = await amend()
  assert.equal(inside.view.phase, 'active', inside.view.summary)
  assert.equal(inside.amendments.length, 1)
  await detach()
  assert.equal((await amend(2)).amendments.length, 2)
})

test('派工时已在自己的受管树，清理并重载协作插件后可在原来的子目录接收修订', async t => {
  const { plugins, detach, amend, attach, id } = await workFixture(t, 'attached')
  await detach()
  await plugins.disable(COLLABORATION_PLUGIN_ID)
  await plugins.enable(COLLABORATION_PLUGIN_ID)
  const restored = await amend()
  assert.equal(restored.view.phase, 'active', restored.view.summary)
  assert.equal(restored.amendments.length, 1)
  await attach(id)
  assert.equal((await amend(2)).amendments.length, 2)
})

test('受管树内的普通子目录允许修订，嵌套仓库拒绝修订', async t => {
  const { git, current, id, attach, conversations, amend } = await workFixture(t)
  await attach(id)
  const cwd = join(current().cwd, 'pkg')
  mkdirSync(cwd)
  await conversations.updateConversation(id, { cwd })
  assert.equal((await amend()).amendments.length, 1)
  git.cloneTo(cwd)
  const nested = await amend(2)
  assert.equal(nested.view.notification?.reason, 'amend')
  assert.equal(nested.amendments.length, 1)
})

test('解绑后手动回到派工时的同一工作树路径不再有绑定凭据', async t => {
  const { id, current, plugins, conversations, assertNotDelivered } = await workFixture(t, 'attached')
  const cwd = current().cwd
  await plugins.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_detach_current', {}, { conversationId: id })
  await conversations.updateConversation(id, { cwd })
  await assertNotDelivered()
})

test('显式隔离的委托不能跟随 detach 回到原目录', async t => {
  const { detach, assertNotDelivered } = await workFixture(t, 'isolated')
  await detach()
  await assertNotDelivered()
})

test.for(['model', 'thinkingLevel'] as const)('进入受管树后仍核对委托显式指定的 %s', async (field, t) => {
  const { attach, id, conversations, assertNotDelivered } = await workFixture(t, 'configured')
  await attach(id)
  await conversations.updateConversation(id, field === 'model' ? { model: 'faux/faux-2' } : { thinkingLevel: 'high' })
  await assertNotDelivered()
})

test('进入其他会话的受管树不投递修订', async t => {
  const { source, id, conversations, attach, assertNotDelivered } = await workFixture(t)
  await attach(source.id)
  await conversations.updateConversation(id, { cwd: conversations.getConversation(source.id).cwd })
  await assertNotDelivered()
})

test('同仓手动工作树没有会话绑定，不投递修订', async t => {
  const { root, repo, conversations, id, assertNotDelivered } = await workFixture(t)
  const cwd = join(root, 'linked')
  execFileSync('git', ['worktree', 'add', '--detach', cwd], { cwd: repo, stdio: 'pipe' })
  await conversations.updateConversation(id, { cwd })
  await assertNotDelivered()
})

test('换仓后取得自己的受管树仍拒绝原委托的修订', async t => {
  const { root, git, conversations, id, attach, assertNotDelivered } = await workFixture(t)
  await conversations.updateConversation(id, { cwd: git.cloneTo(join(root, 'other')) })
  await attach(id)
  await assertNotDelivered()
})

test('原来的子目录变成独立仓库后，即使从同一路径取得受管树也拒绝修订', async t => {
  const { git, current, id, attach, assertNotDelivered } = await workFixture(t)
  git.cloneTo(current().cwd)
  await attach(id)
  await assertNotDelivered()
})

test('绑定与 Git 登记仍在，树目录被另一仓库替换时拒绝修订', async t => {
  const { root, git, current, id, attach, assertNotDelivered } = await workFixture(t)
  await attach(id)
  renameSync(current().cwd, join(root, 'moved'))
  git.cloneTo(current().cwd)
  await assertNotDelivered()
})

test('清理后原来的子目录变成独立仓库时拒绝修订', async t => {
  const { git, current, detach, assertNotDelivered } = await workFixture(t, 'attached')
  await detach()
  git.cloneTo(current().cwd)
  await assertNotDelivered()
})

test.for(['角色变更', '节点变更', '插件停用'])('受管树内%s时拒绝修订', async (change, t) => {
  const { id, conversations, profiles, plugins, current, attach, assertNotDelivered } = await workFixture(t)
  await attach(id)
  if (change === '角色变更') {
    await profiles.save({ id: 'reviewer', name: 'Reviewer' })
    await conversations.updateConversation(id, { profileId: 'reviewer' })
  } else if (change === '节点变更') await conversations.updateConversation(id, { nodeId: 'other', cwd: current().cwd })
  else await plugins.disable(WORKTREE_PLUGIN_ID)
  await assertNotDelivered()
})

test('真实内核在范围插件复启后唤醒发件箱，只向发起会话投递一次', async t => {
  const providerId = 'test:scope'
  const group: CollaborationScope = { id: 'team', workspaces: [] }
  const tracking = new Map<number, Tracking>()
  const { kernel: { plugins, conversations }, faux } = await openMinimalRuntime([{
    id: providerId, definePlugin(ctx) {
      ctx.provide<ScopeProvider>(COLLABORATION_SCOPE_CAPABILITY_ID, {
        get: () => group, rootScopeId: () => group.id, resolve: () => group, directoryDoc: 'directory',
        exclusive: fn => fn(), async attach() { assert.fail('dispatch must reuse the existing conversation') },
      })
    },
  }, {
    id: COLLABORATION_PLUGIN_ID, definePlugin(ctx) {
      registerCoordination(ctx, {
        get: id => tracking.get(id),
        async set(id, value) { if (value) tracking.set(id, value); else tracking.delete(id) },
      }, createLedger(ctx), () => {})
    },
  }], { t })
  const source = await conversations.createConversation({})
  const peer = await conversations.createConversation({})
  const next = await conversations.createConversation({})
  faux.setResponses([fauxAssistantMessage('Started'), fauxAssistantMessage('Received')])
  const { workId } = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'dispatch', {
    sourceConversationId: source.id, targetConversationId: peer.id, text: 'Check the release',
  }) as DispatchReceipt
  await conversations.waitForIdle(peer.id)
  await plugins.disable(providerId)
  const report = () => plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'report', {
    revision: 1, workId, conversationId: peer.id, kind: 'result', summary: 'Verified', requestId: 'result',
  }) as Promise<ReportOutput>
  assert.equal((await report()).delivery, 'pending')
  await plugins.enable(providerId)
  const inputs = async (id: number) => (await conversations.getConversationDetail(id)).entries.filter(e => e.kind === 'helmx.input')
  await waitFor(async () => (await inputs(source.id)).length > 0)
  await conversations.waitForIdle(source.id)
  const receipt = await report()
  assert.equal(receipt.delivery, 'delivered')
  assert.equal(receipt.recipientConversationId, source.id)
  await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', { workId,reportId:receipt.reportId,operation:'accept',requestId:'accept',expectedOwnerVersion: 0, expectedRevision:1 }, {conversationId:source.id})
  assert.equal((await inputs(next.id)).length, 0)
  assert.equal((await inputs(source.id)).length, 1)
  assert.equal(tracking.get(peer.id), 'resolved')
})
