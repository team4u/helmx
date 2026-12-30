import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { AgentDoc, type ConversationId, type Harness } from '@earendil-works/pi-durable'
import type { HelmxStore } from '@helmx/kernel/testing'
import { HelmxError, conversationResource, type HelmxHostApi, type PluginDefinition, type ResourceRef } from '@helmx/protocol'
import { test, vi } from 'vitest'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import type { CurrentProject } from '../src/projects/actions.js'
import { DEFAULT_PROJECT_ID, PROJECT_MEMBERSHIP_DOC, type Project } from '../src/projects/contracts.js'
import { assertRejectsCode, deferred, openMinimalRuntime, createTempDir, type CleanupRegistrar } from './helpers/plugin-test-env.js'

const projectRef = (id: string): ResourceRef => ({ provider: PROJECTS_PLUGIN_ID, kind: 'project', id })
const scope = (id: string) => ({ pluginId: PROJECTS_PLUGIN_ID, id })

async function openTree(t: CleanupRegistrar, ...plugins: PluginDefinition[]) {
  const dataDir = createTempDir(t, 'helmx-conversation-membership-')
  const boot = () => openMinimalRuntime([createProjectsPlugin(), ...plugins], {
    t, dataDir, fauxOptions: { models: [{ id: 'faux-1', reasoning: true }, { id: 'faux-2', reasoning: true }] },
  })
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

test('plugin guards retain the original subject outside the call, reject revoked reads and detect a move round trip', async t => {
  let api!: HelmxHostApi
  const h = await openTree(t, { id: 'test:guard', definePlugin(ctx) { api = ctx.host } })
  const run = () => h.kernel.plugins.withInvocation({ surface: 'http', authKind: 'user' }, undefined, () => {
    const delegation = api.captureDelegation()
    return { recheck: api.guardConversationAccess(h.id, 'read'), delegation }
  })
  const { recheck, delegation } = run()
  recheck()
  h.restrict('user:owner', [])
  assert.throws(recheck, { code: 'resource_forbidden' })
  assert.throws(() => api.withDelegation(delegation, () => api.getConversation(h.id)), { code: 'resource_forbidden' })
  h.restrict('user:owner', [[{ provider: 'core:hub', kind: 'hub', id: 'local' }, 'Admin']])
  recheck()
  await h.move()
  await h.move(h.b, h.a)
  assert.throws(recheck, { code: 'project_membership_conflict' })
  await h.kernel.plugins.disable('test:guard')
  assert.throws(recheck, { code: 'plugin_context_expired' })
})

test('工作流移项和项目删除以自己提交的归属交付，后续移项使旧回执失效', async t => {
  const h = await openTree(t, createWorkflowPlugin())
  const run = async (action: string, input: object) => {
    const script = `export const meta = { name: 'transfer', description: 'Change ownership' }
      return await action('builtin:projects.${action}', ${JSON.stringify(input)})`
    const { run } = await h.kernel.plugins.invokeAction('builtin:workflow', 'run', { script, wait: true }) as {
      run: { id: string; result?: unknown; error?: string }
    }
    assert.ok(run.result, run.error)
    return run
  }
  const moved = await run('move', { conversationId: h.root.id, fromProjectId: h.a.id, projectId: h.b.id })
  assert.deepEqual(moved.result, (await h.current(h.root.id)).membership)
  const deleted = await run('delete', { projectId: h.b.id })
  assert.deepEqual(deleted.result, { deleted: true })
  const { run: stale } = await h.kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId: moved.id }) as { run: { result?: unknown } }
  assert.equal(stale.result, undefined)
})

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
  await projects('update', { projectId: b.id, resources: [{ kind: 'reference', id: 'link', name: 'Review', reference: { ...target, label: 'Review' } }] })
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

test('Participant 可正常发送和选择单轮模型，不能在发送时持久修改会话模型或思考级别', async t => {
  let hooks = 0
  const { kernel, conversations, faux, a, id, snapshot, restrict } = await openTree(t, {
    id: 'test:input-count', definePlugin(ctx) { ctx.hook.onInput(() => { hooks++ }) },
  })
  const send = (options: object) => kernel.plugins.invokeAction('core:conversations', 'send', {
    conversationId: id, text: 'review', ...options,
  })
  const model = 'faux/faux-2'
  const config = () => {
    const { model, modelOverride, thinkingLevel } = conversations.getConversation(id)
    return { model, modelOverride, thinkingLevel }
  }
  const original = config(), before = snapshot()
  restrict('user:owner', [[projectRef(a.id), 'Participant']])
  faux.setResponses([fauxAssistantMessage('normal'), fauxAssistantMessage('one turn'), fauxAssistantMessage('session')])
  await assertRejectsCode(() => send({ model, modelScope: 'session', requestId: 'persistent' }), 'resource_forbidden', 403)
  await assertRejectsCode(() => send({ thinkingLevel: 'high', modelScope: 'session' }), 'resource_forbidden', 403)
  assert.equal(hooks, 0)
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(config(), original)
  await send({})
  await conversations.waitForIdle(id)
  await send({ model, modelScope: 'nextTurn' })
  await conversations.waitForIdle(id)
  assert.deepEqual(config(), original)
  restrict('user:owner', [[projectRef(a.id), 'Editor']])
  await send({ model, modelScope: 'session', requestId: 'persistent' })
  await conversations.waitForIdle(id)
  assert.equal(config().modelOverride, model)
  assert.equal(faux.state.callCount, 3)
})

for (const phase of ['configure', 'admit'] as const) {
  test(`持久模型变更在 ${phase} 期间失去 control，拒绝输入并恢复 SDK 与会话配置`, async t => {
    const { kernel, conversations, faux, id, a, restrict } = await openTree(t)
    const harness: Harness = kernel['harness']
    const config = () => harness.snapshot(AgentDoc, id as ConversationId, BACKGROUND_CONTEXT)
    const original = await config()
    const previous = conversations.getConversation(id)
    const model = 'faux/faux-2'
    restrict('service:host', [[projectRef(a.id), 'Editor']])
    let revoked = false
    const revoke = () => {
      revoked = true
      restrict('service:host', [[projectRef(a.id), 'Participant']])
    }
    const lookup = harness.conversation.bind(harness)
    const spy = vi.spyOn(harness, 'conversation').mockImplementation(async (...args) => {
      const sdk = await lookup(...args)
      if (!sdk || sdk.id !== id) return sdk
      const configure = sdk.configure.bind(sdk)
      sdk.configure = async (...args) => {
        await configure(...args)
        if (phase === 'configure' && !revoked) revoke()
      }
      const commit = sdk.commit.bind(sdk)
      sdk.commit = (change, context, options) => commit(tx => {
        if (phase === 'admit' && !revoked && conversations.getConversation(id).modelOverride === model) revoke()
        return change(tx)
      }, context, options)
      return sdk
    })
    try {
      await assertRejectsCode(() => conversations.submitInput(id, 'persist', { modelScope: 'session', model, requestId: phase }), 'resource_forbidden', 403)
    } finally { spy.mockRestore() }
    assert.ok(revoked)
    assert.deepEqual(await config(), original)
    const current = conversations.getConversation(id)
    assert.equal(current.modelOverride, previous.modelOverride)
    assert.equal(current.lastEntryId, previous.lastEntryId)
    assert.equal(await conversations.getConversationSubmission(id, phase), undefined)
    assert.equal(faux.state.callCount, 0)
  })
}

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

async function openReader(t: CleanupRegistrar) {
  const pluginId = 'test:direct-reader'
  let host!: HelmxHostApi
  const tree = await openTree(t, { id: pluginId, definePlugin(ctx) { host = ctx.host } })
  const { kernel, conversations, id, faux, restrict, a } = tree
  const invoke = <T>(load: (api: HelmxHostApi) => T) => kernel.plugins.withInvocation(
    { surface: 'plugin', callerPluginId: pluginId }, undefined, () => load(host),
  )
  const subject = `plugin:${pluginId}`
  const role = (level: string) => restrict(subject, [[projectRef(a.id), level]])
  const file = await conversations.createArtifact(id, { name: 'readme.txt', mimeType: 'text/plain', bytes: Buffer.from('private') })
  faux.setResponses([fauxAssistantMessage('private')])
  const admission = await conversations.submitInput(id, 'Review', { requestId: 'review' })
  assert.ok(admission.status === 'accepted')
  await conversations.waitForIdle(id)
  const entryId = conversations.getConversation(id).lastEntryId!
  return { ...tree, invoke, role, subject, file, entryId, submissionId: admission.submissionId }
}

test('受限插件不能从 Host 读取详情、回执、产物或经 Core 读取单条消息', async t => {
  const { invoke, conversations, kernel, id, role, file, entryId, submissionId } = await openReader(t)
  const detail = vi.spyOn(conversations, 'getConversationDetail')
  const lookup = vi.spyOn(conversations, 'getConversationSubmission')
  const list = vi.spyOn(kernel.artifacts, 'list')
  const bytes = vi.spyOn(kernel.artifacts, 'readBufferForMetadata')
  const entry = vi.spyOn(conversations, 'getConversationEntry')
  const reads = [
    () => invoke(host => host.getConversationDetail(id)),
    () => invoke(host => host.getConversationSubmission(id, 'review')),
    () => invoke(host => host.waitForInput(id, submissionId)),
    () => invoke(host => host.listArtifacts(id)),
    () => invoke(host => host.readArtifact(id, file.id)),
    () => invoke(host => host.invokeAction('core:conversations', 'entry', { conversationId: id, entryId })),
  ]
  role('None')
  assert.throws(() => invoke(host => host.getConversation(id)), { code: 'resource_forbidden' })
  assert.throws(() => invoke(host => host.isConversationBusy(id)), { code: 'resource_forbidden' })
  assert.throws(() => invoke(host => host.getConversationOwnership(id)), { code: 'resource_forbidden' })
  for (const read of reads) await assertRejectsCode(read, 'resource_forbidden', 403)
  for (const spy of [detail, lookup, list, bytes, entry]) assert.equal(spy.mock.calls.length, 0)
  role('Viewer')
  assert.equal(invoke(host => host.isConversationBusy(id)), false)
  assert.equal(invoke(host => host.getConversationOwnership(id)), 'helmx')
  for (const read of reads) assert.ok(await read())
  for (const spy of [detail, lookup, list, bytes, entry]) assert.equal(spy.mock.calls.length, 1)
})

test('Host 在返回详情或回执前复核 read 和项目代次', async t => {
  const { invoke, conversations, id, role, a, b, move } = await openReader(t)
  role('Viewer')
  const detail = conversations.getConversationDetail.bind(conversations)
  vi.spyOn(conversations, 'getConversationDetail').mockImplementationOnce(async (...args) => {
    const result = await detail(...args)
    role('None')
    return result
  })
  await assertRejectsCode(() => invoke(host => host.getConversationDetail(id)), 'resource_forbidden', 403)
  role('Viewer')
  const receipt = conversations.getConversationSubmission.bind(conversations)
  const loaded = deferred(), release = deferred()
  vi.spyOn(conversations, 'getConversationSubmission').mockImplementationOnce(async (...args) => {
    const result = await receipt(...args)
    loaded.resolve()
    await release.promise
    return result
  })
  const pending = invoke(host => host.getConversationSubmission(id, 'review'))
  try {
    await Promise.race([loaded.promise, pending.then(() => assert.fail('Receipt bypassed the read barrier'))])
    await move()
    await move(b, a)
  } finally { release.resolve() }
  await assertRejectsCode(() => pending, 'project_membership_conflict', 409)
})

test('Host 读取跨会话产物按实际来源授权，读完字节后撤权也不得交付', async t => {
  const { invoke, kernel, conversations, a, b, role, subject, restrict, file } = await openReader(t)
  const other = await conversations.createConversation({ scope: scope(b.id) })
  const read = () => invoke(host => host.readArtifact(other.id, file.id))
  const load = kernel.artifacts.readBufferForMetadata.bind(kernel.artifacts)
  const bytes = vi.spyOn(kernel.artifacts, 'readBufferForMetadata')
  const otherOnly = () => restrict(subject, [[projectRef(b.id), 'Viewer']])
  otherOnly()
  await assertRejectsCode(read, 'resource_forbidden', 403)
  assert.equal(bytes.mock.calls.length, 0)
  role('Viewer')
  await assertRejectsCode(read, 'resource_forbidden', 403)
  assert.equal(bytes.mock.calls.length, 0)
  restrict(subject, [[projectRef(a.id), 'Viewer'], [projectRef(b.id), 'Viewer']])
  bytes.mockImplementationOnce(async (...args) => {
    const result = await load(...args)
    otherOnly()
    return result
  })
  await assertRejectsCode(read, 'resource_forbidden', 403)
  assert.equal(bytes.mock.calls.length, 1)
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
