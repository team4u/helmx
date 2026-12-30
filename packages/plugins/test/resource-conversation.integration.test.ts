import assert from 'node:assert/strict'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { CORE_CONVERSATION_REF_PROVIDER, HelmxError, type PluginDefinition } from '@helmx/protocol'
import { test } from 'vitest'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import {
  PROJECT_CONTEXT_CAPABILITY_ID, PROJECT_DIRECTORY_DOC, type Project, type ProjectContextCapability, type ProjectDirectory,
} from '../src/projects/contracts.js'
import { assertRejectsCode, deferred, openMinimalRuntime, type CleanupRegistrar } from './helpers/plugin-test-env.js'
import { ResourcePolicy, type ResourceRef, type Tick } from './helpers/resource-prototype.js'

const projectRef = (id: string): ResourceRef => ({ provider: PROJECTS_PLUGIN_ID, kind: 'project', id })

async function openTree(t: CleanupRegistrar, ...plugins: PluginDefinition[]) {
  const { kernel, faux } = await openMinimalRuntime([createProjectsPlugin(), ...plugins], { t })
  const { conversations } = kernel
  const projects = (action: string, input: object) => kernel.plugins.invokeAction(PROJECTS_PLUGIN_ID, action, input)
  const a = await projects('create', { name: 'A' }) as Project
  const b = await projects('create', { name: 'B' }) as Project
  const root = await conversations.createConversation({ scope: { pluginId: PROJECTS_PLUGIN_ID, id: a.id } })
  const child = await conversations.createConversation({ parentConversationId: root.id })
  const { id } = await conversations.createConversation({ parentConversationId: child.id, ownedBy: 'helmx' })
  const move = (from = a, to = b) => projects('move', { conversationId: root.id, fromProjectId: from.id, projectId: to.id })
  // The directory revision catches A → B → A even for moves made in the same millisecond.
  const revision = () => (kernel.plugins.getPublicDoc(PROJECTS_PLUGIN_ID, PROJECT_DIRECTORY_DOC).value as ProjectDirectory).revision
  const owner = () => {
    const provider = kernel.plugins.consumeCapability<ProjectContextCapability>(PROJECT_CONTEXT_CAPABILITY_ID)
      .find(p => p.pluginId === PROJECTS_PLUGIN_ID)
    const project = provider?.impl.resolve(id)
    assert.ok(project)
    return project.id
  }

  const policy = new ResourcePolicy()
  const target: ResourceRef = { provider: CORE_CONVERSATION_REF_PROVIDER, kind: 'conversation', id: String(id) }
  const executor = `agent:${id}`
  // Test-only delegation. Projects resolves the full parent chain again inside the synchronous admission guard.
  function delivery(sender: string, requestId: string, ceiling?: readonly Tick[]) {
    const boundProject = owner()
    const boundRevision = revision()
    const assertBeforeCommit = () => {
      const current = owner()
      const chain = [target, projectRef(current)]
      policy.check(sender, chain, 'send', ceiling)
      policy.check(executor, chain, 'run', ceiling)
      if (current !== boundProject || revision() !== boundRevision) throw new HelmxError('project_membership_conflict', 'Delivery target moved', 409)
    }
    const submit = () => conversations.submitInput(id, 'Review the proposal', { origin: 'agent', requestId, assertBeforeCommit })
    return { assertBeforeCommit, submit }
  }

  const snapshot = () => {
    const { lastEntryId, stateChangeSeq } = conversations.getConversation(id)
    return { lastEntryId, stateChangeSeq, calls: faux.state.callCount }
  }
  return { conversations, faux, projects, a, b, id, target, owner, move, policy, executor, delivery, snapshot }
}

test('根会话移项后，孙会话按新项目授权，旧发送句柄即使在两边都有权限也不能提交', async t => {
  const { a, b, id, owner, move, policy, executor, delivery, snapshot, conversations, faux } = await openTree(t)
  const sender = 'user:author'
  policy.grant(sender, projectRef(a.id), 'participant')
  policy.grant(executor, projectRef(a.id), 'participant')
  assert.equal(owner(), a.id)
  const old = delivery(sender, 'before-move')
  old.assertBeforeCommit()
  const revision = policy.revision
  await move()
  assert.equal(owner(), b.id)
  assert.equal(policy.revision, revision)
  const before = snapshot()
  await assertRejectsCode(old.submit, 'resource_forbidden', 403)
  policy.grant(sender, projectRef(b.id), 'participant')
  policy.grant(executor, projectRef(b.id), 'participant')
  await assertRejectsCode(old.submit, 'project_membership_conflict', 409)
  assert.equal(await conversations.getConversationSubmission(id, 'before-move'), undefined)
  assert.deepEqual(snapshot(), before)

  faux.setResponses([fauxAssistantMessage('Reviewed in B')])
  assert.equal((await delivery(sender, 'after-move').submit()).status, 'accepted')
  await conversations.waitForIdle(id)
  assert.equal(await conversations.getLastAssistantText(id), 'Reviewed in B')
})

test('根会话移出又移回同一项目后，旧提交仍然失效', async t => {
  const { a, b, policy, executor, delivery, owner, move, snapshot } = await openTree(t)
  for (const actor of ['user:author', executor]) policy.grant(actor, projectRef(a.id), 'participant')
  const old = delivery('user:author', 'round-trip')
  old.assertBeforeCommit()
  await move()
  await move(b, a)
  assert.equal(owner(), a.id)
  const before = snapshot()
  await assertRejectsCode(old.submit, 'project_membership_conflict', 409)
  assert.deepEqual(snapshot(), before)
  delivery('user:author', 'fresh').assertBeforeCommit()
})

test('孙会话输入钩子执行中阻止根会话移项，预检后撤权阻止提交且不产生持久输入', async t => {
  const entered = deferred(), release = deferred()
  const gate: PluginDefinition = { id: 'test:admission', definePlugin(ctx) {
    ctx.hook.onInput(async () => { entered.resolve(); await release.promise })
  } }
  const { a, b, id, owner, move, policy, executor, delivery, snapshot, conversations } = await openTree(t, gate)
  const sender = 'user:author'
  policy.grant(sender, projectRef(a.id), 'participant')
  policy.grant(executor, projectRef(a.id), 'participant')
  const before = snapshot()
  const revision = policy.revision
  const old = delivery(sender, 'revoked')
  old.assertBeforeCommit()
  const pending = old.submit()
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('Input bypassed the admission hook'))])
    await assertRejectsCode(move, 'project_conversation_busy', 409)
    assert.equal(owner(), a.id)
    policy.grant(sender, projectRef(a.id), 'none')
    assert.ok(policy.revision > revision)
  } finally { release.resolve() }
  await assertRejectsCode(() => pending, 'resource_forbidden', 403)
  assert.equal(await conversations.getConversationSubmission(id, 'revoked'), undefined)
  assert.deepEqual(snapshot(), before)
  await move()
  assert.equal(owner(), b.id)
})

test('跨项目关联不授予发送权，原主体、执行主体和委托上限均须允许投递', async t => {
  const { a, b, id, owner, policy, executor, delivery, target, projects, snapshot, conversations, faux } = await openTree(t)
  const source = await conversations.createConversation({ scope: { pluginId: PROJECTS_PLUGIN_ID, id: b.id } })
  const sender = `agent:${source.id}`
  const link = {
    kind: 'reference', id: 'review', name: 'Review',
    reference: { provider: target.provider, id: target.id, label: 'Review' },
  }
  const resources = async () => (await projects('get', { projectId: b.id }) as Project).resources
  await projects('update', { projectId: b.id, resources: [link] })
  assert.deepEqual(await resources(), [link])
  assert.equal(owner(), a.id)
  policy.grant(sender, projectRef(b.id), 'admin')
  policy.grant(executor, projectRef(a.id), 'admin')
  const before = snapshot()
  const denied = async (requestId: string, ceiling?: readonly Tick[]) => {
    await assertRejectsCode(delivery(sender, requestId, ceiling).submit, 'resource_forbidden', 403)
    assert.equal(await conversations.getConversationSubmission(id, requestId), undefined)
    assert.deepEqual(snapshot(), before)
  }
  await denied('link-only')
  policy.grant(sender, target, 'participant')
  policy.grant(executor, target, 'viewer')
  await denied('executor-cannot-run')
  policy.grant(executor, target, 'participant')
  await denied('send-only', ['send'])
  await denied('run-only', ['run'])

  await projects('update', { projectId: b.id, resources: [] })
  assert.deepEqual(await resources(), [])
  assert.equal(owner(), a.id)
  faux.setResponses([fauxAssistantMessage('Reviewed in A')])
  assert.equal((await delivery(sender, 'delegated', ['send', 'run']).submit()).status, 'accepted')
  await conversations.waitForIdle(id)
  assert.equal(await conversations.getLastAssistantText(id), 'Reviewed in A')
  assert.equal(faux.state.callCount, before.calls + 1)
})

test('有控制权也不能用旧状态序号或其他请求号停止正在运行的 Agent 输入', async t => {
  const { a, id, owner, policy, target, conversations, faux } = await openTree(t)
  const controller = 'user:operator'
  policy.grant(controller, projectRef(a.id), 'admin')
  const stop = (requestId: string, seq: number) => {
    policy.check(controller, [target, projectRef(owner())], 'control')
    return conversations.abortAgentSubmission(id, requestId, seq)
  }
  const started = deferred<AbortSignal | undefined>(), finish = deferred()
  faux.setResponses([async (_, options) => {
    const signal = options?.signal
    started.resolve(signal)
    if (!signal?.aborted) {
      signal?.addEventListener('abort', () => finish.resolve(), { once: true })
      await finish.promise
    }
    return fauxAssistantMessage('Late reply')
  }])
  const old = conversations.getConversation(id).stateChangeSeq
  try {
    await conversations.submitInput(id, 'Hold', { origin: 'agent', requestId: 'active' })
    const signal = await started.promise
    assert.ok(signal)
    const current = conversations.getConversation(id).stateChangeSeq
    assert.ok(current > old)
    await assertRejectsCode(() => stop('active', old), 'state_seq_conflict', 409)
    await assertRejectsCode(() => stop('other', current), 'submission_not_isolated', 409)
    assert.equal(conversations.getConversation(id).status, 'working')
    assert.equal(signal.aborted, false)
    await stop('active', current)
    assert.equal(signal.aborted, true)
  } finally { finish.resolve() }
  await conversations.waitForIdle(id)
  assert.equal(conversations.getConversation(id).status, 'idle')
})
