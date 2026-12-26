import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationSummary, HelmxPluginContext } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID, COLLABORATION_SCOPE_CAPABILITY_ID, type CollaborationScope, type ScopeProvider, type Tracking } from '../src/collaboration/contracts.js'
import { createLedger } from '../src/collaboration/dispatch-ledger.js'
import { registerCoordination, type DispatchIdentity, type ReportOutput } from '../src/collaboration/dispatch.js'
import { resolvePeer } from '../src/collaboration/dispatch-target.js'
import { createWorktreePlugin, WORKTREE_PLUGIN_ID } from '../src/worktree.js'
import { assertRejectsCode, createGitTemplate, openMinimalRuntime, sameRealPath, useTempDir, waitFor } from './helpers/plugin-test-env.js'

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
  const root = useTempDir(t, 'helmx-peer-target-')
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
        get: id => tracking.get(id), refresh() {},
        async set(id, value) { if (value) tracking.set(id, value); else tracking.delete(id) },
      }, createLedger(ctx), () => {})
    },
  }], { t })
  const source = await conversations.createConversation({})
  const peer = await conversations.createConversation({})
  const next = await conversations.createConversation({})
  faux.setResponses([fauxAssistantMessage('Started'), fauxAssistantMessage('Received')])
  const { dispatchId } = await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'dispatch', {
    sourceConversationId: source.id, targetConversationId: peer.id, text: 'Check the release',
  }) as DispatchIdentity
  await conversations.waitForIdle(peer.id)
  await plugins.disable(providerId)
  const report = () => plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'report', {
    revision: 1, dispatchId, conversationId: peer.id, kind: 'result', summary: 'Verified', requestId: 'result',
  }) as Promise<ReportOutput>
  assert.equal((await report()).delivery, 'pending')
  await plugins.enable(providerId)
  const inputs = async (id: number) => (await conversations.getConversationDetail(id)).entries.filter(e => e.kind === 'helmx.input')
  await waitFor(async () => (await inputs(source.id)).length > 0)
  await conversations.waitForIdle(source.id)
  const receipt = await report()
  assert.equal(receipt.delivery, 'delivered')
  assert.equal(receipt.recipientConversationId, source.id)
  await plugins.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', { workId:dispatchId,reportId:receipt.reportId,operation:'accept',requestId:'accept',expectedRevision:1 }, {conversationId:source.id})
  assert.equal((await inputs(next.id)).length, 0)
  assert.equal((await inputs(source.id)).length, 1)
  assert.equal(tracking.get(peer.id), 'resolved')
})
