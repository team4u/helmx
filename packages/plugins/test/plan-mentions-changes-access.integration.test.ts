import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from '@helmx/env-io'
import type { ResourceAccessPolicy } from '@helmx/platform'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, conversationResource, workspaceBinding, workspaceFileRef, workspaceRootRef,
  type ComposerCompletionResult, type ContextReference, type PluginContextResolver, type PluginDefinition, type ResourceRef,
} from '@helmx/protocol'
import { test, vi, type TestContext } from 'vitest'
import { CHANGES_PLUGIN_ID, createChangesPlugin } from '../src/changes.js'
import { TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID, type TerminalWorkspaceResolverCapability } from '../src/contracts.js'
import { MENTIONS_PLUGIN_ID, createMentionsPlugin } from '../src/mentions.js'
import { PLAN_BADGES_DOC, PLAN_PLUGIN_ID, PLAN_SESSION_DOC, PLAN_TOOL_PROPOSE, PLAN_TOOL_SAVE, createPlanPlugin, type PlanSessionView } from '../src/plan.js'
import { PROJECTS_PLUGIN_ID, createProjectsPlugin } from '../src/projects.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { assertRejectsCode, createTempDir, deferred, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

type Grant = ResourceAccessPolicy['subjects'][number]['grants'][number]
const grant = (scope: ResourceRef, role: Grant['role'] = 'Viewer'): Grant => ({ scope, role })
const node = { provider: 'core:nodes', kind: 'node', id: 'local' }
const profile = (id: string) => ({ provider: 'core:profiles', kind: 'profile', id })
const denied = (run: () => Promise<unknown>) => assertRejectsCode(run, 'resource_forbidden', 403)

async function fixture(t: TestContext, plugins: PluginDefinition[], cwd = createTempDir(t, 'access-')) {
  const { kernel, dataDir } = await openMinimalRuntime([createProjectsPlugin(), ...plugins], { t, cwd })
  const caller = await kernel.conversations.createConversation({ title: 'caller' })
  const target = await kernel.conversations.createConversation({ title: 'restricted' })
  const restrict = (id: string, ...grants: Grant[]) => {
    const policy: ResourceAccessPolicy = { version: 1, groups: [], subjects: [{ id, groups: [], grants }] }
    atomicWriteFileSync(join(dataDir, 'resource-access', 'policy.json'), JSON.stringify(policy))
  }
  const invoke = (provider: string, action: string, input = {}) => kernel.plugins.invokeAction(provider, action, input,
    { conversationId: caller.id }, { surface: 'run_action' })
  const allow = (...grants: Grant[]) => restrict(`agent:${caller.id}`, ...grants)
  return { kernel, caller, target, cwd, restrict, allow, invoke }
}

test('Plan 按实际会话区分读写，编辑者仍受只读模式、版本和交接目标约束', async t => {
  const { kernel, caller, target, allow, invoke } = await fixture(t, [createPlanPlugin()])
  const act = (action: string, input = {}) => invoke(PLAN_PLUGIN_ID, action, { conversationId: target.id, ...input })
  const targetRef = conversationResource(target.id)
  const owner = kernel.plugins.resolveConversationMembership(target.id)!.owner
  const draft = { title: 'Plan', markdown: 'Only the target' }
  allow(grant(owner, 'Editor'), grant(targetRef, 'None'))
  for (const action of ['get', 'toggle', 'handoff_draft', 'handoff']) await denied(() => act(action))
  allow(grant(targetRef))
  assert.equal((await act('get') as PlanSessionView).mode, 'normal')
  await denied(() => act('toggle'))
  await denied(() => act('update_draft', draft))
  allow(grant(targetRef, 'Editor'))
  await act('set_mode', { mode: 'planning' })
  await act('update_draft', { ...draft, expectedVersion: 0 })
  await assertRejectsCode(() => act('update_draft', { ...draft, expectedVersion: 0 }), 'plan_draft_conflict')
  await denied(() => act('handoff_draft'))
  allow(grant(owner), grant(targetRef, 'Editor'), grant(node), grant(profile(target.profileId)), grant(workspaceRootRef(workspaceBinding(target))))
  assert.match(JSON.stringify(await act('handoff_draft')), /Only the target/)
  const before = kernel.conversations.listConversations().length
  await denied(() => act('handoff'))
  assert.equal(kernel.conversations.listConversations().length, before)
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', { conversationId: caller.id })
  await assertRejectsCode(() => kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', { conversationId: target.id },
    { conversationId: caller.id }, { surface: 'http', authKind: 'process' }), 'action_read_only_violation')
  const asCaller = <T>(run: () => T) => kernel.plugins.withInvocation({ surface: 'run_action' }, caller.id, run)
  const badges = () => asCaller(() => kernel.plugins.getPublicDoc(PLAN_PLUGIN_ID, PLAN_BADGES_DOC).value) as { byConversation: object }
  const session = () => asCaller(() => kernel.plugins.getPublicSessionDoc(PLAN_PLUGIN_ID, PLAN_SESSION_DOC, target.id).value)
  allow(grant(conversationResource(caller.id)))
  assert.deepEqual(Object.keys(badges().byConversation), [String(caller.id)])
  assert.throws(session, { code: 'resource_forbidden' })
  allow(grant(targetRef))
  assert.deepEqual(Object.keys(badges().byConversation), [String(target.id)])
  assert.match(JSON.stringify(session()), /Only the target/)
})

test('Plan 交接准备期间源会话移出再移回，即使保留读取权也拒绝交付', async t => {
  const { kernel, caller, target, allow, invoke } = await fixture(t, [createPlanPlugin()])
  const home = kernel.plugins.resolveConversationMembership(target.id)!.owner
  const other = await kernel.plugins.invokeAction(PROJECTS_PLUGIN_ID, 'create', { name: 'Other' }) as { id: string }
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', { conversationId: target.id })
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'update_draft', { conversationId: target.id, title: 'Example', markdown: 'Draft' })
  allow(grant(home), grant(conversationResource(caller.id)), grant(node), grant(profile(target.profileId)), grant(workspaceRootRef(workspaceBinding(target))))
  const entered = deferred(), release = deferred()
  const get = kernel.profiles.get.bind(kernel.profiles)
  vi.spyOn(kernel.profiles, 'get').mockImplementationOnce(async id => {
    entered.resolve()
    await release.promise
    return get(id)
  })
  const pending = invoke(PLAN_PLUGIN_ID, 'handoff_draft', { conversationId: target.id })
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('Expected a profile lookup'))])
    for (const [fromProjectId, projectId] of [[home.id, other.id], [other.id, home.id]]) {
      await kernel.plugins.invokeAction(PROJECTS_PLUGIN_ID, 'move', { conversationId: target.id, fromProjectId, projectId })
    }
  } finally { release.resolve() }
  await assertRejectsCode(() => pending, 'project_membership_conflict', 409)
})

test('Plan 工具在审批恢复时复核原委托，撤销写权后不归档、不交接、清除待审批标记', async t => {
  const { kernel, caller, allow } = await fixture(t, [createPlanPlugin()])
  const conversationId = caller.id
  const view = () => kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'get', { conversationId }) as Promise<PlanSessionView>
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', { conversationId })
  const save = () => kernel.plugins.executeTool(PLAN_TOOL_SAVE, { title: 'Title', markdown: 'Draft' }, { conversationId })
  const propose = () => kernel.plugins.executeTool(PLAN_TOOL_PROPOSE, { summary: 'Review' }, { conversationId })
  const ref = conversationResource(conversationId)
  allow(grant(ref))
  await denied(save)
  await denied(propose)
  assert.equal((await view()).draft, undefined)
  allow(grant(ref, 'Editor'), grant(profile(caller.profileId)))
  await save()
  const pending = propose()
  const ask = () => kernel.asks.listPendingByConversation(conversationId)[0]
  await waitFor(() => !!ask())
  const { id, expectedStateSeq } = ask()!
  allow(grant(ref))
  const rejection = denied(() => pending)
  await kernel.asks.answerAsk(id, { expectedStateSeq, decision: 'approve_handoff', answers: {} })
  await rejection
  const state = await view()
  assert.deepEqual([state.mode, state.awaitingApproval, state.approved], ['planning', false, undefined])
  assert.equal((await kernel.artifacts.list(conversationId)).length, 0)
})

test('Mentions 在匹配前隐藏不可读会话、角色和文件，命中工作区缓存仍复核节点与文件', async t => {
  const { kernel, caller, target, cwd, allow, invoke } = await fixture(t, [createMentionsPlugin(), createWorkflowPlugin()])
  const list = async (action: string) => (await invoke(MENTIONS_PLUGIN_ID, action) as ComposerCompletionResult).items.map(item => item.id)
  for (const id of ['shown', 'hidden']) {
    await kernel.profiles.save({ id, system: `Summary-${id}` })
    writeFileSync(join(cwd, `${id}.md`), id)
  }
  const self = grant(conversationResource(caller.id))
  const root = grant(workspaceRootRef(workspaceBinding(caller)))
  allow(self, root, grant(node), grant(profile('shown')), grant(workspaceFileRef(caller, 'hidden.md'), 'None'))
  assert.deepEqual(await list('list_mentionable'), ['shown'])
  const turn = await kernel.plugins.runHook('before_turn', { conversation: caller, messages: [], inputs: [], sections: [],
    tools: [{ name: 'subagent', description: 'test', inputSchema: { type: 'object' }, execute: () => assert.fail('catalog only') }] })
  assert.match(JSON.stringify(turn), /Summary-shown/)
  assert.doesNotMatch(JSON.stringify(turn), /Summary-hidden/)
  assert.deepEqual(await list('list_conversations'), [])
  assert.deepEqual(await list('list_workspace_files'), ['shown.md'])
  allow(self, root, grant(node), grant(conversationResource(target.id)))
  assert.deepEqual(await list('list_conversations'), [String(target.id)])
  assert.deepEqual(await list('list_workspace_files'), ['hidden.md', 'shown.md'])
  allow(self, root)
  await denied(() => list('list_workspace_files'))
  allow(grant(node), root)
  await denied(() => list('list_artifacts'))
  await denied(() => list('list_workspace_files'))
})

test('Mentions 解析和提交分别核验接收方对角色和产物真实来源的读取权，拒绝无关会话', async t => {
  const { kernel, caller, target, restrict } = await fixture(t, [createMentionsPlugin()])
  const child = await kernel.conversations.createConversation({ parentConversationId: caller.id })
  const file = await kernel.conversations.createArtifact(caller.id, { name: 'private.txt', mimeType: 'text/plain', bytes: Buffer.from('Body') })
  const resolver = kernel.plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find(p => p.pluginId === MENTIONS_PLUGIN_ID)!.impl
  const resolve = (reference: ContextReference) => resolver.resolve({ reference, conversation: child, purpose: 'input', maxBytes: 4096 })
  const self = grant(conversationResource(child.id))
  const agent = `agent:${child.id}`
  const source = grant(conversationResource(caller.id))
  const artifact = { provider: MENTIONS_PLUGIN_ID, kind: 'artifact', id: `${caller.id}/${file.id}`, label: 'file' }
  const role = { provider: MENTIONS_PLUGIN_ID, kind: 'profile', id: `profile:${caller.profileId}`, label: 'role' }
  for (const reference of [artifact, role]) {
    const commit = () => resolver.assertBeforeCommit!({ reference, conversationId: child.id })
    restrict(agent, self, source, grant(profile(caller.profileId)))
    assert.match((await resolve(reference)).content, /Body|Profile ID/)
    commit()
    assert.throws(() => resolver.assertBeforeCommit!({ reference: { ...reference, target: 'agent:other' }, conversationId: child.id }), { code: 'validation_error' })
    restrict(agent, self)
    assert.throws(commit, { code: 'resource_forbidden' })
    await denied(() => resolve(reference))
  }
  restrict(agent, self, source, grant(conversationResource(target.id)))
  await assertRejectsCode(() => resolve({ ...artifact, id: `${target.id}/${file.id}` }), 'not_found')
  const read = kernel.conversations.readAuthorizedArtifact.bind(kernel.conversations)
  vi.spyOn(kernel.conversations, 'readAuthorizedArtifact').mockImplementationOnce(async (...args) => {
    const result = await read(...args)
    restrict(agent, self)
    return result
  })
  await denied(() => resolve(artifact))
})

test('Changes 核验选定会话、实际仓库根、子目录、新旧路径和终端，读取后撤权不交付', async t => {
  const repo = createTempDir(t, 'diff-')
  const cwd = join(repo, 'src')
  mkdirSync(cwd)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo })
  git('init', '-q')
  writeFileSync(join(cwd, 'old.txt'), 'old\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base')
  git('mv', 'src/old.txt', 'src/new.txt')
  writeFileSync(join(cwd, 'note.txt'), 'Visible preview')
  const provider = 'test:terminals'
  let terminalCwd = cwd
  const { kernel, target, allow, invoke } = await fixture(t, [createChangesPlugin(), {
    id: provider, definePlugin(ctx) {
      ctx.provide<TerminalWorkspaceResolverCapability>(TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID, {
        resolveWorkspace: () => ({ id: 'registered', nodeId: 'local', cwd: terminalCwd, title: 'Shell' }),
      })
    },
  }], cwd)
  const inspect = (args = {}) => invoke(CHANGES_PLUGIN_ID, 'inspect_workspace', { conversationId: target.id, ...args })
  const file = (filePath: string, oldPath?: string) => invoke(CHANGES_PLUGIN_ID, 'inspect_workspace_file', {
    conversationId: target.id, filePath, ...(oldPath && { oldPath }),
  })
  const directory = grant(workspaceRootRef(workspaceBinding(target)))
  const repository = grant(workspaceRootRef(workspaceBinding({ cwd: repo })))
  const base = [grant(node, 'Participant'), directory]
  const workspace = [...base, repository]
  const full = [...workspace, grant(conversationResource(target.id))]
  allow(...workspace)
  const execute = kernel.nodes.execEnv.bind(kernel.nodes)
  const exec = vi.spyOn(kernel.nodes, 'execEnv')
  await denied(inspect)
  assert.equal(exec.mock.calls.length, 0)
  allow(...base, grant(conversationResource(target.id)))
  await denied(inspect)
  allow(...full, grant(workspaceFileRef({ cwd: repo }, 'src/old.txt'), 'None'))
  await denied(inspect)
  await denied(() => file('src/new.txt', 'src/old.txt'))
  assert.equal((await file('src/*') as { kind: string }).kind, 'unchanged')
  await assertRejectsCode(() => file('src'), 'validation_error')
  allow(...full, grant(workspaceFileRef(target, 'note.txt'), 'None'))
  await denied(() => file('src/note.txt'))
  await denied(() => inspect({ scope: 'commit' }))
  await denied(() => inspect({ terminalId: 'alias' }))
  allow(...workspace, grant({ provider, kind: 'terminal', id: 'registered' }))
  assert.match(JSON.stringify(await inspect({ terminalId: 'alias' })), /new.txt/)
  exec.mockImplementationOnce(async (...args) => {
    const result = await execute(...args)
    terminalCwd = repo
    return result
  })
  await assertRejectsCode(() => inspect({ terminalId: 'alias' }), 'workspace_changed', 409)
  allow(grant(node, 'Editor'), directory, repository, grant(conversationResource(target.id)))
  assert.match(JSON.stringify(await file('src/note.txt')), /Visible preview/)
  exec.mockImplementationOnce(async (...args) => {
    const result = await execute(...args)
    allow(...workspace)
    return result
  })
  await denied(inspect)
})
