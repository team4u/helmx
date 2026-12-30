import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { Harness } from '@earendil-works/pi-durable'
import type { HelmxStore } from '@helmx/kernel/testing'
import { HelmxError, conversationResource, type PluginDefinition, type ResourceRef } from '@helmx/protocol'
import { test, vi } from 'vitest'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import type { CurrentProject } from '../src/projects/actions.js'
import { DEFAULT_PROJECT_ID, PROJECT_MEMBERSHIP_DOC, type Project } from '../src/projects/contracts.js'
import { assertRejectsCode, deferred, openMinimalRuntime, createTempDir, type CleanupRegistrar } from './helpers/plugin-test-env.js'

const projectRef = (id: string): ResourceRef => ({ provider: PROJECTS_PLUGIN_ID, kind: 'project', id })
const scope = (id: string) => ({ pluginId: PROJECTS_PLUGIN_ID, id })

async function openTree(t: CleanupRegistrar, ...plugins: PluginDefinition[]) {
  const dataDir = createTempDir(t, 'helmx-conversation-membership-')
  const boot = () => openMinimalRuntime([createProjectsPlugin(), ...plugins], { t, dataDir })
  const { kernel, faux, close } = await boot()
  const { conversations } = kernel
  const projects = (action: string, input: object) => kernel.plugins.invokeAction(PROJECTS_PLUGIN_ID, action, input)
  const a = await projects('create', { name: 'A' }) as Project
  const b = await projects('create', { name: 'B' }) as Project
  const root = await conversations.createConversation({ scope: scope(a.id) })
  const child = await conversations.createConversation({ parentConversationId: root.id })
  const { id } = await conversations.createConversation({ parentConversationId: child.id, ownedBy: 'helmx' })
  const ids = [root.id, child.id, id]
  const move = (from = a, to = b, expectedMembershipGeneration?: number) => projects('move', {
    conversationId: root.id, fromProjectId: from.id, projectId: to.id, ...(expectedMembershipGeneration !== undefined && { expectedMembershipGeneration }),
  })
  const current = (conversationId: number) => projects('current', { conversationId }) as Promise<CurrentProject>
  const send = (expectedMembershipGeneration: number, requestId: string) => kernel.plugins.invokeAction('core:conversations', 'send', {
    conversationId: id, text: 'Review the proposal', requestId, expectedMembershipGeneration,
  })
  const snapshot = () => ({ calls: faux.state.callCount, tree: ids.map(cid => {
    const { lastEntryId, stateChangeSeq, title } = conversations.getConversation(cid)
    return { lastEntryId, stateChangeSeq, title }
  }) })
  function restrict(subject: string, grants: Array<[ResourceRef, string]>) {
    const dir = join(dataDir, 'resource-access')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [
      { id: subject, groups: [], grants: grants.map(([scope, role]) => ({ scope, role })) },
    ] }))
  }
  return { kernel, conversations, faux, boot, close, projects, a, b, id, ids, root, move, current, send, snapshot, restrict }
}

test('根、子、孙共享根代次，无关编辑、其他根移项及同项目操作不使句柄失效', async t => {
  const { kernel, conversations, faux, projects, a, b, ids, root, id, current, move, send } = await openTree(t)
  const guards = ids.map(cid => conversations.guardConversationRead(cid))
  for (const cid of ids) {
    const { membership, membershipGeneration } = await current(cid)
    assert.equal(membershipGeneration, 1)
    assert.equal(membership !== null, cid === root.id)
    const resolved = kernel.plugins.resolveConversationMembership(cid)!
    assert.equal(resolved.rootConversationId, root.id)
    assert.deepEqual(resolved.owner, projectRef(a.id))
  }
  const other = await conversations.createConversation({ scope: scope(a.id) })
  await projects('move', { conversationId: other.id, fromProjectId: a.id, projectId: b.id })
  await projects('update', { projectId: b.id, name: 'Renamed' })
  await move(a, a, 1)
  for (const guard of guards) guard()
  faux.setResponses([fauxAssistantMessage('Reviewed')])
  const receipt = await send(1, 'review')
  await conversations.waitForIdle(id)
  assert.deepEqual(await send(1, 'review'), receipt)
  await move(a, b, 1)
  for (const guard of guards) assert.throws(guard, { code: 'project_membership_conflict' })
  await assertRejectsCode(() => send(1, 'review'), 'project_membership_conflict', 409)
  assert.equal(faux.state.callCount, 1)
})

test('移出再移回后旧输入和旧移项失效，重启保留代次，删除项目转入个人空间再推进一次', async t => {
  const { conversations, kernel, boot, close, a, b, root, ids, id, current, move, send, snapshot } = await openTree(t)
  const guards = ids.map(cid => conversations.guardConversationRead(cid))
  await move()
  await move(b, a)
  const before = snapshot()
  for (const cid of ids) {
    assert.equal((await current(cid)).membershipGeneration, 3)
    await assertRejectsCode(() => conversations.submitInput(cid, 'stale', { expectedMembershipGeneration: 1, requestId: 'round-trip' }), 'project_membership_conflict', 409)
    assert.equal(await conversations.getConversationSubmission(cid, 'round-trip'), undefined)
    if (cid !== root.id) assert.equal(kernel.sessionDocStore.get(PROJECTS_PLUGIN_ID, PROJECT_MEMBERSHIP_DOC, cid), undefined)
  }
  for (const guard of guards) assert.throws(guard, { code: 'project_membership_conflict' })
  await assertRejectsCode(() => move(a, b, 1), 'project_membership_conflict', 409)
  await assertRejectsCode(() => send(1, 'stale'), 'project_membership_conflict', 409)
  assert.deepEqual(snapshot(), before)
  await close()
  const next = await boot()
  for (const cid of ids) assert.equal(next.kernel.plugins.resolveConversationMembership(cid)?.generation, 3)
  await assertRejectsCode(() => next.kernel.conversations.submitInput(id, 'old', { expectedMembershipGeneration: 1 }), 'project_membership_conflict', 409)
  await next.kernel.plugins.invokeAction(PROJECTS_PLUGIN_ID, 'delete', { projectId: a.id })
  const resolved = next.kernel.plugins.resolveConversationMembership(id)!
  assert.equal(resolved.generation, 4)
  assert.deepEqual(resolved.owner, projectRef(DEFAULT_PROJECT_ID))
  next.faux.setResponses([fauxAssistantMessage('OK')])
  await next.kernel.conversations.submitInput(id, 'fresh', { expectedMembershipGeneration: 4 })
  await next.kernel.conversations.waitForIdle(id)
  assert.equal(next.faux.state.callCount, 1)
})

test('跨项目移动要求来源、目标和每个受影响会话均允许管理，拒绝不改归属', async t => {
  const { a, b, id, ids, current, move, restrict, projects } = await openTree(t)
  const source = projectRef(a.id), destination = projectRef(b.id)
  for (const only of [source, destination]) {
    restrict('user:owner', [[only, 'Admin']])
    await assertRejectsCode(() => move(), 'resource_forbidden', 403)
  }
  for (const cid of ids) {
    restrict('user:owner', [[source, 'Admin'], [destination, 'Admin'], [conversationResource(cid), 'None']])
    await assertRejectsCode(() => move(), 'resource_forbidden', 403)
    restrict('user:owner', [[source, 'Admin'], [destination, 'Admin'], [conversationResource(cid), 'Viewer']])
    await assertRejectsCode(() => move(), 'resource_forbidden', 403)
  }
  restrict('user:owner', [[source, 'Admin'], [destination, 'Admin']])
  assert.equal((await current(id)).membershipGeneration, 1)
  await assertRejectsCode(() => projects('move', { conversationId: id, fromProjectId: a.id, projectId: b.id }), 'validation_error', 400)
  await move()
  for (const cid of ids) assert.equal((await current(cid)).project.id, b.id)
})

test('跨项目关联不授予发送权，发送方和目标执行主体分别按当前项目核验', async t => {
  const { kernel, conversations, a, b, id, projects, restrict, snapshot, faux, move } = await openTree(t)
  const source = await conversations.createConversation({ scope: scope(b.id) })
  const target = conversationResource(id)
  await projects('update', { projectId: b.id, resources: [{ kind: 'reference', id: 'link', name: 'Review', reference: { provider: target.provider, id: target.id, label: 'Review' } }] })
  const send = () => kernel.plugins.invokeAction('core:conversations', 'send', { conversationId: id, text: 'review' }, { conversationId: source.id }, { surface: 'run_action' })
  const before = snapshot()
  restrict(`agent:${source.id}`, [[projectRef(b.id), 'Admin']])
  await assertRejectsCode(send, 'resource_forbidden', 403)
  restrict(`agent:${id}`, [[projectRef(a.id), 'Viewer'], [projectRef(b.id), 'Participant']])
  await assertRejectsCode(send, 'resource_forbidden', 403)
  assert.deepEqual(snapshot(), before)
  await move()
  const spy = vi.spyOn(kernel.plugins, 'assertResourceAccess')
  faux.setResponses([fauxAssistantMessage('Reviewed in B')])
  await send()
  await conversations.waitForIdle(id)
  assert.equal(await conversations.getLastAssistantText(id), 'Reviewed in B')
  const checks = spy.mock.calls.filter(([chain]) => chain[0]?.id === String(id))
  assert.ok(checks.some(([, tick, agent]) => tick === 'send' && agent === undefined))
  assert.ok(checks.some(([, tick, agent]) => tick === 'run' && agent === id))
  for (const [chain] of checks) assert.deepEqual(chain, [target, projectRef(b.id)])
})

test('孙会话并发输入等待期间阻止移项和删除，撤销执行权后两个提交都不产生输入', async t => {
  const entered = deferred(), release = deferred()
  let count = 0
  const gate: PluginDefinition = { id: 'test:admission', definePlugin(ctx) {
    ctx.hook.onInput(async () => { if (++count === 2) entered.resolve(); await release.promise })
  } }
  const { conversations, a, id, move, restrict, projects, snapshot } = await openTree(t, gate)
  const before = snapshot()
  const requests = ['first', 'second']
  const pending = requests.map(requestId => conversations.submitInput(id, 'Review', { origin: 'agent', requestId }))
  try {
    await Promise.race([entered.promise, ...pending.map(p => p.then(() => assert.fail('Input bypassed the admission hook')))])
    await assertRejectsCode(() => move(), 'project_conversation_busy', 409)
    await assertRejectsCode(() => projects('delete', { projectId: a.id }), 'project_conversation_busy', 409)
    restrict(`agent:${id}`, [[projectRef(a.id), 'Viewer']])
  } finally { release.resolve() }
  await Promise.all(pending.map(p => assertRejectsCode(() => p, 'resource_forbidden', 403)))
  for (const request of requests) assert.equal(await conversations.getConversationSubmission(id, request), undefined)
  assert.deepEqual(snapshot(), before)
  await move()
})

test('请求去重及读取结果等待期间移出再移回，未传代次的在途请求仍绑定原归属', async t => {
  const { conversations, kernel, a, b, id, move, snapshot } = await openTree(t)
  const waiting = deferred(), reading = deferred(), searching = deferred(), release = deferred()
  const store: HelmxStore = kernel['store']
  const run = store.conversationRequests.run.bind(store.conversationRequests)
  const ledger = vi.spyOn(store.conversationRequests, 'run').mockImplementationOnce(async request => {
    waiting.resolve()
    await release.promise
    return run(request)
  })
  const load = conversations.getConversationDetail.bind(conversations)
  const read = vi.spyOn(conversations, 'getConversationDetail').mockImplementationOnce(async (...args) => {
    const result = await load(...args)
    reading.resolve()
    await release.promise
    return result
  })
  const search = conversations.search.bind(conversations)
  const lookup = vi.spyOn(conversations, 'search').mockImplementationOnce(async (...args) => {
    const result = await search(...args)
    searching.resolve()
    await release.promise
    return result
  })
  const before = snapshot()
  const submit = conversations.submitInput(id, 'old', { clientRequestId: 'pending' })
  const detail = kernel.plugins.invokeAction('core:conversations', 'get', { conversationId: id })
  const page = kernel.plugins.invokeAction(PROJECTS_PLUGIN_ID, 'search', { projectId: a.id, q: 'review' })
  try {
    await Promise.race([Promise.all([waiting.promise, reading.promise, searching.promise]),
      ...[submit, detail, page].map(p => p.then(() => assert.fail('Operation bypassed its barrier')))])
    await move()
    await move(b, a)
  } finally {
    release.resolve()
    ledger.mockRestore()
    read.mockRestore()
    lookup.mockRestore()
  }
  await Promise.all([
    ...[submit, detail].map(p => assertRejectsCode(() => p, 'project_membership_conflict', 409)),
    assertRejectsCode(() => page, 'project_membership_changed', 409),
  ])
  assert.deepEqual(snapshot(), before)
})

test('所有异步预检完成后，在 SDK 提交事务内撤权仍阻止入队和模型调用', async t => {
  const { conversations, kernel, id, snapshot } = await openTree(t)
  const before = snapshot()
  let committing = false
  const harness: Harness = kernel['harness']
  const lookup = harness.conversation.bind(harness)
  const spy = vi.spyOn(harness, 'conversation').mockImplementationOnce(async (...args) => {
    const conversation = await lookup(...args)
    assert.ok(conversation)
    const commit = conversation.commit.bind(conversation)
    vi.spyOn(conversation, 'commit').mockImplementationOnce((change, context, options) => commit(tx => {
      committing = true
      return change(tx)
    }, context, options))
    return conversation
  })
  const check = kernel.plugins.assertResourceAccess.bind(kernel.plugins)
  const access = vi.spyOn(kernel.plugins, 'assertResourceAccess').mockImplementation((chain, tick, agent) => {
    if (committing && tick === 'run' && agent === id) throw new HelmxError('resource_forbidden', 'Revoked', 403)
    check(chain, tick, agent)
  })
  try {
    await assertRejectsCode(() => conversations.submitInput(id, 'Review', { requestId: 'commit' }), 'resource_forbidden', 403)
  } finally { spy.mockRestore(); access.mockRestore() }
  assert.equal(committing, true)
  assert.equal(await conversations.getConversationSubmission(id, 'commit'), undefined)
  assert.deepEqual(snapshot(), before)
})

test('有控制权也不能用旧状态序号或其他请求号停止正在运行的 Agent 输入', async t => {
  const { a, id, conversations, faux, restrict } = await openTree(t)
  const stop = (requestId: string, seq: number) => conversations.abortAgentSubmission(id, requestId, seq)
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
    restrict('service:host', [[projectRef(a.id), 'Participant']])
    await assertRejectsCode(() => stop('active', current), 'resource_forbidden', 403)
    restrict('service:host', [[projectRef(a.id), 'Editor']])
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
