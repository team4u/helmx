import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import type { ConversationSummary, HelmxPluginContext } from '@helmx/protocol'
import type { Project } from '../src/projects/contracts.js'
import { resolvePeer } from '../src/projects/dispatch-target.js'
import { validateProject } from '../src/projects/store-fields.js'
import { createWorktreePlugin, WORKTREE_PLUGIN_ID } from '../src/worktree.js'
import { assertRejectsCode, createGitTemplate, openMinimalRuntime, sameRealPath, useTempDir } from './helpers/plugin-test-env.js'

async function setup(t: TestContext) {
  let ctx!: HelmxPluginContext
  const { kernel } = await openMinimalRuntime([
    createWorktreePlugin(), { id: 'test:project-target', definePlugin(context) { ctx = context } },
  ], { t })
  const project: Project = { id: 'example', name: 'Example', resources: [], createdAt: 1, updatedAt: 1 }
  const peer = (source: ConversationSummary, existing?: ConversationSummary) => resolvePeer(
    ctx, project, source, { projectId: project.id, text: 'review' }, existing, init => ctx.host.createConversation(init),
  )
  return { kernel, project, peer, validate: () => validateProject(ctx.host, project, []) }
}

test('受管 Profile 在插件停用后不能设为默认值，也不能用于新委托或继续已有目标', async t => {
  const { kernel, project, peer, validate } = await setup(t)
  const profileId = 'managed-reviewer'
  await kernel.profiles.save({ id: profileId, name: 'Reviewer', managedByPlugin: WORKTREE_PLUGIN_ID })
  project.defaultProfileId = profileId
  await validate()
  const source = await kernel.conversations.createConversation({})
  const existing = await peer(source)
  assert.equal(existing.profileId, profileId)
  await kernel.plugins.disable(WORKTREE_PLUGIN_ID)
  const before = kernel.conversations.listConversations().length
  await assertRejectsCode(validate, 'profile_inactive', 400)
  await assertRejectsCode(() => peer(source), 'profile_inactive', 400)
  delete project.defaultProfileId
  await assertRejectsCode(() => peer(source, existing), 'profile_inactive', 400)
  assert.equal(kernel.conversations.listConversations().length, before)
})

test('同 Profile 新目标按默认节点、目录解析，缺省目录时从受管树回到主仓，已有目标保留实际环境', async t => {
  const root = useTempDir(t, 'helmx-peer-target-')
  const git = createGitTemplate()
  t.onTestFinished(() => git.cleanup())
  const repo = git.cloneTo(join(root, 'repo'))
  const { kernel, project, peer } = await setup(t)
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
  project.resources = [{ id: 'workspace', kind: 'workspace', name: 'Local', nodeId: 'local', cwd: root }]
  project.defaultWorkspaceId = 'workspace'
  const existing = await peer(source)
  assert.ok(sameRealPath(existing.cwd, root))
  delete project.defaultWorkspaceId
  assert.equal(await peer(source, existing), existing)
  await profiles.save(profile)
  assert.ok(sameRealPath((await peer(source)).cwd, repo))
  assert.equal(conversations.getConversation(id).cwd, source.cwd)
})
